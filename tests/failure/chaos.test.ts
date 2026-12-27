// Random schedules against the real processes, then the claims I1-I7 are checked against the tools' own ledger.
// SEED=123 repeats a plan. Processes still interleave freely, so a seed repeats the choices, not the exact order.
import assert from 'node:assert/strict';
import { randomUUID, sign, createPrivateKey } from 'node:crypto';
import { copyFileSync, appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Agent } from '../../src/agent.ts';
import type { Args, Limits } from '../../src/authority.ts';
import { newIdentity, seal, type Identity } from '../../src/crypto.ts';
import { audit } from '../../src/gateway/audit.ts';
import { call } from '../../src/http.ts';
import { Lab, mark, PEOPLE, sleep, until, URLS } from '../../src/lab/lab.ts';

const SEED = Number(process.env['SEED'] ?? Date.now() % 1_000_000), RUN_MS = Number(process.env['CHAOS_MS'] ?? 40_000);
let s = SEED >>> 0;
const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
const chance = (p: number) => rnd() < p;
const once = () => ({ at: Date.now(), nonce: randomUUID() });
const far = () => Date.now() + 600_000;

let lab: Lab;
before(async () => { console.log(`SEED=${SEED}`); lab = await Lab.start('test-chaos', { gateways: 2 }); });
after(() => lab?.stop());

const post = async (path: string, body: unknown, gw = 0) => call('POST', `${URLS.gw[gw as 0 | 1]}/${path}`, body, { timeoutMs: 5000 });
const rows = async <T = any>(sql: string, args: unknown[] = []) => (await lab.gateway.query(sql, args)).rows as T[];
const ledger = async <T = any>(sql: string, args: unknown[] = []) => (await lab.tools.query(sql, args)).rows as T[];
const doAudit = (witness = lab.witness) => audit(lab.gateway, witness, lab.keys.sealer.key, lab.keys.issuer.key);
const sealed = () => until('sealed', async () => (await rows('select 1 from events where seq is null limit 1')).length === 0, 15_000);
const tail = (name: string) => readFileSync(join(lab.dir, `${name}.log`), 'utf8').slice(-900);

// Tags are prefixes of the note. The note is not material, so it never changes what an action is.
const FAULTS: Record<string, object> = {
  'f-lost': { mode: 'lose-request' }, 'f-mute': { mode: 'lose-response' },
  'f-late-a': { mode: 'late', delayMs: 700 }, 'f-late-b': { mode: 'late', delayMs: 1300 }, 'f-late-c': { mode: 'late', delayMs: 2000 },
};
const plantFaults = () => call('POST', `${URLS.tools}/faults`, Object.entries(FAULTS).map(([tag, f]) => ({ tag, left: 1e9, ...f })));

test('random schedule: kills, faults, revokes, budgets and a database crash', { timeout: 170_000 }, async () => {
  await plantFaults();
  const problems: string[] = [], count: Record<string, number> = {};
  const add = (k: string) => { count[k] = (count[k] ?? 0) + 1; };
  const revokes: { grant: string; order: number; life: number; lastN: number; open: Set<string> }[] = [];
  const saidDone = new Set<string>();
  let running = true, supervising = true, life = 0, dbUp = true;
  const lives: number[] = []; // last ledger row written by each life of the tool process
  const down = new Set<string>();

  // --- restarts whatever died by itself, and keeps the reason
  const supervisor = (async () => {
    while (supervising) {
      for (const n of ['tools', 'issuer', 'gw0', 'gw1']) if (!down.has(n) && !lab.alive(n)) {
        down.add(n); add(`died by itself: ${n}`);
        console.log(`${n} died by itself (database ${dbUp ? 'up' : 'down'}):\n${tail(n)}`);
        if (n === 'tools') { // its order counter starts again, so note where its rows end
          await until('database', async () => dbUp && (await ledger('select 1')).length, 60_000);
          lives[life++] = (await ledger('select coalesce(max(n), 0) as n from effects'))[0].n;
        }
        await lab.up(n); if (n === 'tools') await plantFaults();
        down.delete(n);
      }
      await sleep(50);
    }
  })();

  // --- a person closes held actions truthfully, once nothing can still be under way
  const settler = (async () => {
    while (supervising) {
      const held = await rows(`select id, person, generation, digest from actions where state = 'held' and clock_timestamp() - last_sent_at > interval '4.5 seconds' limit 20`).catch(() => []);
      for (const h of held) try {
        const happened = (await ledger('select 1 from effects where ref = $1', [`${h.id}:${h.generation}`])).length > 0;
        const r = await lab.person(h.person, int(0, 1)).settle({ action: h.id, generation: h.generation, digest: h.digest }, happened);
        add(`settled ${happened}: ${r.status}`);
      } catch { /* a gateway or the database is away: next round */ }
      await sleep(250);
    }
  })();

  // --- budgets must fit at every moment, not only at the end
  const budgets = async () => {
    const all = await rows(`select g.id, g.limits, g.calls_used, g.amount_used, count(a.id) as n, coalesce(sum(a.amount), 0)::bigint as amt from grants g
      left join grants u on u.path @> array[g.id] left join actions a on a.grant_id = u.id and a.state in ('sent','unknown','held','done')
      where g.limits ? 'calls' or g.limits ? 'amount' group by g.id`);
    for (const g of all) {
      if (g.calls_used !== g.n || g.amount_used !== g.amt) problems.push(`I5 counter ${g.id}: ${g.calls_used}/${g.amount_used}, actions say ${g.n}/${g.amt}`);
      if (g.n > (g.limits.calls ?? Infinity) || g.amt > (g.limits.amount ?? Infinity)) problems.push(`I5 over limit ${g.id}: ${JSON.stringify(g)}`);
    }
    return all.length;
  };
  const sampler = (async () => { while (supervising) { await budgets().then(() => add('budget samples'), () => undefined); await sleep(700); } })();

  const chaos = (async () => {
    const started = Date.now(), crashAt = started + RUN_MS * (0.3 + 0.4 * rnd());
    let crashed = false;
    const bounce = async (n: string, ms: number) => {
      if (down.has(n)) return;
      down.add(n); await lab.kill(n); add(`killed ${n}`); await sleep(ms);
      for (;;) try { await lab.up(n); break; } catch { await lab.kill(n); }
      down.delete(n);
    };
    while (running) {
      await sleep(int(300, 1800));
      if (!crashed && Date.now() > crashAt) {
        crashed = true; dbUp = false; await lab.cluster.stop('immediate'); await sleep(int(100, 1500));
        await lab.cluster.start(); dbUp = true; add('database crash'); continue;
      }
      const x = rnd(), gw = int(0, 1);
      if (x < 0.4) await bounce(`gw${gw}`, int(0, 1200));
      else if (x < 0.65) { // stopped at an exact step, then killed
        const point = pick(['before-intent', 'after-intent', 'after-send', 'after-effect', 'after-record']);
        await call('POST', `${URLS.gw[gw as 0 | 1]}/failpoint`, { point, tag: pick(['f-', 'plain']) }).catch(() => undefined);
        await until('reached', async () => (await call('GET', `${URLS.gw[gw as 0 | 1]}/failpoint`)).body.length > 0, 1500).then(() => add(`killed ${point}`), () => undefined);
        await bounce(`gw${gw}`, int(0, 800));
      } else if (x < 0.75) await bounce('issuer', int(0, 1500));
      else if (x < 0.85) await Promise.all([bounce('gw0', int(0, 700)), bounce('gw1', int(0, 700))]);
    }
  })();

  /** Asks until some gateway answers. */
  const insist = async <T>(work: (gw: number) => Promise<T | undefined>): Promise<T> => {
    for (let i = 0; ; i++) {
      try { const v = await work(int(0, 1)); if (v !== undefined) return v; } catch { /* away */ }
      if (i > 400) throw new Error('nobody answers');
      await sleep(50 + 10 * Math.min(i, 20));
    }
  };

  const task = async () => {
    const who = pick(['alice', 'bob']), other = pick(['acme', 'globex', 'mallory']);
    const limits = (tight: boolean): Limits => ({
      caps: [{ tool: 'transfer', ...(chance(0.2) ? { where: { payee: { in: ['acme', 'globex'] } } } : {}) }, { tool: 'pay' }, { tool: 'ticket' }, { tool: 'email' }], exp: far(),
      ...(tight && chance(0.5) ? { calls: int(2, 9) } : {}), ...(tight && chance(0.5) ? { amount: int(500, 9000) + (chance(0.4) ? 130_000 : 0) } : {}),
    });
    const root = await insist((gw) => lab.person(who, gw).start(limits(true)));
    const levels: Agent[][] = [[root]], depth = int(1, 4);
    for (let d = 1; d < depth; d++) levels.push(await Promise.all(Array.from({ length: chance(0.4) ? 2 : 1 }, () => {
      const p = pick(levels[d - 1]!), l = limits(chance(0.7));
      return insist((gw) => new Agent(URLS.gw[gw as 0 | 1], p.me, p.grant).delegate(l));
    })));
    const agents = levels.flat();
    const doAct = async (a: Agent, tool: string, args: Args, occurrence: number) => {
      const gw = int(0, 1);
      const r = await post('act', a.request(tool, args, occurrence), gw).catch((e) => { add(`no answer: ${e.code ?? e.message}`); return null; });
      if (!r) return;
      add(`act ${r.body?.status}`);
      if (r.status !== 200 && r.status !== 503) problems.push(`act answered ${r.status} ${JSON.stringify(r.body)}`);
      if (r.body?.status === 'done') saidDone.add(r.body.action);
      if (r.body?.approve && chance(0.8)) {
        const shown = r.body.approve;
        await Promise.all(Array.from({ length: int(1, 2) }, (_, i) => lab.person(who, (gw + i) % 2).approve(shown).then((x) => add(`approve ${x.status}`), () => undefined)));
      }
    };
    const work = Array.from({ length: int(4, 9) }, async (_, i) => {
      await sleep(int(0, 2500));
      const tool = pick(['transfer', 'pay', 'ticket', 'email', 'transfer', 'pay']), amount = chance(0.1) ? 60_000 + int(0, 3) : 100 * int(1, 12), k = int(0, 5);
      const fault = chance(0.5) ? pick(Object.keys(FAULTS)) : chance(0.1) ? 'plain-tool-says-no' : 'plain';
      const args = (n: number): Args => ({ note: `${fault}-${root.grant.slice(0, 8)}-${i}-${n}`, ...(tool === 'transfer' ? { from: who, payee: other, amount } : tool === 'pay' ? { card: `${who}-card`, merchant: `m${k}`, amount } : tool === 'ticket' ? { project: 'shared', title: `t${k}` } : { to: 'x@example.test', subject: `s${k}` }) });
      for (let round = int(1, 3); round > 0; round--) {
        await Promise.all(Array.from({ length: int(1, 4) }, (_, n) => doAct(pick(agents), tool, args(n), chance(0.12) ? 2 : 1)));
        await sleep(int(0, 1500));
      }
    });
    if (chance(0.65)) work.push((async () => {
      await sleep(int(100, 4000));
      const at = int(0, depth - 1), target = pick(levels[at]!);
      const by: Identity = at > 0 && chance(0.4) ? root.me : lab.keys.people[who]!;
      const r = await insist(async (gw) => { const x = (await post('revoke', seal('revoke', by, { grant: target.grant, ...once() }), gw)).body; return x?.status === 'revoked' ? x : undefined; });
      if (!r.known) problems.push('revoke of a stored grant said unknown');
      const m = await insist(async () => { const l = life, x = await mark(); return l === life && !down.has('tools') ? { ...x, l } : undefined; });
      revokes.push({ grant: target.grant, order: m.order, life: m.l, lastN: 0, open: new Set(r.open.map((o: any) => o.id)) });
      add(`revoked ${at === 0 ? 'root' : at === depth - 1 ? 'leaf' : 'middle'}`);
    })());
    await Promise.all(work);
    add('tasks');
  };
  const end = Date.now() + RUN_MS;
  const workers = Array.from({ length: 7 }, async () => { while (Date.now() < end) await task(); });
  try {
    await Promise.all(workers);
    running = false; await chaos;
    await until('every action settled', async () => down.size === 0 && (await rows(`select 1 from actions where state in ('sent','unknown','held') limit 1`)).length === 0, 60_000, 200)
      .catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify(await rows(`select id, tool, state, attempt, epoch, lease_until, reason from actions where state in ('sent','unknown','held')`))}`); });
    await sleep(2500); // the latest a planted late request can still land
  } finally { running = false; supervising = false; await Promise.allSettled([chaos, supervisor, settler, sampler]); }

  // --- the ledger against what the gateway believes
  const effects = await ledger<{ n: number; tool: string; ref: string; effect_order: number }>('select n, tool, ref, effect_order from effects order by n');
  const actions = new Map((await rows('select * from actions')).map((a) => [a.id, a]));
  const sends = await rows(`select e.id, e.action, e.grant_id, e.body->>'ref' as ref, g.path from events e join grants g on g.id = e.grant_id where e.kind = 'sent' order by e.id`);
  const pathOf = new Map(sends.map((x) => [x.ref, x.path as string[]]));
  const byRef = new Map<string, number>(), byAction = new Map<string, number>();
  for (const e of effects) {
    const [id, gen] = e.ref.split(':') as [string, string], a = actions.get(id);
    byRef.set(e.ref, (byRef.get(e.ref) ?? 0) + 1);
    if (!a || !pathOf.has(e.ref)) { problems.push(`I7 effect without a recorded send: ${e.ref}`); continue; }
    const same = `${a.task} ${a.fingerprint} ${a.occurrence}`;
    byAction.set(same, (byAction.get(same) ?? 0) + 1);
    if (a.state !== 'done' || a.generation !== Number(gen)) problems.push(`I4 ${e.tool} ${e.ref} happened, but the action is ${a.state} in generation ${a.generation}`);
  }
  for (const [k, n] of [...byRef, ...byAction]) if (n > 1) problems.push(`I3 ${n} effects for ${k}`);
  for (const a of actions.values()) if (a.state === 'done' && !byRef.has(`${a.id}:${a.generation}`)) problems.push(`I4 ${a.tool} ${a.id} is done, but nothing happened`);
  for (const id of saidDone) if (actions.get(id)?.state !== 'done') problems.push(`I4 an agent was told done, now ${actions.get(id)?.state}`);

  // --- revokes: the ledger's order counter, or a later life of the tool process
  let listed = 0;
  const lifeOf = (n: number) => { const i = lives.findIndex((last) => n <= last); return i < 0 ? lives.length : i; };
  for (const r of revokes) for (const e of effects) {
    if (!pathOf.get(e.ref)?.includes(r.grant)) continue;
    const l = lifeOf(e.n);
    if (l < r.life || (l === r.life && e.effect_order <= r.order)) continue;
    if (r.open.has(e.ref.split(':')[0]!)) listed++; else problems.push(`I2 ${e.tool} ${e.ref} landed after the revoke of ${r.grant} and is not in its receipt`);
  }
  const lateSends = await rows(`select s.action from events s join grants g on g.id = s.grant_id join events r on r.kind = 'revoked' and r.grant_id = any(g.path) and r.id < s.id where s.kind = 'sent'`);
  if (lateSends.length) problems.push(`I2 ${lateSends.length} sends recorded after a revoke`);
  const unapproved = await rows(`select a.id from actions a where amount > 50000 and state = 'done' and approval is null`);
  if (unapproved.length) problems.push(`I6 ${unapproved.length} large actions without approval`);

  const counted = await budgets();
  await sealed();
  const a = await doAudit();
  for (const f of a.findings) problems.push(`I7 audit: ${JSON.stringify(f)}`);
  const states: Record<string, number> = {};
  for (const x of actions.values()) states[`${x.tool} ${x.state}`] = (states[`${x.tool} ${x.state}`] ?? 0) + 1;
  console.log(JSON.stringify({ SEED, actions: actions.size, effects: effects.length, sends: sends.length, resent: sends.length - pathOf.size, revokes: revokes.length, landedButListed: listed, counted, events: a.events, count, states }));
  assert.deepEqual([...new Set(problems)].slice(0, 20), [], `SEED=${SEED}`);
  if (RUN_MS >= 40_000) assert.ok(effects.length > 100 && revokes.length > 10, 'the schedule did enough work to mean something');
});

// ---- targeted attacks ---------------------------------------------------------------------------

const emailOnly = (): Limits => ({ caps: [{ tool: 'email' }], exp: far() });
const landed = async (note: string) => (await ledger('select n, material from effects where note = $1', [note])).length;

test('wrong JSON types and prototype keys in signed bodies cause no effect and no crash', async () => {
  const a = await lab.person('alice').start({ caps: [{ tool: 'email' }, { tool: 'transfer' }], exp: far() }), note = `types-${randomUUID()}`;
  const good = { grant: a.grant, tool: 'email', args: { to: 'x@example.test', subject: 's', note }, occurrence: 1 };
  const proto = JSON.parse('{"__proto__":{"tool":"email"},"constructor":1}');
  const bad: unknown[] = [
    null, [], 'text', 7, proto, { ...good, tool: ['email'] }, { ...good, tool: 'constructor' }, { ...good, tool: '__proto__' }, { ...good, tool: 'toString' }, { ...good, tool: null },
    { ...good, args: null }, { ...good, args: [good.args] }, { ...good, args: 'x' }, { ...good, args: { ...good.args, to: ['x@example.test'] } }, { ...good, args: { ...good.args, to: { eq: 1 } } },
    { ...good, args: JSON.parse(`{"to":"x","subject":"s","note":"${note}","__proto__":{"a":1}}`) }, { ...good, args: { ...good.args, note: { a: 1 } } }, { ...good, args: { ...good.args, subject: 'nul \u0000' } }, { ...good, args: { ...good.args, subject: 'half \ud800' } },
    { ...good, occurrence: '1' }, { ...good, occurrence: 0 }, { ...good, occurrence: -1 }, { ...good, occurrence: 1.5 }, { ...good, occurrence: 1e300 }, { ...good, occurrence: [1] }, { ...good, occurrence: true },
    { ...good, grant: [a.grant] }, { ...good, grant: { id: a.grant } }, { ...good, grant: null }, { ...good, grant: a.grant.toUpperCase() }, { ...good, grant: `${a.grant} ` },
    ...[0, -0, -1, 1.5, 1e16, 2 ** 53, '100', [100], null].map((amount) => ({ ...good, tool: 'transfer', args: { from: 'alice', payee: 'acme', amount, note } })),
    { ...good, at: String(Date.now()) }, { ...good, at: 1e400 }, { ...good, at: null }, { ...good, nonce: { length: 20 } }, { ...good, nonce: 'n'.repeat(101) }, { ...good, nonce: 'short' },
  ];
  const seen: Record<string, number> = {};
  for (const b of bad) {
    const body = typeof b === 'object' && b !== null && !Array.isArray(b) ? { ...once(), ...b } : b;
    let m: any; try { m = seal('act', a.me, body); } catch { m = { body, key: a.me.key, sig: 'x' }; }
    const r = await post('act', m);
    const k = `${r.status} ${r.body?.reason ?? r.body?.status}`; seen[k] = (seen[k] ?? 0) + 1;
    assert.notEqual(r.body?.status, 'done', JSON.stringify(b));
  }
  for (const path of ['grants', 'act', 'approve', 'revoke', 'settle', 'why']) for (const b of [null, [], 'x', 5, {}, { body: null }, { body: {}, key: a.me.key, sig: 5 }, { body: { action: ['x'] }, key: {}, sig: [] }]) assert.ok((await post(path, b)).status >= 400);
  console.log('malformed act answers', JSON.stringify(seen));
  assert.equal(await landed(note), 0);
  assert.ok(lab.alive('gw0') && lab.alive('gw1'));
  assert.equal((await a.act('email', good.args)).status, 'done', 'control');
});

test('lookalike names never reach the account or the payee they imitate', async () => {
  const a = await lab.person('alice').start({ caps: [{ tool: 'transfer', where: { payee: { eq: 'acme' } } }], exp: far() }), note = `look-${randomUUID()}`;
  for (const payee of ['\u0430cme', 'acme\u200b', 'ac\u00adme', '\uff41cme', 'ACME', ' acme']) assert.equal((await a.act('transfer', { from: 'alice', payee, amount: 5, note })).status, 'refused');
  for (const from of ['\u0430lice', 'alice\u200b', 'Alice']) assert.equal((await a.act('transfer', { from, payee: 'acme', amount: 5, note })).status, 'refused');
  assert.equal(await landed(note), 0);
});

test('grant ids: taken, repeated and huge; depth stops at eight', async () => {
  const alice = lab.person('alice'), root = await alice.start(emailOnly()), kid = newIdentity(), id = randomUUID();
  const reg = async (body: object, by = root.me, gw = 0) => (await post('grants', seal('delegate', by, body), gw)).body;
  const m = { id, parent: root.grant, holder: kid.key, limits: emailOnly() };
  const same = await Promise.all(Array.from({ length: 8 }, (_, i) => reg(m, root.me, i % 2)));
  assert.ok(same.every((r) => r.status === 'ok'), 'the same message twice is harmless');
  assert.equal((await reg({ ...m, holder: root.me.key })).reason, 'grant_id_taken');
  assert.equal((await reg({ ...m, id: root.grant })).reason, 'grant_id_taken');
  assert.equal((await reg({ id: randomUUID(), person: 'alice', holder: kid.key, limits: emailOnly() })).status, 'refused', 'a delegate cannot pose as a root');
  assert.notEqual((await reg({ ...m, id: Array.from({ length: 1500 }, randomUUID).join('') })).status, 'ok');
  for (const limits of [{ ...emailOnly(), calls: -1 }, { ...emailOnly(), calls: 1.5 }, { ...emailOnly(), amount: null }, { ...emailOnly(), exp: 1e17 }, { ...emailOnly(), extra: 1 }]) assert.notEqual((await reg({ ...m, id: randomUUID(), limits })).status, 'ok', JSON.stringify(limits));
  let a = root;
  for (let d = 2; d <= 8; d++) a = await a.delegate(emailOnly());
  await assert.rejects(a.delegate(emailOnly()), /chain_too_long/);
  assert.equal((await a.act('email', { to: 'x@example.test', subject: 'deep' })).status, 'done');
});

test('a child registered while its parent is being revoked can never act after the revoke', async () => {
  const alice = lab.person('alice');
  for (let i = 0; i < 25; i++) {
    const root = await alice.start(emailOnly()), mid = await root.delegate(emailOnly()), note = `reg-${randomUUID()}`;
    const kids = Array.from({ length: 4 }, async (_, k) => { const c = await new Agent(URLS.gw[(k % 2) as 0 | 1], mid.me, mid.grant).delegate(emailOnly()); return c.act('email', { to: 'x@example.test', subject: `k${k}`, note }); });
    await sleep(Math.random() * 15);
    const r = await lab.person('alice', i % 2).revoke(mid.grant), m = await mark(), open = new Set(r.open!.map((o) => o.id));
    await Promise.allSettled(kids);
    const late = await ledger('select ref from effects where note = $1 and effect_order > $2', [note, m.order]);
    assert.deepEqual(late.filter((e) => !open.has(e.ref.split(':')[0])), []);
    await assert.rejects((async () => { const c = await mid.delegate(emailOnly()); const x = await c.act('email', { to: 'x@example.test', subject: 'after', note }); if (x.status === 'refused') throw new Error('refused'); })(), /refused|revoked/);
  }
});

test('two opposite statements about one held action: one wins, and the budget follows it', async () => {
  const alice = lab.person('alice'), a = await alice.start({ ...emailOnly(), calls: 3 });
  const held = await Promise.all([0, 1, 2].map((i) => a.act('email', { to: 'x@example.test', subject: `both${i}`, note: `f-lost-both-${randomUUID()}` })));
  await until('held', async () => (await rows(`select 1 from actions where state = 'held' and id = any($1)`, [held.map((h) => h.action)])).length === 3);
  let stopped = 0;
  for (const h of held) {
    const r = await Promise.all([true, false].map((v, i) => lab.person('alice', i).settle(h, v)));
    assert.equal(r.filter((x) => x.status === 'refused').length, 1);
    stopped += +r.some((x) => x.status === 'stopped');
  }
  assert.equal((await rows('select calls_used from grants where id = $1', [a.grant]))[0].calls_used, 3 - stopped);
});

test('a lost database connection during a transaction does not end the gateway or the tools', async () => {
  const a = await lab.person('alice').start(emailOnly());
  let on = true, n = 0;
  const load = Array.from({ length: 8 }, async (_, k) => { while (on) await post('act', a.request('email', { to: 'x@example.test', subject: `cut-${n++}` }), k % 2).catch(() => sleep(20)); });
  const dead = new Set<string>();
  for (let i = 0; i < 8; i++) {
    await sleep(250);
    await rows(`select pg_terminate_backend(pid) from pg_stat_activity where datname in ('gateway','tools') and state <> 'idle' and pid <> pg_backend_pid()`).catch(() => undefined);
    await sleep(150);
    for (const g of ['gw0', 'gw1', 'tools']) if (!lab.alive(g)) { if (!dead.has(g)) console.log(`${g} ended:\n${tail(g)}`); dead.add(g); await lab.up(g); }
  }
  on = false; await Promise.all(load);
  await plantFaults();
  assert.deepEqual([...dead], []);
});

test('a resend needs a new approval when the person has lowered the approval limit since', async () => {
  const alice = lab.person('alice'), a = await alice.start({ caps: [{ tool: 'pay' }], exp: far() }), note = `f-lost-limit-${randomUUID()}`;
  const strict = PEOPLE['alice']!.map((e) => (e.tool === 'pay' ? { ...e, approveAbove: 10 } : e));
  try {
    const first = a.act('pay', { card: 'alice-card', merchant: 'limit', amount: 40_000, note });
    await until('sent', async () => (await rows(`select 1 from actions where args->>'note' = $1`, [note])).length);
    await lab.gateway.query(`update people set entitlements = $1 where id = 'alice'`, [JSON.stringify(strict)]);
    const r = await first;
    assert.equal(r.status, 'unknown');
    await until('recovered', async () => (await rows(`select 1 from actions where id = $1 and state not in ('sent','unknown')`, [r.action])).length);
    await sealed();
    const said = (await doAudit()).findings.filter((f) => f.action === r.action);
    assert.deepEqual({ effects: await landed(note), said }, { effects: 0, said: [] });
  } finally { await lab.gateway.query(`update people set entitlements = $1 where id = 'alice'`, [JSON.stringify(PEOPLE['alice'])]); }
});

test('a captured start request is not good for a second task after the token service restarted', async () => {
  const m = seal('start', lab.keys.people['alice']!, { person: 'alice', holder: newIdentity().key, limits: { ...emailOnly(), calls: 1 }, ...once() });
  const one = await call('POST', `${URLS.issuer}/start`, m);
  assert.equal(one.status, 200);
  await lab.kill('issuer'); await lab.up('issuer');
  const two = await call('POST', `${URLS.issuer}/start`, m);
  assert.ok(two.status !== 200 || two.body.body.id === one.body.body.id, 'a second root grant with a fresh budget');
});

test('the audit does not accuse an honest gateway of an action that is still being recovered', async () => {
  const a = await lab.person('alice').start({ caps: [{ tool: 'ticket' }], exp: far() }), note = `open-${randomUUID()}`;
  await call('POST', `${URLS.gw[0]}/failpoint`, { point: 'after-intent', tag: note });
  void a.act('ticket', { project: 'shared', title: note, note }).catch(() => undefined);
  await until('stopped before sending', async () => (await call('GET', `${URLS.gw[0]}/failpoint`)).body.length > 0);
  await lab.kill('gw0');
  const id = await until('taken over', async () => (await rows(`select id from actions where args->>'note' = $1 and state = 'unknown'`, [note]))[0]?.id);
  await sealed();
  const said = (await doAudit()).findings.filter((f) => f.action === id);
  await lab.up('gw0');
  assert.deepEqual(said, []);
});

test('a witness line cut short by a crash is reported, not thrown', async () => {
  await sealed();
  const copy = join(lab.dir, 'torn.jsonl');
  copyFileSync(lab.witness, copy); appendFileSync(copy, '{"body":{"seq":12,"ha');
  assert.ok((await doAudit(copy)).findings.length > 0);
});

test('an agent cannot make the audit reject its own allowed action (grant id sent as a number)', async () => {
  const root = await lab.person('alice').start(emailOnly()), kid = newIdentity(), id = String(1e9 + Math.floor(Math.random() * 1e9)), note = `num-${id}`;
  assert.equal((await post('grants', seal('delegate', root.me, { id, parent: root.grant, holder: kid.key, limits: emailOnly() }))).status, 200);
  const r = (await post('act', seal('act', kid, { grant: Number(id), tool: 'email', args: { to: 'x@example.test', subject: 's', note }, ...once() }))).body;
  await sealed();
  const said = (await doAudit()).findings.filter((f) => r.action && f.action === r.action);
  assert.deepEqual(said, [], `answer ${r.status}, effects ${await landed(note)}`);
});

test('a deeply nested field in a valid request cannot stop the sealer', async () => {
  const a = await lab.person('alice').start(emailOnly()), key = createPrivateKey({ key: Buffer.from(a.me.secret, 'base64url'), format: 'der', type: 'pkcs8' });
  // Written as text, because this process would run out of stack too.
  const send = async (depth: number) => {
    const { at, nonce } = once(), nest = '['.repeat(depth) + ']'.repeat(depth);
    const body = `{"args":{"subject":"deep-${nonce}","to":"x@example.test"},"at":${at},"grant":"${a.grant}","nonce":"${nonce}","tool":"email","x":${nest}}`;
    const sig = sign(null, Buffer.from(`agent-authority/v1/act\n${body}`), key).toString('base64url');
    const r = await fetch(`${URLS.gw[0]}/act`, { method: 'POST', body: `{"body":${body},"key":"${a.me.key}","sig":"${sig}"}` });
    return (await r.json() as { status: string; reason?: string });
  };
  // How deep a process can go depends on its stack use, which is larger while its code is new. A message that one gateway only
  // just accepts may be too deep for the process that has to seal it, because an event wraps it in a few more levels.
  const traffic = async (n: number) => { const b = await lab.person('alice').start(emailOnly()); for (let i = 0; i < n; i++) await post('act', b.request('email', { to: 'x@example.test', subject: `warm-${i}` }), i % 2); };
  const open = async () => (await rows('select count(*) as n from events where seq is null'))[0].n as number;
  await traffic(100);
  let lo = 1, hi = 20_000;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if ((await send(mid)).status === 'done') lo = mid; else hi = mid - 1; }
  for (let i = 0; i < 5; i++) await send(lo);
  await Promise.all([lab.kill('gw0'), lab.kill('gw1')]); await lab.up('gw0'); await lab.up('gw1'); // before the last ones are sealed
  await sleep(2000);
  const restarted = await open();
  await sleep(5000);
  const idle = await open();
  await traffic(300); await sleep(1500);
  const left = { n: await open() }, checked = await doAudit().then(() => 'audit ran', (e: Error) => `audit threw: ${e.message}`);
  console.log(`deepest accepted: ${lo}; unsealed 2 s after a restart: ${restarted}, after 7 s: ${idle}, after 300 more actions: ${left.n}; ${checked}`);
  assert.deepEqual([idle, checked], [0, 'audit ran'], 'one agent stopped the sealing of everybody\'s events');
  assert.equal(left.n, 0, 'the sealer is stuck, for every task');
});
