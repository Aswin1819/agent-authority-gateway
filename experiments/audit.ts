// E6: edit the history in different ways and see whether the check notices. Also: how long is an event unsealed?
import { readFileSync, renameSync } from 'node:fs';
import type pg from 'pg';
import { audit } from '../src/gateway/audit.ts';
import { canonical, sha256 } from '../src/crypto.ts';
import { Lab, sleep, until } from '../src/lab/lab.ts';
import { save, summary } from './common.ts';

const lab = await Lab.start('audit', { gateways: 2 });
const limits = { caps: [{ tool: 'transfer' }], exp: Date.now() + 1e6 };
try {
  const alice = lab.person('alice'), agent = await alice.start(limits), db = lab.gateway;
  for (let i = 0; i < 300; i++) { void agent.act('transfer', { from: 'alice', payee: 'acme', amount: 10 + i }); await sleep(20); }
  const big = await agent.act('transfer', { from: 'alice', payee: 'acme', amount: 60_000 });
  await alice.approve(big.approve!);
  const gone = await agent.delegate(limits); await agent.revoke(gone.grant);
  await until('sealed', async () => (await db.query('select 1 from events where seq is null')).rowCount === 0);
  await lab.kill('gw0'); await lab.kill('gw1');

  const heads = readFileSync(lab.witness, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).body);
  const events = (await db.query('select seq, body from events order by seq')).rows;
  const lag = summary(events.map((e) => heads.find((h) => h.seq >= e.seq).at - e.body.at));
  const check = () => audit(db, lab.witness, lab.keys.sealer.key, lab.keys.issuer.key);
  const clean = await check();
  await db.query('create table keep as select * from events');
  const middle = Math.floor(events.length / 2);
  const edits: Record<string, (c: pg.Pool) => Promise<unknown>> = {
    'change an amount in a request': (c) => c.query(`update events set body = jsonb_set(body, '{args,amount}', '1') where id = (select id from events where kind = 'requested' order by id limit 1 offset 20)`),
    'delete one event': (c) => c.query('delete from events where seq = $1', [middle]),
    'swap two events': async (c) => { await c.query('update events set seq = -1 where seq = $1', [middle]); await c.query('update events set seq = $1 where seq = $2', [middle, middle + 1]); await c.query('update events set seq = $1 where seq = -1', [middle + 1]); },
    'cut off the last ten events': (c) => c.query('delete from events where seq > $1', [events.length - 10]),
    'replace the approval with a copy from someone else': (c) => c.query(`update events set body = jsonb_set(body, '{approval,key}', '"x"') where kind = 'approved'`),
    'add an invented send at the end': (c) => c.query(`insert into events (kind, action, grant_id, body) values ('sent', gen_random_uuid(), $1, '{"digest":"x"}')`, [agent.grant]),
    'rewrite everything and recompute every hash': async (c) => {
      await c.query(`update events set body = jsonb_set(body, '{args,amount}', '1') where seq = (select seq from events where kind = 'requested' order by id limit 1)`);
      let prev = 'start';
      for (const e of (await c.query('select * from events order by seq')).rows) { prev = sha256(`${prev}\n${e.seq}\n${canonical({ id: e.id, kind: e.kind, action: e.action, grant: e.grant_id, body: e.body })}`); await c.query('update events set hash = $2 where id = $1', [e.id, prev]); }
    },
  };
  const rows = [];
  for (const [edit, apply] of Object.entries(edits)) {
    await apply(db);
    const r = await check();
    rows.push({ edit, noticed: r.findings.length > 0, how: [...new Set(r.findings.map((f) => f.problem))] });
    await db.query('truncate events'); await db.query('insert into events select * from keep');
  }
  const tables: Record<string, [apply: () => Promise<unknown>, undo: () => Promise<unknown>]> = {
    'make a revoked grant valid again in the grants table': [() => db.query('update grants set revoked_at = null where id = $1', [gone.grant]), () => db.query('update grants set revoked_at = now() where id = $1', [gone.grant])],
    'mark a paid action as never done': [() => db.query(`update actions set state = 'stopped' where id = $1`, [big.action]), () => db.query(`update actions set state = 'done' where id = $1`, [big.action])],
    'repoint a payee with logging switched off': [async () => { await db.query('alter table payees disable trigger all'); await db.query(`update payees set account = 'acct-mallory-9' where name = 'acme'`); }, () => db.query(`update payees set account = 'acct-acme-1' where name = 'acme'`)],
    'remove the witness file': [async () => renameSync(lab.witness, `${lab.witness}.x`), async () => renameSync(`${lab.witness}.x`, lab.witness)],
  };
  for (const [edit, [apply, undo]] of Object.entries(tables)) {
    await apply();
    const r = await check();
    rows.push({ edit, noticed: r.findings.length > 0, how: [...new Set(r.findings.map((f) => f.problem))] });
    await undo();
  }
  // What the seal does not cover: an ordinary event changed before the sealer reached it.
  await db.query(`insert into events (kind, action, grant_id, body) values ('unknown', null, null, jsonb_build_object('at', $1::bigint))`, [Date.now()]);
  await db.query(`update events set body = body || '{"x":2}' where seq is null`);
  const early = await check();
  rows.push({ edit: 'change an event before it is sealed (expected: not noticed)', noticed: early.findings.length > 0, how: [] });
  console.table(rows); console.log({ clean, lag });
  save('audit', { events: events.length, cleanFindings: clean.findings, sealingLagMs: lag, edits: rows });
} finally { await lab.stop(); }
