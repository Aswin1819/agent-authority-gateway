// Orderings that a killed process cannot place exactly. Two gateways run inside this test, with a scripted tool.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Agent } from '../../src/agent.ts';
import { audit } from '../../src/gateway/audit.ts';
import { Gateway } from '../../src/gateway/core.ts';
import type { Outcome, ToolClient } from '../../src/gateway/toolclient.ts';
import { seal } from '../../src/crypto.ts';
import { Lab, sleep, until } from '../../src/lab/lab.ts';

let lab: Lab;
const sends: string[] = [];
let onSend: (ref: string) => Promise<Outcome> = async () => ({ proof: 'happened', result: null });
let onLookup: (ref: string) => Promise<Outcome | 'absent'> = async () => 'absent';
const tool = { send: (_t: string, ref: string) => { sends.push(ref); return onSend(ref); }, lookup: (_t: string, ref: string) => onLookup(ref), void: async () => ({ proof: 'none' }) } as unknown as ToolClient;
let gws: Gateway[];
before(async () => {
  lab = await Lab.start('test-recovery', { gateways: 1, env: { RECOVER: '0' } });
  gws = [0, 1].map(() => new Gateway({ pool: lab.gateway, tools: tool, issuerKey: lab.keys.issuer.key, mode: 'lock', unsafe: new Set() }));
});
after(() => lab?.stop());

const limits = (more = {}) => ({ caps: [{ tool: 'ticket' }, { tool: 'email' }], exp: Date.now() + 600_000, ...more });
const act = (a: Agent, tool: string, args: Record<string, string>, g = 0) => gws[g]!.act(a.request(tool, args) as never);
const state = async (id: string) => (await lab.gateway.query('select state, generation, attempt from actions where id = $1', [id])).rows[0];
const both = async (done: () => Promise<boolean>) => until('recovery', async () => { await Promise.all(gws.map((g) => g.recoverOnce())); return done(); }, 12_000, 100);

test('two gateways recovering one action send it once', async () => {
  const a = await lab.person('alice').start(limits());
  let n = 0;
  onSend = async () => (n++ === 0 ? { proof: 'none' } : { proof: 'happened', result: { n } });
  const r = await act(a, 'ticket', { project: 'shared', title: 'two gateways' });
  assert.equal(r.status, 'unknown');
  await both(async () => (await state(r.action!)).state === 'done');
  assert.equal(n, 2);
  assert.equal((await state(r.action!)).attempt, 2);
});

test('proof that arrives after "never arrived" is recorded, counted and never hidden', async () => {
  const root = await lab.person('alice').start(limits({ calls: 10 })), first = await root.delegate(limits()), second = await root.delegate(limits());
  let prove = (_: Outcome) => undefined as void;
  onSend = (ref) => ref.endsWith(':1') ? new Promise((ok) => { prove = ok as typeof prove; }) : Promise.resolve({ proof: 'happened', result: 'second' });
  const args = { project: 'shared', title: 'slow proof' }, lost = act(first, 'ticket', args);
  const id = await until('sent', async () => (await lab.gateway.query(`select id from actions where args->>'title' = 'slow proof'`)).rows[0]?.id as string);
  await lab.person('alice').revoke(first.grant);
  await both(async () => (await state(id)).state === 'stopped');
  // A colleague with valid authority asks for the same thing: a new generation.
  assert.equal((await act(second, 'ticket', args, 1)).status, 'done');
  assert.equal((await state(id)).generation, 2);
  prove({ proof: 'happened', result: 'first' });
  await lost;
  assert.equal((await lab.gateway.query(`select 1 from events where kind = 'contradiction' and action = $1`, [id])).rowCount, 1);
  assert.equal((await lab.gateway.query('select calls_used from grants where id = $1', [root.grant])).rows[0].calls_used, 2, 'both effects count against the budget');
  const problems = (await audit(lab.gateway, 'no-such-file', lab.keys.sealer.key, lab.keys.issuer.key)).findings.map((f) => f.problem);
  assert.ok(problems.includes('contradiction_recorded') && problems.includes('witness_missing'));
});

test("a person's statement closes one attempt, not a later one; a late proof beats it", async () => {
  const alice = lab.person('alice'), a = await alice.start(limits());
  onSend = async () => ({ proof: 'none' });
  const args = { to: 'x@example.test', subject: 'statement' };
  const r = await act(a, 'email', args);
  await both(async () => (await state(r.action!)).state === 'held');
  const say = (happened: boolean) => seal('settle', alice.me, { action: r.action!, generation: r.generation!, digest: r.digest!, happened, at: Date.now(), nonce: randomUUID() });
  const stale = say(false);
  assert.equal((await gws[0]!.settle(say(false) as never)).status, 'stopped');
  assert.equal((await act(a, 'email', args)).status, 'unknown');
  await both(async () => (await state(r.action!)).state === 'held');
  await assert.rejects(gws[0]!.settle(stale as never), /something_else/);
  assert.equal((await state(r.action!)).state, 'held');
});

test('an agent whose grant was revoked is told that its earlier action happened', async () => {
  const alice = lab.person('alice'), a = await alice.start(limits());
  onSend = async () => ({ proof: 'happened', result: 1 });
  const args = { to: 'x@example.test', subject: 'told' };
  await act(a, 'email', args);
  await alice.revoke(a.grant);
  const again = await act(a, 'email', args);
  assert.deepEqual([again.status, again.reason, again.repeated], ['done', 'revoked', true]);
  assert.equal((await act(a, 'email', { ...args, subject: 'new' })).status, 'refused');
});

test('a frozen gateway does not send late', async () => {
  const a = await lab.person('alice').start(limits()), before = sends.length, real = performance.now.bind(performance);
  // The clock jumps between the commit and the send.
  let calls = 0;
  performance.now = () => real() + (calls++ > 0 ? 60_000 : 0);
  try {
    const r = await act(a, 'email', { to: 'x@example.test', subject: 'frozen' });
    assert.deepEqual([r.status, r.reason], ['failed', 'not_sent_in_time']);
  } finally { performance.now = real; }
  assert.equal(sends.length, before);
  await sleep(10);
});
