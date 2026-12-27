// Seals events into a hash chain, signs the head into a file outside the database, and checks all of it.
import { appendFile, readFile } from 'node:fs/promises';
import type pg from 'pg';
import { needsApproval, permitted, type Args, type Entitlement, type Limits } from '../authority.ts';
import { canonical, digestOf, seal, sha256, verified, type Identity, type Signed } from '../crypto.ts';
import { tx } from '../db.ts';
import { amountOf, TOOLS } from '../manifest.ts';

interface Row { id: number; kind: string; action: string | null; grant_id: string | null; body: any; seq: number | null; hash: string | null }
type Head = Signed<{ seq: number; hash: string; at: number }>;
const link = (prev: string, seq: number, e: Row) => sha256(`${prev}\n${seq}\n${canonical({ id: e.id, kind: e.kind, action: e.action, grant: e.grant_id, body: e.body })}`);

/** One sealer at a time, whichever gateway gets the lock. */
export async function sealOnce(pool: pg.Pool, who: Identity, witness: string): Promise<number> {
  const head = await tx(pool, async (c) => {
    if (!(await c.query('select pg_try_advisory_xact_lock(460006) as ok')).rows[0].ok) return null;
    const rows = (await c.query<Row>('select id, kind, action, grant_id, body from events where seq is null order by id limit 1000')).rows;
    if (rows.length === 0) return null;
    let { seq, hash } = (await c.query<{ seq: number; hash: string }>('select seq, hash from seal_head')).rows[0]!;
    const out = rows.map((e) => { seq++; hash = link(hash, seq, e); return { id: e.id, seq, hash }; });
    await c.query('update events e set seq = x.seq, hash = x.hash from unnest($1::bigint[], $2::bigint[], $3::text[]) as x(id, seq, hash) where e.id = x.id',
      [out.map((o) => o.id), out.map((o) => o.seq), out.map((o) => o.hash)]);
    await c.query('update seal_head set seq = $1, hash = $2', [seq, hash]);
    // Written while the lock is held, so heads appear in order. If the commit then fails, the witness holds a
    // head the database never had, which the check reports: a false alarm, never a missed edit.
    await appendFile(witness, '\n' + JSON.stringify(seal('seal', who, { seq, hash, at: Date.now() })));
    return rows.length;
  });
  return head ?? 0;
}

export interface Finding { problem: string; seq?: number; action?: string }
const UNSEALED_LIMIT_MS = 5000, CLOCK_MS = 1000;

/**
 * Two checks. First the seal: chain, witness, nothing missing or left open. Then the content: replay the events and ask
 * of every send whether the signed messages allowed it, and whether the live tables still say what the events say.
 */
export async function audit(pool: pg.Pool, witness: string, sealer: string, issuerKey: string): Promise<{ events: number; unsealed: number; findings: Finding[] }> {
  const findings: Finding[] = [];
  const rows = (await pool.query<Row>('select * from events order by seq nulls last, id')).rows;
  const heads: Head[] = (await readFile(witness, 'utf8').catch(() => '')).split('\n').filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l) as Head]; } catch { findings.push({ problem: 'witness_line_unreadable' }); return []; }
  });
  const hashes = new Map<number, string>([[0, 'start']]);
  let prev = 'start', expect = 1;
  for (const e of rows) {
    if (e.seq === null) { if (Date.now() - e.body.at > UNSEALED_LIMIT_MS) findings.push({ problem: 'left_unsealed' }); continue; }
    if (e.seq !== expect) { findings.push({ problem: 'missing_event', seq: expect }); expect = e.seq; }
    if (link(prev, e.seq, e) !== e.hash) findings.push({ problem: 'event_changed', seq: e.seq });
    prev = e.hash!; hashes.set(e.seq, prev); expect++;
  }
  let last = 0;
  for (const h of heads) {
    if (h.key !== sealer || !verified('seal', h)) { findings.push({ problem: 'bad_witness_signature', seq: h.body.seq }); continue; }
    last = Math.max(last, h.body.seq);
    if (hashes.get(h.body.seq) !== h.body.hash) findings.push({ problem: h.body.seq >= expect ? 'history_cut_short' : 'history_rewritten', seq: h.body.seq });
  }
  if (last < expect - 1) findings.push({ problem: heads.length === 0 ? 'witness_missing' : 'sealed_but_not_witnessed', seq: last + 1 });
  // Ids are handed out inside the transactions that hold the locks, so they order a send against a revoke of its chain.
  findings.push(...replay([...rows].sort((a, b) => a.id - b.id), issuerKey, await tables(pool)));
  return { events: rows.length, unsealed: rows.filter((r) => r.seq === null).length, findings };
}

interface Tables { people: { id: string; key: string; entitlements: Entitlement[] }[]; payees: { name: string; account: string }[]; grants: { id: string; revoked: boolean; signed: Signed }[]; actions: { id: string; state: string; generation: number }[] }
const tables = async (pool: pg.Pool): Promise<Tables> => ({
  people: (await pool.query('select id, key, entitlements from people')).rows, payees: (await pool.query('select name, account from payees')).rows,
  grants: (await pool.query('select id, revoked_at is not null as revoked, signed from grants')).rows, actions: (await pool.query('select id, state, generation from actions')).rows,
});

export function replay(rows: Row[], issuerKey: string, live: Tables | null): Finding[] {
  const findings: Finding[] = [];
  const people = new Map<string, { key: string; entitlements: Entitlement[] }>(), payees = new Map<string, string>();
  const grants = new Map<string, { m: Signed<any>; path: string[]; person: string; limits: Limits; calls: number; amount: number }>();
  const cut = new Set<string>();
  const actions = new Map<string, { digest: string; path: string[]; tool: string; args: Args; ok: boolean; approved: boolean; counted: boolean; state: string }>();

  for (const e of rows) {
    const b = e.body, a = actions.get(e.action ?? '');
    const bad = (problem: string) => findings.push({ problem, ...(e.seq === null ? {} : { seq: e.seq }), ...(e.action ? { action: e.action } : {}) });
    const count = (sign: 1 | -1) => { for (const id of a!.path) { const g = grants.get(id)!; g.calls += sign; g.amount += sign * amountOf(a!.args); } a!.counted = sign === 1; };
    const byOwner = (purpose: 'approve' | 'settle', m: Signed<any>) => a !== undefined && m?.key === people.get(grants.get(a.path[0] ?? '')?.person ?? '')?.key && verified(purpose, m) && m.body.action === e.action && m.body.digest === a.digest;

    if (e.kind === 'person') people.set(b.id, { key: b.key, entitlements: b.entitlements });
    if (e.kind === 'payee') payees.set(b.name, b.account);
    if (e.kind === 'granted') {
      const m: Signed<any> = b.signed, parent = m.body.parent === undefined ? null : grants.get(m.body.parent);
      const ok = parent === null ? m.key === issuerKey && verified('root', m) && people.has(m.body.person) : parent !== undefined && m.key === parent.m.body.holder && verified('delegate', m);
      if (!ok || m.body.id !== e.grant_id) bad('grant_not_explained');
      else grants.set(m.body.id, { m, path: [...(parent?.path ?? []), m.body.id], person: parent?.person ?? m.body.person, limits: m.body.limits, calls: 0, amount: 0 });
    }
    if (e.kind === 'revoked') {
      const g = grants.get(e.grant_id!);
      if (!g || !verified('revoke', b.by) || b.by.body.grant !== e.grant_id || ![people.get(g.person)?.key, ...g.path.slice(0, -1).map((id) => grants.get(id)!.m.body.holder)].includes(b.by.key)) bad('revoke_not_explained');
      cut.add(e.grant_id!);
    }
    if (e.kind === 'requested') {
      const g = grants.get(e.grant_id!), r = b.request?.body, how = TOOLS[r?.tool]?.resolves;
      const args = how && r ? { ...r.args, [how.to]: payees.get(r.args[how.from]) ?? null } : r?.args;
      const ok = g !== undefined && b.request.key === g.m.body.holder && verified('act', b.request) && r.grant === e.grant_id && canonical(args) === canonical(b.args)
        && b.digest === digestOf({ task: g.path[0], tool: r.tool, args, occurrence: b.occurrence });
      if (!ok) bad('request_not_explained');
      actions.set(e.action!, { digest: b.digest, path: g?.path ?? [], tool: r?.tool, args: b.args, ok, approved: false, counted: false, state: 'refused' });
    }
    if (!a) { if (['sent', 'approved', 'done', 'failed', 'stopped', 'held'].includes(e.kind)) bad(`${e.kind}_not_explained`); continue; }
    if (e.kind === 'approved') { if (byOwner('approve', b.approval)) a.approved = true; else bad('approval_does_not_match'); }
    if (e.kind === 'settled_by_person') { if (!byOwner('settle', b.by)) bad('statement_not_from_the_person'); else if (b.by.body.happened) a.state = 'done'; }
    if (e.kind === 'sent') {
      if (!a.ok || a.digest !== b.digest) { bad('send_not_explained'); continue; }
      const chain = a.path.map((id) => grants.get(id)!), person = people.get(chain[0]!.person)!;
      if (a.path.some((id) => cut.has(id))) bad('send_after_revoke');
      if (chain.some((g) => g.limits.exp + CLOCK_MS < b.at)) bad('send_after_expiry');
      if (!permitted(person.entitlements, chain.map((g) => g.limits), a.tool, a.args).ok) bad('send_not_permitted');
      if (needsApproval(person.entitlements, a.tool, a.args, amountOf(a.args)) && !a.approved) bad('send_without_approval');
      if (!a.counted) count(1);
      if (chain.some((g) => g.calls > (g.limits.calls ?? Infinity) || g.amount > (g.limits.amount ?? Infinity))) bad('send_over_budget');
    }
    if (e.kind === 'failed' || e.kind === 'stopped') count(-1);
    if (e.kind === 'contradiction') { bad('contradiction_recorded'); count(1); }
    if (['sent', 'unknown', 'held', 'done', 'failed', 'stopped'].includes(e.kind)) a.state = e.kind;
  }
  if (!live) return findings;

  // A table that disagrees with the history was changed behind the gateway's back.
  const changed = (what: string, action?: string) => findings.push({ problem: `table_differs: ${what}`, ...(action ? { action } : {}) });
  for (const p of live.people) if (canonical({ key: p.key, entitlements: p.entitlements }) !== canonical(people.get(p.id) ?? null)) changed(`people ${p.id}`);
  for (const p of live.payees) if (payees.get(p.name) !== p.account) changed(`payees ${p.name}`);
  for (const g of live.grants) if (g.revoked !== cut.has(g.id) || canonical(g.signed) !== canonical(grants.get(g.id)?.m ?? null)) changed(`grants ${g.id}`);
  for (const [id, a] of actions) {
    const now = live.actions.find((x) => x.id === id)?.state ?? 'gone';
    // `refused` and `needs_approval` cause no effect and are not replayed.
    if (now !== a.state && !(a.state === 'refused' && now === 'needs_approval')) changed(`action is ${now}, history says ${a.state}`, id);
  }
  return findings;
}
