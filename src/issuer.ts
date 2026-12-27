// The token service: turns "this person starts this task with this agent" into a signed root grant.
// Logging people in is simulated: the caller proves who it is with the person's own key.
import { readFileSync } from 'node:fs';
import { seal, sha256, verified } from './crypto.ts';
import { json, serve } from './http.ts';
import { validLimits } from './authority.ts';

const keys = JSON.parse(readFileSync(process.env['KEYS_FILE']!, 'utf8'));
const MAX_TASK_MS = 15 * 60_000, SKEW_MS = 30_000;
// Turns repeats away early. After a restart it is empty, but a repeat still gets the same grant id, not a second budget.
const seen = new Map<string, number>();

await serve(Number(process.env['PORT']), {
  'GET health': async () => json(200, { ok: true }),
  'POST start': async (m) => {
    const b = m?.body;
    if (!b || !verified('start', m) || keys.people[b.person]?.key !== m.key) return json(401, { error: 'not_you' });
    if (!Number.isSafeInteger(b.at) || Math.abs(Date.now() - b.at) > SKEW_MS || typeof b.nonce !== 'string' || seen.has(`${m.key} ${b.nonce}`)) return json(401, { error: 'stale_or_replayed' });
    seen.set(`${m.key} ${b.nonce}`, b.at);
    for (const [k, at] of seen) if (Date.now() - at > 2 * SKEW_MS) seen.delete(k); else break;
    if (!validLimits(b.limits) || typeof b.holder !== 'string') return json(400, { error: 'bad_limits' });
    const limits = { ...b.limits, exp: Math.min(b.limits.exp, Date.now() + MAX_TASK_MS) };
    return json(200, seal('root', keys.issuer, { id: sha256(`${m.key} ${b.nonce}`).slice(0, 40), person: b.person, holder: b.holder, limits }));
  },
});
console.log('ready');
