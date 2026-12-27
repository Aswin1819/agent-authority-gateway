// Revokes a grant while several loops use it through two gateways, and compares the receipt with what landed.
import { call } from '../http.ts';
import { mark, sleep, URLS, type Lab } from './lab.ts';

export interface Trial {
  revokeMs: number; receipt: number;
  /** effects that landed after the revoke returned: listed in the receipt, or not */
  landedListed: number; landedUnlisted: number;
  /** last unlisted request to reach the tool, in ms after the revoke returned */
  exposureMs: number;
}
export async function raceTrial(lab: Lab, id: string, lifeMs = 60_000, senders = 8): Promise<Trial> {
  const limits = { caps: [{ tool: 'email' }], exp: Date.now() + lifeMs };
  const root = await lab.person('alice').start(limits);
  const middle = await root.delegate(limits);
  const leaf = await middle.delegate(limits);
  let stop = false, n = 0;
  const loops = Array.from({ length: senders }, async (_, k) => {
    const url = URLS.gw[(k % 2) as 0 | 1];
    while (!stop) {
      const m = leaf.request('email', { to: 'x@example.test', subject: `${id}-${n++}`, note: id });
      const r = (await call('POST', `${url}/act`, m)).body;
      if (r.status === 'refused') return;
      if (r.status !== 'done') throw new Error(`unexpected ${JSON.stringify(r)}`);
    }
  });
  await sleep(60 + Math.random() * 120);
  const t0 = performance.now();
  const r = await lab.person('alice').revoke(middle.grant);
  const revokeMs = performance.now() - t0, returned = await mark();
  if (r.status !== 'revoked') throw new Error(`revoke: ${r.reason}`);
  await Promise.race([Promise.all(loops), sleep(lifeMs + 500)]);
  stop = true;
  await Promise.all(loops);
  const effects = (await lab.tools.query<{ ref: string; arrived_at: number }>('select ref, arrived_at from effects where note = $1 and effect_order > $2', [id, returned.order])).rows;
  const listed = new Set(r.open!.map((o) => o.id));
  // Also count sends that were recorded after the revoke but landed before it returned.
  const late = new Set((await lab.gateway.query<{ action: string }>(`select action from events where kind = 'sent' and action in (select id from actions where task = $1) and id > (select id from events where kind = 'revoked' and grant_id = $2)`, [root.grant, middle.grant])).rows.map((x) => x.action));
  const all = (await lab.tools.query<{ ref: string; arrived_at: number }>('select ref, arrived_at from effects where note = $1', [id])).rows;
  const un = all.filter((e) => { const a = e.ref.split(':')[0]!; return !listed.has(a) && (late.has(a) || effects.some((x) => x.ref === e.ref)); });
  return { revokeMs, receipt: listed.size, landedListed: effects.filter((e) => listed.has(e.ref.split(':')[0]!)).length, landedUnlisted: un.length, exposureMs: Math.max(0, ...un.map((e) => e.arrived_at - returned.at)) };
}
