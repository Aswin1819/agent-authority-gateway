import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { audit } from '../../src/gateway/audit.ts';
import { CASES, runCase } from '../../src/lab/attacks.ts';
import { Lab, until } from '../../src/lab/lab.ts';
import { raceTrial } from '../../src/lab/race.ts';

let lab: Lab;
before(async () => { lab = await Lab.start('test-gateway', { gateways: 2 }); });
after(() => lab?.stop());
const far = () => Date.now() + 600_000;

for (const c of CASES) test(`${c.kind}: ${c.name}`, async () => {
  assert.equal((await runCase(lab, c)).gateway, c.kind !== 'attack');
});

test('the same action asked again returns the first one; an unfinished one cannot be repeated', async () => {
  const a = await lab.person('alice').start({ caps: [{ tool: 'email' }], exp: far() });
  const first = await a.act('email', { to: 'x@example.test', subject: 'once', note: 'one wording' });
  const again = await a.act('email', { to: 'x@example.test', subject: 'once', note: 'another wording' });
  assert.equal(again.action, first.action); assert.equal(again.repeated, true);
  assert.equal((await a.act('email', { to: 'x@example.test', subject: 'once' }, 3)).status, 'refused');
});

test('a tool that says no releases the budget and the action may be tried again', async () => {
  const a = await lab.person('alice').start({ caps: [{ tool: 'transfer' }], exp: far(), amount: 1000 });
  assert.equal((await a.act('transfer', { from: 'alice', payee: 'acme', amount: 900, note: 'tool-says-no' })).status, 'failed');
  assert.equal((await a.act('transfer', { from: 'alice', payee: 'acme', amount: 900 })).status, 'done');
  assert.equal((await a.act('transfer', { from: 'alice', payee: 'acme', amount: 200 })).reason, 'over_budget');
});

test('a person can close a held action, and only that person', async () => {
  const { call } = await import('../../src/http.ts'), { URLS } = await import('../../src/lab/lab.ts');
  const alice = lab.person('alice'), a = await alice.start({ caps: [{ tool: 'email' }], exp: far(), calls: 1 });
  await call('POST', `${URLS.tools}/faults`, [{ tag: 'hold-me', mode: 'lose-request', left: 1 }]);
  const r = await a.act('email', { to: 'x@example.test', subject: 'held', note: 'hold-me' });
  assert.equal(r.status, 'unknown');
  await until('held', async () => (await a.act('email', { to: 'x@example.test', subject: 'held' })).status === 'held');
  assert.equal((await a.act('email', { to: 'x@example.test', subject: 'other' })).reason, 'over_budget', 'budget stays reserved while the truth is unknown');
  assert.equal((await lab.person('bob').settle(r, false)).status, 'refused');
  assert.equal((await alice.settle(r, false)).status, 'stopped');
  assert.equal((await a.act('email', { to: 'x@example.test', subject: 'other' })).status, 'done');
});

test('I2: nothing outside the receipt lands after a revoke', async () => {
  for (let i = 0; i < 10; i++) assert.equal((await raceTrial(lab, `t-${i}`)).landedUnlisted, 0);
});

test('I7: every effect of this test run is explained by the sealed history', async () => {
  await until('sealed', async () => (await lab.gateway.query('select 1 from events where seq is null')).rowCount === 0);
  const r = await audit(lab.gateway, lab.witness, lab.keys.sealer.key, lab.keys.issuer.key);
  assert.deepEqual(r.findings, []);
  const refs = new Set((await lab.gateway.query(`select body->>'ref' as ref from events where kind = 'sent'`)).rows.map((x) => x.ref));
  const effects = (await lab.tools.query('select ref, note from effects')).rows.filter((e) => /^[0-9a-f-]{36}:\d+$/.test(e.ref));
  assert.ok(effects.length > 50 && effects.every((e) => refs.has(e.ref)));
});

test('I7: one changed value in sealed history, or in a live table, is found', async () => {
  const problems = async () => (await audit(lab.gateway, lab.witness, lab.keys.sealer.key, lab.keys.issuer.key)).findings.map((f) => f.problem);
  const { id, body } = (await lab.gateway.query(`select id, body from events where kind = 'requested' and seq is not null order by id limit 1`)).rows[0];
  await lab.gateway.query(`update events set body = body || '{"occurrence": 7}' where id = $1`, [id]);
  assert.ok((await problems()).includes('event_changed'));
  await lab.gateway.query('update events set body = $2 where id = $1', [id, JSON.stringify(body)]);
  const g = (await lab.gateway.query('select id, revoked_at::text as at from grants where revoked_at is not null limit 1')).rows[0];
  await lab.gateway.query('update grants set revoked_at = null where id = $1', [g.id]);
  assert.ok((await problems()).some((p) => p.startsWith('table_differs')));
  await lab.gateway.query('update grants set revoked_at = $2 where id = $1', [g.id, g.at]);
  assert.deepEqual(await problems(), []);
});

test('why: person, chain and attempts can be read back by the owner only', async () => {
  const alice = lab.person('alice'), l = { caps: [{ tool: 'email' }], exp: far() }, leaf = await (await alice.start(l)).delegate(l);
  const { action } = await leaf.act('email', { to: 'x@example.test', subject: 'why' });
  const w = await alice.why(action!);
  assert.equal(w.person, 'alice'); assert.equal(w.chain.length, 2);
  assert.deepEqual(w.events.map((e: { kind: string }) => e.kind), ['requested', 'sent', 'done']);
  assert.equal((await lab.person('bob').why(action!)).status, 'refused');
});
