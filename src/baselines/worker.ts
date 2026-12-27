// The designs the gateway is compared with. Same tools, same timeouts, same kill points; they call tools directly.
// Run as a process: node src/baselines/worker.ts '<job json>'. Prints one JSON line per event.
import { readFileSync } from 'node:fs';
import type { Args } from '../authority.ts';
import { sha256 } from '../crypto.ts';
import { pool } from '../db.ts';
import { arm, failpoint, type Point } from '../failpoints.ts';
import { ToolClient, type Outcome } from '../gateway/toolclient.ts';
import { TOOLS } from '../manifest.ts';

export interface Design {
  about: string;
  /** Remembers started and finished steps in a database. */
  log: boolean;
  /** Same reference for every attempt at a step, also after a restart. */
  stableKey: boolean;
  /** none: shared account. token: signature and expiry only. leaf / chain: asks before every attempt whether that grant, or the whole chain, is still valid. */
  authority: 'none' | 'token' | 'leaf' | 'chain';
  /** Looks up an earlier attempt before repeating it, where the tool can. */
  lookup: boolean;
  /** Repeats an unknown action even at tools that can neither deduplicate nor look up. */
  repeatBlind: boolean;
  /** Knows that "not found" counts only after the tool's settling time, voids where it can, and says "unknown" when it does not know. */
  patient: boolean;
}
export const DESIGNS: Record<string, Design> = {
  'shared-retry': { about: 'shared account, plain retries', log: false, stableKey: false, authority: 'none', lookup: false, repeatBlind: true, patient: false },
  'shared-key': { about: 'shared account, idempotency key', log: false, stableKey: true, authority: 'none', lookup: false, repeatBlind: true, patient: false },
  'durable-token': { about: 'durable log, key, signed short-lived token', log: true, stableKey: true, authority: 'token', lookup: false, repeatBlind: true, patient: false },
  'durable-check': { about: 'the same, plus lookup and a live check of its own token', log: true, stableKey: true, authority: 'leaf', lookup: true, repeatBlind: true, patient: false },
  'durable-careful': { about: 'the same, plus a check of the whole chain and no blind repeats', log: true, stableKey: true, authority: 'chain', lookup: true, repeatBlind: false, patient: false },
  'durable-patient': { about: 'the same, plus settling times and voids: the recovery rules of the gateway, written into the workflow', log: true, stableKey: true, authority: 'chain', lookup: true, repeatBlind: false, patient: true },
};
export interface Step { step: string; tool: string; args: Args }
export interface Job { design: string; task: string; grant: string; steps: Step[]; failpoint?: { point: Point; tag: string } }

const ATTEMPTS = 5;

async function main(job: Job): Promise<void> {
  const d = DESIGNS[job.design]!;
  const say = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n');
  if (job.failpoint) arm(job.failpoint.point, job.failpoint.tag);
  const hit = (s: string) => say({ reached: s });
  const db = pool('baseline', 2), auth = pool('gateway', 2);
  const { toolKey } = JSON.parse(readFileSync(process.env['KEYS_FILE']!, 'utf8'));
  const tools = new ToolClient(process.env['TOOLS_URL']!, toolKey, 800);
  const save = (step: string, state: string) => d.log ? db.query('insert into steps values ($1,$2,$3,clock_timestamp()) on conflict (task, step) do update set state = excluded.state, at = excluded.at', [job.task, step, state]) : undefined;

  const allowed = async (): Promise<boolean> => {
    if (d.authority === 'none') return true;
    const rows = (await auth.query<{ revoked: boolean; exp: number }>(
      `select revoked_at is not null as revoked, limits->'exp' as exp from grants where id = $1 or ($2 and id = any((select path from grants where id = $1)::text[]))`, [job.grant, d.authority === 'chain'])).rows;
    return rows.length > 0 && rows.every((r) => r.exp > Date.now() && (d.authority === 'token' || !r.revoked));
  };

  async function run(s: Step): Promise<string> {
    const note = s.args['note'];
    await failpoint('before-intent', note, hit);
    const before = d.log ? (await db.query<{ state: string; age: number }>('select state, extract(epoch from clock_timestamp() - at)::float8 * 1000 as age from steps where task = $1 and step = $2', [job.task, s.step])).rows[0] : undefined;
    if (before?.state === 'done') return 'done';
    let maybeSent = before?.state === 'started', sentAt = performance.now() - (before?.age ?? 0);
    const can = TOOLS[s.tool]!.can;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const ref = d.stableKey ? sha256(`${job.task}/${s.step}`).slice(0, 32) : crypto.randomUUID();
      if (maybeSent && d.patient && can.void && !await allowed()) {
        const r = await tools.void(s.tool, ref);
        return r.proof === 'happened' ? 'done' : r.proof === 'did_not' ? 'stopped' : 'unknown';
      }
      if (maybeSent && d.lookup && can.lookup) {
        const settled = () => !d.patient || can.void || performance.now() - sentAt > (can.settleMs ?? 0) + 800;
        let r, certain;
        do { certain = settled(); r = await tools.lookup(s.tool, ref); if (r === 'absent' && !certain) await new Promise((ok) => setTimeout(ok, 200)); } while (r === 'absent' && !certain);
        if (r !== 'absent' && r.proof === 'happened') { await save(s.step, 'done'); return 'done'; }
        if (r === 'absent' && !(d.patient && can.void)) maybeSent = false; // for all but the patient design: the common, hasty conclusion
      }
      if (maybeSent && !d.repeatBlind && !can.key && !can.lookup) return 'unknown';
      if (!await allowed()) return maybeSent && !d.repeatBlind ? 'unknown' : 'not_authorised';
      await save(s.step, 'started'); sentAt = performance.now();
      await failpoint('after-intent', note, hit);
      const watch = job.failpoint?.point === 'after-send' ? setTimeout(() => hit(String(note)), 150) : undefined;
      const out: Outcome = await tools.send(s.tool, ref, s.args);
      clearTimeout(watch);
      await failpoint('after-effect', note, hit);
      if (out.proof === 'happened') { await save(s.step, 'done'); await failpoint('after-record', note, hit); return 'done'; }
      if (out.proof === 'did_not') return 'failed';
      maybeSent = true;
      await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
    }
    return 'gave_up';
  }

  await Promise.all(job.steps.map(async (s) => say({ step: s.step, status: await run(s).catch((e: Error) => `error: ${e.message}`) })));
  await Promise.all([db.end(), auth.end()]);
  process.exit(0);
}
if (process.argv[1]?.endsWith('worker.ts')) await main(JSON.parse(process.argv[2]!) as Job);
