// Four simulated outside services in one process. The `effects` table is the truth the experiments compare with.
import { readFileSync } from 'node:fs';
import { json, serve, type Reply } from './http.ts';
import { pool, tx } from './db.ts';
import { KEY_WINDOW_MS, materialOf, TOOLS } from './manifest.ts';
import type { Args } from './authority.ts';

const { toolKey } = JSON.parse(readFileSync(process.env['KEYS_FILE']!, 'utf8'));
const db = pool('tools', 8);
const now = () => Date.now();
// Clocks of separate processes differ by some milliseconds, so order is decided by this counter, not by time.
let order = 0;

/** What an experiment may ask for. `hold` keeps the caller waiting until /release, so a revoke can be placed exactly. */
interface Fault { tag: string; mode: 'lose-request' | 'lose-response' | 'late'; delayMs?: number; hold?: boolean; left: number }
let faults: Fault[] = [];
let hits: string[] = [];
let release: { tag: string; go: () => void }[] = [];

async function perform(tool: string, ref: string, args: Args, arrived: { at: number; order: number }): Promise<Reply> {
  const can = TOOLS[tool]!.can;
  return tx(db, async (c) => {
    if (can.key) {
      // The reference is claimed first, so a copy that arrives at the same moment waits here.
      const r = await c.query(
        `insert into refs (tool, ref, at) values ($1,$2,$3) on conflict (tool, ref) do update set at = excluded.at, reply = null where refs.at < $3 - $4 and coalesce(refs.reply->>'status', '') <> 'void'`,
        [tool, ref, now(), can.keyWindowMs === undefined ? 1e15 : KEY_WINDOW_MS]);
      if (r.rowCount === 0) {
        const old = (await c.query<{ reply: any }>('select reply from refs where tool = $1 and ref = $2', [tool, ref])).rows[0]!.reply;
        return old.status === 'void' ? json(422, { error: 'voided' }) : json(old.code, old);
      }
    }
    const refused = String(args['note'] ?? '').includes('tool-says-no');
    const reply = refused ? { code: 422, error: 'refused_by_tool' }
      : { code: 200, effect: (await c.query<{ n: number }>('insert into effects (tool, ref, material, note, arrived_at, arrived_order, effect_at, effect_order) values ($1,$2,$3,$4,$5,$6,$7,$8) returning n',
          [tool, ref, JSON.stringify(materialOf(tool, args)), args['note'] ?? null, arrived.at, arrived.order, now(), ++order])).rows[0]!.n };
    if (can.key) await c.query('update refs set reply = $3 where tool = $1 and ref = $2', [tool, ref, JSON.stringify(reply)]);
    return json(reply.code, reply);
  });
}

const mine = (req: { headers: Record<string, unknown> }) => req.headers['x-tool-key'] === toolKey;
await serve(Number(process.env['PORT']), {
  'GET health': async () => json(200, { ok: true }),
  'POST call': async (args: Args, [tool], req) => {
    const arrived = { at: now(), order: ++order };
    if (!mine(req)) return json(401, { error: 'unknown_caller' });
    if (!tool || !Object.hasOwn(TOOLS, tool)) return json(404, { error: 'no_such_tool' });
    const ref = String(req.headers['x-ref'] ?? '');
    const f = faults.find((x) => x.left > 0 && String(args['note'] ?? '').startsWith(x.tag) && !hits.includes(`${tool}:${args['note']}`));
    if (!f) return perform(tool, ref, args, arrived);
    f.left--;
    if (f.mode === 'late') { hits.push(`${tool}:${args['note']}`); await new Promise((r) => setTimeout(r, f.delayMs ?? 1000)); return perform(tool, ref, args, arrived); }
    if (f.mode === 'lose-response') await perform(tool, ref, args, arrived);
    hits.push(`${tool}:${args['note']}`);
    if (f.hold) await new Promise<void>((go) => release.push({ tag: f.tag, go }));
    return null;
  },
  'GET lookup': async (_b, [tool, ref], req) => {
    if (!mine(req)) return json(401, { error: 'unknown_caller' });
    if (!tool || !TOOLS[tool]?.can.lookup) return json(405, { error: 'cannot_look_up' });
    const r = (await db.query<{ n: number }>('select n from effects where tool = $1 and ref = $2 limit 1', [tool, ref])).rows[0];
    return r ? json(200, { effect: r.n }) : json(404, { error: 'no_such_ref' });
  },
  'POST void': async (_b, [tool, ref], req) => {
    if (!mine(req)) return json(401, { error: 'unknown_caller' });
    if (!tool || !TOOLS[tool]?.can.void) return json(405, { error: 'cannot_void' });
    return tx(db, async (c) => {
      await c.query(`insert into refs (tool, ref, at, reply) values ($1,$2,$3,'{"status":"void"}') on conflict do nothing`, [tool, ref, now()]);
      const reply = (await c.query<{ reply: any }>('select reply from refs where tool = $1 and ref = $2', [tool, ref])).rows[0]!.reply;
      return reply.code === 200 ? json(409, reply) : json(200, { voided: true });
    });
  },
  /** Called when a revoke has returned: everything numbered later came later. */
  'POST mark': async () => json(200, { order: ++order, at: now() }),
  // Faults belong to a tag, so that independent episodes can run side by side.
  'POST faults': async (b: Fault[]) => { faults = [...faults.filter((f) => f.left > 0), ...b]; return json(200, {}); },
  'GET faults': async (_b, [tag]) => json(200, hits.filter((h) => h.includes(tag!))),
  'POST release': async (_b, [tag]) => { release.filter((r) => r.tag === tag).forEach((r) => r.go()); release = release.filter((r) => r.tag !== tag); return json(200, {}); },
});
console.log('ready');
