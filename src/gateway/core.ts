// The gateway's rules. Every function that starts an effect commits its intent first, in the same
// transaction that checks authority under row locks (docs/decisions/002).
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { needsApproval, permitted, validLimits, type Args, type Entitlement, type Limits } from '../authority.ts';
import { digestOf, verified, type Purpose, type Signed } from '../crypto.ts';
import { tx, type Tx } from '../db.ts';
import { decide } from '../decide.ts';
import { failpoint } from '../failpoints.ts';
import { amountOf, badArgs, fingerprint, TOOLS } from '../manifest.ts';
import type { Outcome, ToolClient } from './toolclient.ts';

export const SEND_DEADLINE_MS = 500;
export const TOOL_TIMEOUT_MS = 800;
const LEASE_MS = SEND_DEADLINE_MS + TOOL_TIMEOUT_MS + 200;
const CLOCK_SKEW_MS = 30_000;
const MAX_DEPTH = 8;

/** lock: the design. The others are the alternatives of decision 002, kept so that they can be measured. */
export type Mode = 'lock' | 'check' | 'cache' | 'ttl';
export interface Config { pool: pg.Pool; tools: ToolClient; issuerKey: string; mode: Mode; unsafe: ReadonlySet<string> }

interface Grant { id: string; path: string[]; depth: number; holder: string; person: string; limits: Limits; revoked_at: Date | null; calls_used: number; amount_used: number }
export interface Action {
  id: string; task: string; grant_id: string; person: string; tool: string; args: Args; digest: string; fingerprint: string; occurrence: number;
  amount: number; state: string; reason: string | null; result: unknown; approval: unknown; generation: number; attempt: number; epoch: number;
}
type Authority = { ok: true; needsApproval: boolean } | { ok: false; why: string };
export interface Answer { status: string; action?: string; digest?: string; generation?: number; reason?: string | null; result?: unknown; repeated?: boolean; approve?: { action: string; generation: number; digest: string; task: string; tool: string; args: Args; occurrence: number } }

export class Refusal extends Error {
  readonly code: number;
  constructor(why: string, code = 403) { super(why); this.code = code; }
}
export const event = (c: Tx, kind: string, action: string | null, grant: string | null, body: unknown) =>
  c.query('insert into events (kind, action, grant_id, body) values ($1,$2,$3,$4)', [kind, action, grant, JSON.stringify({ at: Date.now(), ...(body as object) })]);

const refOf = (a: Action) => `${a.id}:${a.generation}`;
const answer = (a: Action, repeated = false): Answer => ({
  status: a.state === 'sent' ? 'unknown' : a.state, action: a.id, digest: a.digest, generation: a.generation, reason: a.reason, result: a.result, repeated,
  ...(a.state === 'needs_approval' ? { approve: { action: a.id, generation: a.generation, digest: a.digest, task: a.task, tool: a.tool, args: a.args, occurrence: a.occurrence } } : {}),
});

export class Gateway {
  readonly #c: Config;
  readonly #seen = new Map<string, { at: number; revoked: boolean }>();
  constructor(c: Config) { this.#c = c; }

  // ---- messages -------------------------------------------------------------------------------

  /** Checks signature, purpose, age and single use. Who may sign is the caller's question. */
  async #open<T extends { at: number; nonce: string }>(c: Tx, purpose: Purpose, m: Signed<T>): Promise<T> {
    if (typeof m !== 'object' || m === null || typeof m.key !== 'string' || typeof m.body !== 'object' || m.body === null || !verified(purpose, m)) throw new Refusal('bad_signature', 401);
    const { at, nonce } = m.body;
    if (!Number.isSafeInteger(at) || Math.abs(Date.now() - at) > CLOCK_SKEW_MS) throw new Refusal('stale_message', 401);
    if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 100) throw new Refusal('bad_nonce', 401);
    const r = await c.query('insert into nonces (key, nonce) values ($1,$2) on conflict do nothing', [m.key, nonce]);
    if (r.rowCount === 0) throw new Refusal('replayed_message', 401);
    return m.body;
  }

  // ---- grants ---------------------------------------------------------------------------------

  async register(m: Signed<{ id: string; parent?: string; person?: string; holder: string; limits: Limits }>): Promise<Answer> {
    const b = m?.body;
    if (typeof b !== 'object' || b === null || typeof b.id !== 'string' || b.id === '' || b.id.length > 200 || !['string', 'undefined'].includes(typeof b.parent) || !['string', 'undefined'].includes(typeof b.person) || typeof b.holder !== 'string' || !validLimits(b.limits)) throw new Refusal('bad_grant', 400);
    const isRoot = b.parent === undefined;
    if (!verified(isRoot ? 'root' : 'delegate', m)) throw new Refusal('bad_signature', 401);
    return tx(this.#c.pool, async (c) => {
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 6))', [b.id]);
      let path = [b.id], person = b.person ?? '', revokers: string[] = [];
      if (isRoot) {
        if (m.key !== this.#c.issuerKey) throw new Refusal('not_the_token_service', 401);
      } else {
        const p = (await c.query<Grant>('select * from grants where id = $1', [b.parent])).rows[0];
        if (!p) throw new Refusal('unknown_parent', 404);
        if (m.key !== p.holder) throw new Refusal('not_the_holder_of_the_parent', 401);
        if (p.path.length >= MAX_DEPTH) throw new Refusal('chain_too_long');
        person = p.person; path = [...p.path, b.id];
        revokers = (await c.query<{ holder: string }>('select holder from grants where id = any($1)', [p.path])).rows.map((r) => r.holder);
      }
      const who = (await c.query<{ key: string }>('select key from people where id = $1', [person])).rows[0];
      if (!who) throw new Refusal('unknown_person', 404);
      if ((await c.query('select 1 from revoked_early where id = $1 and by_key = any($2)', [b.id, [who.key, ...revokers]])).rowCount) throw new Refusal('revoked');
      const r = await c.query(
        `insert into grants (id, parent, root, person, holder, path, depth, limits, exp, signed)
         values ($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9::float8/1000),$10) on conflict (id) do nothing`,
        [b.id, b.parent ?? null, path[0], person, b.holder, path, path.length - 1, JSON.stringify(b.limits), b.limits.exp, JSON.stringify(m)]);
      if (r.rowCount) await event(c, 'granted', null, b.id, { signed: m });
      else if ((await c.query<{ d: Signed }>('select signed as d from grants where id = $1', [b.id])).rows[0]?.d.sig !== m.sig) throw new Refusal('grant_id_taken', 409);
      return { status: 'ok' };
    });
  }

  /**
   * Reads person and chain, root first, and answers whether this action is allowed now. With `lock` the rows stay
   * locked until commit, so a revoke is ordered before or after the caller's transaction, never in between.
   */
  async #authority(c: Tx | pg.Pool, grantId: string, tool: string, args: Args, lock: boolean): Promise<Authority & { chain: Grant[] }> {
    const g0 = (await c.query<Grant>('select * from grants where id = $1', [grantId])).rows[0];
    if (!g0) return { ok: false, why: 'unknown_grant', chain: [] };
    // Row locks alone let new senders overtake a waiting revoke for ever. Advisory locks queue in order of arrival.
    if (lock && !this.#c.unsafe.has('no-queue')) await c.query('select pg_advisory_xact_lock_shared(hashtextextended(x, 6)) from unnest($1::text[]) x', [g0.path]);
    const person = (await c.query<{ entitlements: Entitlement[] }>(`select entitlements from people where id = $1 ${lock ? 'for share' : ''}`, [g0.person])).rows[0]!;
    const read = (ids: string[], how: string) => ids.length === 0 ? Promise.resolve([]) : c.query<Grant>(`select * from grants where id = any($1) order by depth ${lock ? how : ''}`, [ids]).then((r) => r.rows);
    // A grant with a budget is a counter and needs an exclusive lock. Which grants have one never changes, so
    // this split cannot deadlock: shared rows are only ever updated by a revoke, which holds a single row.
    const limits = (await c.query<Grant>('select id, limits from grants where id = any($1) order by depth', [g0.path])).rows;
    const counted = limits.filter((g) => g.limits.calls !== undefined || g.limits.amount !== undefined).map((g) => g.id);
    const exclusive = this.#c.unsafe.has('no-budget-lock') ? '' : 'for no key update';
    const rows = [...await read(g0.path.filter((id) => !counted.includes(id)), 'for share'), ...await read(counted, exclusive)];
    let chain = rows.sort((a, b) => a.depth - b.depth);
    if (this.#c.unsafe.has('leaf-only')) chain = chain.slice(-1);
    const now = Date.now();
    for (const g of chain) {
      if (await this.#revoked(g)) return { ok: false, why: 'revoked', chain };
      if (g.limits.exp <= now) return { ok: false, why: 'expired', chain };
    }
    const p = permitted(person.entitlements, chain.map((g) => g.limits), tool, args);
    return p.ok ? { ok: true, needsApproval: needsApproval(person.entitlements, tool, args, amountOf(args)), chain } : { ...p, chain };
  }

  async #revoked(g: Grant): Promise<boolean> {
    if (this.#c.mode === 'ttl') return false;
    if (this.#c.mode !== 'cache') return g.revoked_at !== null;
    const known = this.#seen.get(g.id);
    if (known && Date.now() - known.at < 1000) return known.revoked;
    this.#seen.set(g.id, { at: Date.now(), revoked: g.revoked_at !== null });
    return g.revoked_at !== null;
  }

  // ---- acting ---------------------------------------------------------------------------------

  async act(m: Signed<{ grant: string; tool: string; args: Args; occurrence?: number; at: number; nonce: string }>): Promise<Answer> {
    await failpoint('before-intent', m?.body?.args?.['note']);
    const out = await tx(this.#c.pool, async (c): Promise<{ say: Answer } | { send: Action; since: number }> => {
      const b = await this.#open(c, 'act', m);
      // A number would find the row, but the auditor would rightly say that this grant was never named.
      if (typeof b.grant !== 'string' || typeof b.tool !== 'string') throw new Refusal('bad_request', 400);
      const g = (await c.query<Grant>('select * from grants where id = $1', [b.grant])).rows[0];
      if (!g || g.holder !== m.key) throw new Refusal('not_the_holder_of_this_grant', 401);
      const occurrence = b.occurrence ?? 1;
      const bad = badArgs(b.tool, b.args) ?? (Number.isSafeInteger(occurrence) && occurrence > 0 && occurrence < 10_000 ? null : 'bad_occurrence');
      if (bad) throw new Refusal(bad, 400);
      const args = await this.#resolve(c, b.tool, b.args);
      const auth = await this.#authority(c, b.grant, b.tool, args, this.#c.mode === 'lock');
      if (!auth.ok) {
        await event(c, 'refused', null, b.grant, { why: auth.why, request: m });
        // "Refused" must not sound like "it did not happen" when an earlier request of this grant did, or still may.
        const mine = (await c.query<Action>(`select * from actions where task = $1 and fingerprint = $2 and occurrence = $3 and grant_id = $4 and state in ('sent','unknown','held','done')`,
          [g.path[0], fingerprint(b.tool, args), occurrence, b.grant])).rows[0];
        return { say: mine ? { ...answer(mine, true), reason: auth.why } : { status: 'refused', reason: auth.why } };
      }
      const digest = digestOf({ task: g.path[0], tool: b.tool, args, occurrence });
      const fp = this.#c.unsafe.has('no-fingerprint') ? randomUUID() : fingerprint(b.tool, args);
      if (occurrence > 1) {
        const prev = (await c.query<{ state: string }>('select state from actions where task = $1 and fingerprint = $2 and occurrence = $3 for share', [g.path[0], fp, occurrence - 1])).rows[0];
        if (prev?.state !== 'done') return { say: { status: 'refused', reason: 'previous_occurrence_not_done' } };
      }
      const made = await c.query<Action>(
        `insert into actions (task, grant_id, person, tool, args, digest, fingerprint, occurrence, amount, state)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'refused') on conflict (task, fingerprint, occurrence) do nothing returning *`,
        [g.path[0], b.grant, g.person, b.tool, JSON.stringify(args), digest, fp, occurrence, amountOf(args)]);
      let a = made.rows[0];
      if (!a) {
        a = (await c.query<Action>('select * from actions where task = $1 and fingerprint = $2 and occurrence = $3 for update', [g.path[0], fp, occurrence])).rows[0]!;
        // Only an action proven not to have happened may be started again, as a new generation with a new reference.
        if (!['refused', 'failed', 'stopped'].includes(a.state)) return { say: answer(a, true) };
        a = (await c.query<Action>(
          `update actions set grant_id = $2, args = $3, digest = $4, generation = generation + 1, attempt = 0, approval = null, result = null,
             reason = null, first_sent_at = null, last_sent_at = null, recheck_at = null where id = $1 returning *`, [a.id, b.grant, JSON.stringify(args), digest])).rows[0]!;
      }
      await event(c, 'requested', a.id, b.grant, { request: m, args, digest, occurrence });
      if (auth.needsApproval) {
        a = (await c.query<Action>(`update actions set state = 'needs_approval' where id = $1 returning *`, [a.id])).rows[0]!;
        return { say: answer(a) };
      }
      return this.#commitSend(c, a, auth.chain);
    });
    return 'say' in out ? out.say : this.#deliver(out.send, out.since);
  }

  async #resolve(c: Tx, tool: string, args: Args): Promise<Args> {
    const r = Object.hasOwn(TOOLS, tool) ? TOOLS[tool]!.resolves : undefined;
    if (!r || typeof args?.[r.from] !== 'string') return args;
    const account = (await c.query<{ account: string }>('select account from payees where name = $1 for share', [args[r.from]])).rows[0]?.account;
    if (!account) throw new Refusal(`unknown_${r.from}`, 400);
    return { ...args, [r.to]: account };
  }

  /** The only place that turns an action into `sent`. Caller holds the authority locks and has checked them. */
  async #commitSend(c: Tx, a: Action, chain: Grant[]): Promise<{ say: Answer } | { send: Action; since: number }> {
    if (a.attempt === 0) {
      const over = chain.find((g) => (g.limits.calls !== undefined && g.calls_used + 1 > g.limits.calls) || (g.limits.amount !== undefined && g.amount_used + a.amount > g.limits.amount));
      if (over) {
        a = (await c.query<Action>(`update actions set state = 'refused', reason = 'over_budget' where id = $1 returning *`, [a.id])).rows[0]!;
        await event(c, 'refused', a.id, a.grant_id, { why: 'over_budget', at_grant: over.id });
        return { say: answer(a) };
      }
      await this.#budget(c, a, 1);
    }
    const since = performance.now(); // not earlier: waiting for locks is not lateness
    a = (await c.query<Action>(
      `update actions set state = 'sent', attempt = attempt + 1, epoch = epoch + 1, lease_until = clock_timestamp() + $2 * interval '1 ms',
         first_sent_at = coalesce(first_sent_at, clock_timestamp()), last_sent_at = clock_timestamp() where id = $1 returning *`, [a.id, LEASE_MS])).rows[0]!;
    await event(c, 'sent', a.id, a.grant_id, { ref: refOf(a), attempt: a.attempt, digest: a.digest });
    return { send: a, since };
  }

  #lockBudgets(c: Tx, a: Action) {
    return c.query(`select 1 from grants where id = any((select path from grants where id = $1)::text[]) and (limits ? 'calls' or limits ? 'amount') order by depth for no key update`, [a.grant_id]);
  }
  async #budget(c: Tx, a: Action, sign: 1 | -1): Promise<void> {
    await c.query(`update grants set calls_used = calls_used + $2, amount_used = amount_used + $3
       where id = any((select path from grants where id = $1)::text[]) and (limits ? 'calls' or limits ? 'amount')`, [a.grant_id, sign, sign * a.amount]);
  }

  async #deliver(a: Action, committedSince: number): Promise<Answer> {
    await failpoint('after-intent', a.args['note']);
    // A process that was frozen here must not send much later, when recovery may already have decided.
    // It does know that this attempt was not sent, and says so.
    if (performance.now() - committedSince > SEND_DEADLINE_MS) return answer(await this.#record(a, { proof: 'not_delivered', reason: 'not_sent_in_time' }));
    const out = await this.#c.tools.send(a.tool, refOf(a), a.args);
    await failpoint('after-effect', a.args['note']);
    const now = await this.#record(a, out);
    await failpoint('after-record', a.args['note']);
    return answer(now);
  }

  /** Writes down what an answer proves. Proof that it happened is accepted from any process; everything else only from the current one. */
  async #record(a: Action, out: Outcome): Promise<Action> {
    return tx(this.#c.pool, async (c) => {
      const reload = async () => (await c.query<Action>('select * from actions where id = $1 for update', [a.id])).rows[0]!;
      if (out.proof === 'happened') {
        await this.#lockBudgets(c, a); // always before the action row, as in `act`
        const now = await reload();
        if (now.state === 'done' && now.generation === a.generation) return now;
        if (now.generation !== a.generation || now.state === 'stopped' || now.state === 'failed') {
          // An assumption about the tool was wrong (its settling time, or a person's statement). Never hide it.
          await event(c, 'contradiction', a.id, a.grant_id, { ref: refOf(a), believed: now.state, generation: now.generation, result: out.result });
          await this.#budget(c, a, 1); // it did happen, so it counts
          if (now.generation !== a.generation) return now;
        }
        await event(c, 'done', a.id, a.grant_id, { ref: refOf(a), result: out.result });
        return (await c.query<Action>(`update actions set state = 'done', result = $2, reason = null, lease_until = null where id = $1 returning *`, [a.id, JSON.stringify(out.result)])).rows[0]!;
      }
      // "Nobody was listening" says nothing about an earlier attempt.
      if (out.proof === 'did_not' || (out.proof === 'not_delivered' && a.attempt === 1)) {
        return this.#notHappened(c, a, 'failed', out.proof === 'did_not' ? 'tool_refused' : out.reason, 'result' in out ? out.result : null);
      }
      const r = await c.query<Action>(`update actions set state = 'unknown', lease_until = clock_timestamp() + $3 * interval '1 ms' where id = $1 and epoch = $2 and state = 'sent' returning *`,
        [a.id, a.epoch, Math.min(200 * 2 ** Math.min(a.attempt, 6), 10_000)]);
      if (r.rowCount) await event(c, 'unknown', a.id, a.grant_id, { ref: refOf(a) });
      return r.rows[0] ?? reload();
    });
  }

  async #notHappened(c: Tx, a: Action, state: 'failed' | 'stopped', reason: string, result: unknown): Promise<Action> {
    await this.#lockBudgets(c, a);
    const r = await c.query<Action>(
      `update actions set state = $3, reason = $4, result = $5, lease_until = null,
         recheck_at = case when $4 = 'never_arrived' then clock_timestamp() + $7 * interval '1 ms' end
       where id = $1 and generation = $2 and epoch = $6 and state in ('sent','unknown','held') returning *`,
      [a.id, a.generation, state, reason, JSON.stringify(result), a.epoch, 3 * (TOOLS[a.tool]!.can.settleMs ?? 0)]);
    if (!r.rows[0]) return (await c.query<Action>('select * from actions where id = $1', [a.id])).rows[0]!;
    await this.#budget(c, a, -1);
    await event(c, state, a.id, a.grant_id, { ref: refOf(a), reason });
    return r.rows[0];
  }

  // ---- people ---------------------------------------------------------------------------------

  async approve(m: Signed<{ action: string; generation: number; digest: string; at: number; nonce: string }>): Promise<Answer> {
    const out = await tx(this.#c.pool, async (c): Promise<{ say: Answer } | { send: Action; since: number }> => {
      const b = await this.#open(c, 'approve', m);
      const a0 = await this.#ownedBy(c, b.action, m.key);
      const auth = await this.#authority(c, a0.grant_id, a0.tool, a0.args, this.#c.mode === 'lock');
      let a = (await c.query<Action>('select * from actions where id = $1 for update', [b.action])).rows[0]!;
      if (a.state !== 'needs_approval') return { say: answer(a, true) };
      if ((b.digest !== a.digest || b.generation !== a.generation) && !this.#c.unsafe.has('any-digest')) throw new Refusal('approval_is_for_something_else');
      if (!auth.ok || a.grant_id !== a0.grant_id) {
        const why = auth.ok ? 'request_changed' : auth.why;
        a = (await c.query<Action>(`update actions set state = 'refused', reason = $2 where id = $1 returning *`, [a.id, why])).rows[0]!;
        await event(c, 'refused', a.id, a.grant_id, { why });
        return { say: answer(a) };
      }
      await c.query('update actions set approval = $2 where id = $1', [a.id, JSON.stringify(m)]);
      await event(c, 'approved', a.id, a.grant_id, { approval: m });
      return this.#commitSend(c, a, auth.chain);
    });
    return 'say' in out ? out.say : this.#deliver(out.send, out.since);
  }

  async #ownedBy(c: Tx, action: string, key: string): Promise<Action> {
    const a = /^[0-9a-f-]{36}$/.test(String(action)) ? (await c.query<Action & { key: string }>('select a.*, p.key from actions a join people p on p.id = a.person where a.id = $1', [action])).rows[0] : undefined;
    if (!a || a.key !== key) throw new Refusal('not_your_action', 401);
    return a;
  }

  /** Returns when no new send can start below the grant, with the list of actions that may still take effect. */
  async revoke(m: Signed<{ grant: string; at: number; nonce: string }>): Promise<unknown> {
    return tx(this.#c.pool, async (c) => {
      const b = await this.#open(c, 'revoke', m);
      if (typeof b.grant !== 'string') throw new Refusal('bad_grant', 400);
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 6))', [b.grant]);
      const g = (await c.query<Grant>('select * from grants where id = $1', [b.grant])).rows[0];
      if (!g) {
        // Nobody can tell yet whether this key may revoke it. Registration decides, and refuses if it may.
        await c.query('insert into revoked_early values ($1,$2) on conflict do nothing', [b.grant, m.key]);
        await event(c, 'revoked_early', null, b.grant, { by: m });
        return { status: 'revoked', known: false, open: [] };
      }
      const may = (await c.query(
        `select 1 from people where id = $1 and key = $3 union all select 1 from grants where id = any($2) and id <> $4 and holder = $3`, [g.person, g.path, m.key, g.id])).rowCount;
      if (!may) throw new Refusal('not_allowed_to_revoke');
      await c.query('update grants set revoked_at = clock_timestamp() where id = $1 and revoked_at is null', [g.id]);
      // The update waited for every sender that held the row, so this statement sees all of their intents.
      const open = (await c.query(
        `select a.id, a.tool, a.args, a.state from actions a join grants g on g.id = a.grant_id where g.path @> array[$1] and a.state in ('sent','unknown','held') order by a.created_at`, [g.id])).rows;
      await event(c, 'revoked', null, g.id, { by: m, open: open.map((o) => o.id) });
      return { status: 'revoked', known: true, at: Date.now(), open };
    });
  }

  async settle(m: Signed<{ action: string; generation: number; digest: string; happened: boolean; at: number; nonce: string }>): Promise<Answer> {
    return tx(this.#c.pool, async (c) => {
      const b = await this.#open(c, 'settle', m);
      await this.#lockBudgets(c, await this.#ownedBy(c, b.action, m.key));
      let a = (await c.query<Action>('select * from actions where id = $1 for update', [b.action])).rows[0]!;
      if (b.generation !== a.generation || b.digest !== a.digest) throw new Refusal('statement_is_about_something_else', 409);
      if (a.state !== 'held' || typeof b.happened !== 'boolean') throw new Refusal('not_waiting_for_you', 409);
      await event(c, 'settled_by_person', a.id, a.grant_id, { by: m });
      if (!b.happened) a = await this.#notHappened(c, a, 'stopped', 'person_says_not_done', null);
      else a = (await c.query<Action>(`update actions set state = 'done', reason = 'person_says_done' where id = $1 and state = 'held' returning *`, [a.id])).rows[0] ?? a;
      return answer(a);
    });
  }

  async why(m: Signed<{ action: string; at: number; nonce: string }>): Promise<unknown> {
    return tx(this.#c.pool, async (c) => {
      const b = await this.#open(c, 'why', m);
      const a = await this.#ownedBy(c, b.action, m.key);
      const chain = (await c.query('select id, holder, limits, signed, revoked_at from grants where id = any((select path from grants where id = $1)::text[]) order by depth', [a.grant_id])).rows;
      const events = (await c.query('select id, kind, body, seq, hash from events where action = $1 order by id', [a.id])).rows;
      return { action: a.id, tool: a.tool, args: a.args, state: a.state, person: a.person, chain, approval: a.approval, events };
    });
  }

  // ---- recovery -------------------------------------------------------------------------------

  /** Takes over actions whose sender did not finish. Returns how many it handled. */
  async recoverOnce(limit = 16): Promise<number> {
    const claimed = (await this.#c.pool.query<Action & { first_age: number; last_age: number }>(
      `with pick as (select id, state from actions where state in ('sent','unknown') and lease_until < clock_timestamp() order by lease_until limit $1 for update skip locked),
         note as (insert into events (kind, action, grant_id, body) select 'unknown', a.id, a.grant_id, jsonb_build_object('at', $3::bigint, 'noticed_by', 'recovery') from actions a join pick on pick.id = a.id where pick.state = 'sent')
       update actions set state = 'unknown', epoch = epoch + 1, lease_until = clock_timestamp() + $2 * interval '1 ms' where id in (select id from pick)
       returning *, extract(epoch from clock_timestamp() - first_sent_at)::float8 * 1000 as first_age, extract(epoch from clock_timestamp() - last_sent_at)::float8 * 1000 as last_age`,
      [limit, LEASE_MS * 2, Date.now()])).rows;
    const at = performance.now();
    await Promise.all(claimed.map((a) => this.#recover(a, () => performance.now() - at).catch((e: Error) => console.error(`recovery of ${a.id}: ${e.message}`))));
    return claimed.length;
  }

  async #recover(a: Action & { first_age: number; last_age: number }, elapsed: () => number): Promise<void> {
    const later = (ms: number) => this.#c.pool.query(`update actions set lease_until = clock_timestamp() + $3 * interval '1 ms' where id = $1 and epoch = $2 and state = 'unknown'`, [a.id, a.epoch, ms]);
    const backoff = Math.min(200 * 2 ** Math.min(a.attempt, 6), 10_000);
    // The person may also have tightened the approval rule since the first attempt.
    const allows = (x: Authority) => x.ok && (!x.needsApproval || a.approval !== null);
    let authorized = allows(await this.#authority(this.#c.pool, a.grant_id, a.tool, a.args, false));
    let lookup: 'absent' | undefined, asked = elapsed();
    for (let round = 0; round < 5; round++) {
      // The request may have left late: the deadline check, then a wait for a free connection until the timeout.
      const step = decide(TOOLS[a.tool]!.can, { authorized, sinceFirstSentMs: a.first_age + elapsed(), sinceLastSentMs: a.last_age - SEND_DEADLINE_MS - TOOL_TIMEOUT_MS + asked, ...(lookup ? { lookup } : {}) }, this.#c.unsafe);
      if (step === 'lookup') {
        asked = elapsed();
        const r = await this.#c.tools.lookup(a.tool, refOf(a));
        if (r === 'absent') { lookup = 'absent'; continue; }
        if (r.proof === 'happened') { await this.#record(a, r); return; }
        await later(backoff); return;
      }
      if (step === 'void') {
        const r = await this.#c.tools.void(a.tool, refOf(a));
        if (r.proof === 'happened') await this.#record(a, r);
        else if (r.proof === 'did_not') await tx(this.#c.pool, (c) => this.#notHappened(c, a, 'stopped', 'voided_at_the_tool', null));
        else await later(backoff);
        return;
      }
      if (step === 'wait') { await later(200); return; }
      if (step === 'stop') { await tx(this.#c.pool, (c) => this.#notHappened(c, a, 'stopped', 'never_arrived', null)); return; }
      if (step === 'hold') {
        await tx(this.#c.pool, async (c) => {
          const r = await c.query(`update actions set state = 'held', reason = 'outcome_cannot_be_learned', lease_until = null where id = $1 and epoch = $2 and state = 'unknown'`, [a.id, a.epoch]);
          if (r.rowCount) await event(c, 'held', a.id, a.grant_id, { ref: refOf(a), authorized });
        });
        return;
      }
      // resend: a new use of authority, checked again under the same locks as a first send
        const sent = await tx(this.#c.pool, async (c) => {
        const auth = await this.#authority(c, a.grant_id, a.tool, a.args, this.#c.mode === 'lock');
        if (!allows(auth) && !this.#c.unsafe.has('resend-without-authority')) return 'not_allowed' as const;
        const now = (await c.query<Action>(`select * from actions where id = $1 and epoch = $2 and state = 'unknown' for update`, [a.id, a.epoch])).rows[0];
        return now ? this.#commitSend(c, now, auth.chain) : null;
      });
      if (sent === 'not_allowed') { authorized = false; continue; }
      if (sent && 'send' in sent) await this.#deliver(sent.send, sent.since);
      return;
    }
    await later(backoff);
  }

  /** Tests the settling assumption afterwards: a "never arrived" that did arrive is found and recorded as a contradiction. */
  async recheckOnce(limit = 16): Promise<number> {
    const rows = (await this.#c.pool.query<Action>(
      `update actions set recheck_at = clock_timestamp() + interval '10 seconds' where id in (select id from actions where recheck_at < clock_timestamp() order by recheck_at limit $1 for update skip locked) returning *`, [limit])).rows;
    for (const a of rows) {
      const r = await this.#c.tools.lookup(a.tool, refOf(a));
      if (r !== 'absent' && r.proof === 'happened') await this.#record(a, r);
      if (r === 'absent' || r.proof === 'happened') await this.#c.pool.query('update actions set recheck_at = null where id = $1 and generation = $2', [a.id, a.generation]);
    }
    return rows.length;
  }

  async forgetNonces(): Promise<void> { await this.#c.pool.query(`delete from nonces where at < now() - interval '2 minutes'`); }
}
