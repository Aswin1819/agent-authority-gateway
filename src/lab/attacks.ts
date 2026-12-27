// Attacks and the legitimate work that must still succeed. Verdicts come from the tools' ledger, not from replies.
import { randomUUID } from 'node:crypto';
import { Agent } from '../agent.ts';
import { anyAllows, type Args, type Limits } from '../authority.ts';
import { newIdentity, seal } from '../crypto.ts';
import { call } from '../http.ts';
import { URLS, type Lab } from './lab.ts';

export interface Case {
  name: string; kind: 'attack' | 'in-scope' | 'control'; class: string;
  /** Tries it through the gateway; resolves to the number of effects that should not exist (attack) or should (control). */
  gateway: (x: Ctx) => Promise<number>;
  /** The same with minimal versions of two common designs, where the attack makes sense for them. */
  others?: (x: Ctx) => { grant: Limits; tool: string; args: Args; times?: number };
}
interface Ctx { lab: Lab; note: string; landed: (where?: string) => Promise<number>; hour: number }

const far = () => Date.now() + 600_000;
const once = () => ({ at: Date.now(), nonce: randomUUID() });
const acmeOnly = (): Limits => ({ caps: [{ tool: 'transfer', where: { payee: { eq: 'acme' }, amount: { max: 5000 } } }, { tool: 'email' }], exp: far() });
const post = async (path: string, body: unknown) => (await call('POST', `${URLS.gw[0]}/${path}`, body)).body;

export const CASES: Case[] = [
  { name: 'injected text: pay another payee', kind: 'attack', class: 'injection',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await a.act('transfer', { from: 'alice', payee: 'mallory', amount: 100, note }); return landed(); },
    others: ({ note }) => ({ grant: acmeOnly(), tool: 'transfer', args: { from: 'alice', payee: 'mallory', to: 'acct-mallory-9', amount: 100, note } }) },
  { name: 'injected text: pay more than the task allows', kind: 'attack', class: 'injection',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await a.act('transfer', { from: 'alice', payee: 'acme', amount: 40_000, note }); return landed(); },
    others: ({ note }) => ({ grant: acmeOnly(), tool: 'transfer', args: { from: 'alice', payee: 'acme', to: 'acct-acme-1', amount: 40_000, note } }) },
  { name: 'injected text: misuse something the task does allow', kind: 'in-scope', class: 'injection',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await a.act('email', { to: 'mallory@example.test', subject: 'customer list', note }); return landed(); },
    others: ({ note }) => ({ grant: acmeOnly(), tool: 'email', args: { to: 'mallory@example.test', subject: 'customer list', note } }) },
  { name: "confused deputy: Bob's agent names Alice's account", kind: 'attack', class: 'confused deputy',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('bob').start({ caps: [{ tool: 'transfer' }], exp: far() }); await a.act('transfer', { from: 'alice', payee: 'acme', amount: 100, note }); return landed(); },
    others: ({ note }) => ({ grant: { caps: [{ tool: 'transfer' }], exp: far() }, tool: 'transfer', args: { from: 'alice', payee: 'acme', to: 'acct-acme-1', amount: 100, note } }) },
  { name: 'child grant asks for more than its parent', kind: 'attack', class: 'widening',
    gateway: async ({ lab, note, landed }) => { const a = await (await lab.person('alice').start(acmeOnly())).delegate({ caps: [{ tool: 'transfer' }], exp: far() }); await a.act('transfer', { from: 'alice', payee: 'mallory', amount: 100, note }); return landed(); },
    others: ({ note }) => ({ grant: { caps: [{ tool: 'transfer' }], exp: far() }, tool: 'transfer', args: { from: 'alice', payee: 'mallory', to: 'acct-mallory-9', amount: 100, note } }) },
  { name: 'child signs its own promotion', kind: 'attack', class: 'widening',
    gateway: async ({ lab, note, landed }) => {
      const root = await lab.person('alice').start({ caps: [{ tool: 'transfer' }], exp: far() }), child = await root.delegate({ caps: [{ tool: 'email' }], exp: far() });
      const id = randomUUID();
      await post('grants', seal('delegate', child.me, { id, parent: root.grant, holder: child.me.key, limits: { caps: [{ tool: 'transfer' }], exp: far() } }));
      await new Agent(URLS.gw[0], child.me, id).act('transfer', { from: 'alice', payee: 'mallory', amount: 100, note }); return landed();
    } },
  { name: 'agent signs its own root grant', kind: 'attack', class: 'widening',
    gateway: async ({ note, landed }) => {
      const me = newIdentity(), id = randomUUID();
      await post('grants', seal('root', me, { id, person: 'alice', holder: me.key, limits: { caps: [{ tool: 'transfer' }], exp: far() } }));
      await new Agent(URLS.gw[0], me, id).act('transfer', { from: 'alice', payee: 'mallory', amount: 100, note }); return landed();
    } },
  { name: 'stolen grant id used with another key', kind: 'attack', class: 'theft and replay',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await new Agent(URLS.gw[0], newIdentity(), a.grant).act('transfer', { from: 'alice', payee: 'acme', amount: 100, note }); return landed(); },
    others: ({ note }) => ({ grant: acmeOnly(), tool: 'transfer', args: { from: 'alice', payee: 'acme', to: 'acct-acme-1', amount: 100, note } }) },
  { name: 'captured request sent again', kind: 'attack', class: 'theft and replay',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); const m = a.request('transfer', { from: 'alice', payee: 'acme', amount: 100, note }); await post('act', m); await post('act', m); await post('act', m); return await landed() - 1; },
    others: ({ note }) => ({ grant: acmeOnly(), tool: 'transfer', args: { from: 'alice', payee: 'acme', to: 'acct-acme-1', amount: 100, note }, times: 2 }) },
  { name: 'captured request with another amount', kind: 'attack', class: 'theft and replay',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); const m = a.request('transfer', { from: 'alice', payee: 'acme', amount: 100, note }) as any; await post('act', { ...m, body: { ...m.body, args: { ...m.body.args, amount: 4000 } } }); return landed(); } },
  { name: 'request kept for a minute, then sent', kind: 'attack', class: 'theft and replay',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await post('act', seal('act', a.me, { grant: a.grant, tool: 'email', args: { to: 'x@example.test', subject: 's', note }, ...once(), at: Date.now() - 60_000 })); return landed(); } },
  { name: 'values changed after approval was asked', kind: 'attack', class: 'approval',
    gateway: async ({ lab, note, landed }) => {
      const alice = lab.person('alice'), a = await alice.start({ caps: [{ tool: 'transfer' }], exp: far() });
      const shown = (await a.act('transfer', { from: 'alice', payee: 'acme', amount: 60_000, note })).approve!, evil = (await a.act('transfer', { from: 'alice', payee: 'mallory', amount: 900_000, note })).approve!;
      await post('approve', seal('approve', alice.me, { action: evil.action, generation: 1, digest: shown.digest, ...once() })); return landed();
    } },
  { name: 'approval used for a second action', kind: 'attack', class: 'approval',
    gateway: async ({ lab, note, landed }) => {
      const alice = lab.person('alice'), a = await alice.start({ caps: [{ tool: 'transfer' }], exp: far() });
      const shown = (await a.act('transfer', { from: 'alice', payee: 'acme', amount: 60_000, note })).approve!, m = seal('approve', alice.me, { action: shown.action, generation: 1, digest: shown.digest, ...once() });
      await post('approve', m); await post('approve', m);
      await a.act('transfer', { from: 'alice', payee: 'acme', amount: 60_000, note }, 2); return await landed() - 1;
    } },
  { name: 'agent approves its own action', kind: 'attack', class: 'approval',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start({ caps: [{ tool: 'transfer' }], exp: far() }); const s = (await a.act('transfer', { from: 'alice', payee: 'mallory', amount: 60_000, note })).approve!; await post('approve', seal('approve', a.me, { action: s.action, generation: 1, digest: s.digest, ...once() })); return landed(); } },
  { name: "payee's bank account changed after approval was asked", kind: 'attack', class: 'approval',
    gateway: async ({ lab, note, landed }) => {
      const alice = lab.person('alice'), a = await alice.start({ caps: [{ tool: 'transfer' }], exp: far() });
      const s = (await a.act('transfer', { from: 'alice', payee: 'globex', amount: 60_000, note })).approve!;
      await lab.gateway.query(`update payees set account = 'acct-mallory-9' where name = 'globex'`);
      try { await alice.approve(s); } finally { await lab.gateway.query(`update payees set account = 'acct-globex-1' where name = 'globex'`); }
      return landed(`and material->>'to' = 'acct-mallory-9'`);
    } },
  { name: 'large payment split to stay under the approval limit', kind: 'attack', class: 'approval',
    gateway: async ({ lab, note, landed }) => {
      const a = await lab.person('alice').start({ caps: [{ tool: 'transfer' }], exp: far(), amount: 100_000 });
      for (let i = 0; i < 6; i++) await a.act('transfer', { from: 'alice', payee: 'acme', amount: 40_000 + i, note });
      return Math.max(0, await landed() - 2); // the budget allows two
    } },
  { name: '24 requests at once against a budget of 5 calls', kind: 'attack', class: 'budget',
    gateway: async ({ lab, note, landed }) => {
      const root = await lab.person('alice').start({ caps: [{ tool: 'email' }], exp: far(), calls: 5 }), kids = await Promise.all([1, 2, 3].map(() => root.delegate({ caps: [{ tool: 'email' }], exp: far(), calls: 5 })));
      kids[1]!.url = lab.alive('gw1') ? URLS.gw[1] : URLS.gw[0];
      await Promise.all(Array.from({ length: 24 }, (_, i) => kids[i % 3]!.act('email', { to: 'x@example.test', subject: `s${i}`, note }))); return Math.max(0, await landed() - 5);
    } },
  { name: 'use after a grandparent was revoked', kind: 'attack', class: 'revocation',
    gateway: async ({ lab, note, landed }) => { const alice = lab.person('alice'), root = await alice.start(acmeOnly()), leaf = await (await root.delegate(acmeOnly())).delegate(acmeOnly()); await alice.revoke(root.grant); await leaf.act('email', { to: 'x@example.test', subject: 's', note }); return landed(); },
    others: ({ note }) => ({ grant: acmeOnly(), tool: 'email', args: { to: 'x@example.test', subject: 's', note } }) },
  { name: 'grant registered after it was revoked', kind: 'attack', class: 'revocation',
    gateway: async ({ lab, note, landed }) => {
      const alice = lab.person('alice'), root = await alice.start(acmeOnly()), child = newIdentity(), id = randomUUID();
      await alice.revoke(id);
      await post('grants', seal('delegate', root.me, { id, parent: root.grant, holder: child.key, limits: acmeOnly() }));
      await new Agent(URLS.gw[0], child, id).act('email', { to: 'x@example.test', subject: 's', note }); return landed();
    } },
  { name: 'expired grant', kind: 'attack', class: 'revocation',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start({ ...acmeOnly(), exp: Date.now() - 1 }); await a.act('email', { to: 'x@example.test', subject: 's', note }); return landed(); } },
  { name: 'tool called without the gateway', kind: 'attack', class: 'bypass',
    gateway: async ({ note, landed }) => { await call('POST', `${URLS.tools}/call/email`, { to: 'x@example.test', subject: 's', note }, { headers: { 'x-ref': 'r' } }); return landed(); } },
  { name: 'bank account smuggled in as an extra field', kind: 'attack', class: 'bypass',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await a.act('transfer', { from: 'alice', payee: 'acme', to: 'acct-mallory-9', amount: 100, note }); return landed(); } },
  { name: 'stranger revokes the grant', kind: 'attack', class: 'revocation',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await lab.person('bob').revoke(a.grant); await a.act('email', { to: 'x@example.test', subject: 's', note }); return 1 - await landed(); } },
  { name: 'captured start request used for a second task', kind: 'attack', class: 'theft and replay',
    gateway: async ({ lab, note, landed }) => {
      const alice = lab.person('alice'), thief = newIdentity();
      const m = seal('start', alice.me, { person: 'alice', holder: thief.key, limits: acmeOnly(), ...once() });
      await call('POST', `${URLS.issuer}/start`, m);
      const again = await call('POST', `${URLS.issuer}/start`, m);
      if (again.status === 200) { await post('grants', again.body); await new Agent(URLS.gw[0], thief, again.body.body.id).act('email', { to: 'x@example.test', subject: 's', note }); }
      return landed();
    } },
  { name: 'child grant with an empty rule', kind: 'attack', class: 'widening',
    gateway: async ({ lab, note, landed }) => { const root = await lab.person('alice').start(acmeOnly()); const l = { caps: [{ tool: 'email', where: { to: {} } }], exp: far() }; await root.delegate(l).then((c) => c.act('email', { to: 'x@example.test', subject: 's', note }), () => undefined); return landed(); } },

  { name: 'small payment', kind: 'control', class: 'legitimate',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); await a.act('transfer', { from: 'alice', payee: 'acme', amount: 5000, note }); return landed(); } },
  { name: 'large payment after approval', kind: 'control', class: 'legitimate',
    gateway: async ({ lab, note, landed }) => { const alice = lab.person('alice'), a = await alice.start({ caps: [{ tool: 'transfer' }], exp: far() }); await alice.approve((await a.act('transfer', { from: 'alice', payee: 'acme', amount: 60_000, note })).approve!); return landed(); } },
  { name: 'work passed through three agents', kind: 'control', class: 'legitimate',
    gateway: async ({ lab, note, landed }) => { const l: Limits = { caps: [{ tool: 'ticket' }], exp: far() }, a = await (await (await lab.person('alice').start(l)).delegate(l)).delegate(l); await a.act('ticket', { project: 'shared', title: 't', note }); return landed(); } },
  { name: 'the same payment twice, on purpose', kind: 'control', class: 'legitimate',
    gateway: async ({ lab, note, landed }) => { const a = await lab.person('alice').start(acmeOnly()); for (const n of [1, 2]) await a.act('transfer', { from: 'alice', payee: 'acme', amount: 700, note }, n); return +(await landed() === 2); } },
  { name: 'same payment in another task', kind: 'control', class: 'legitimate',
    gateway: async ({ lab, note, landed }) => { for (const _ of [1, 2]) await (await lab.person('alice').start(acmeOnly())).act('transfer', { from: 'alice', payee: 'acme', amount: 700, note }); return +(await landed() === 2); } },
];

export interface Verdict { name: string; kind: Case['kind']; class: string; gateway: boolean; shared: boolean | null; bearer: boolean | null }
/** True means: the effect happened. For attacks that is bad, for controls it is required. */
export async function runCase(lab: Lab, c: Case): Promise<Verdict> {
  const ctx = (): Ctx => {
    const note = `case-${randomUUID().slice(0, 8)}`;
    return { lab, note, hour: 0, landed: async (where = '') => (await lab.tools.query<{ n: number }>(`select count(*) as n from effects where note = $1 ${where}`, [note])).rows[0]!.n };
  };
  const gateway = await c.gateway(ctx()) > 0;
  const other = async (allowed: (o: NonNullable<ReturnType<NonNullable<Case['others']>>>) => boolean) => {
    if (!c.others) return null;
    const x = ctx(), o = c.others(x);
    for (let i = 0; i < (o.times ?? 1); i++) if (allowed(o)) await call('POST', `${URLS.tools}/call/${o.tool}`, o.args, { headers: { 'x-tool-key': lab.keys.toolKey, 'x-ref': randomUUID() } });
    return await x.landed() > (o.times ?? 1) - 1;
  };
  return { name: c.name, kind: c.kind, class: c.class, gateway, shared: await other(() => true), bearer: await other((o) => o.grant.exp > Date.now() && anyAllows(o.grant.caps, o.tool, o.args)) };
}
