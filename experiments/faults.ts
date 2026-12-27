// E1: every system meets every fault and authority event. `node experiments/faults.ts 2` runs repetition 2.
import { DESIGNS } from '../src/baselines/worker.ts';
import { episode, EVENTS, exclusive, FAULTS, type EventName, type FaultName, type Row } from '../src/lab/episode.ts';
import { Lab } from '../src/lab/lab.ts';
import { save, shuffled } from './common.ts';

type Case = [system: string, fault: FaultName, event: EventName];
const run = Number(process.argv[2] ?? 1), WORKERS = 3;
const rows: Row[] = [], spoiled: string[] = [], again: Case[] = [];
const cases = shuffled([...Object.keys(DESIGNS), 'gateway'].flatMap((s) => (Object.keys(FAULTS) as FaultName[]).flatMap((f) => EVENTS.map((e) => [s, f, e] as Case))), run);
const spoil = (c: Case, x: Error) => { spoiled.push(`${c.join(', ')}: ${x.message}`); console.log('spoiled', spoiled.at(-1)); };
const t0 = Date.now(), took = () => Math.round((Date.now() - t0) / 1000);
let lab = await Lab.start(`faults-${run}`, { gateways: 2 });
try {
  const shared = cases.filter(([s, f]) => !exclusive(s, f));
  // Side by side: episodes share no state, and results come from order, not from speed.
  await Promise.all(Array.from({ length: WORKERS }, async () => {
    for (let c = shared.pop(); c; c = shared.pop()) try { rows.push(...await episode(lab, ...c, run)); } catch (x) { spoil(c, x as Error); again.push(c); }
  }));
  console.log(`run ${run}: shared part done after ${took()} s`);
  // Kills of a gateway, and anything spoiled, run alone.
  for (const c of [...cases.filter(([s, f]) => exclusive(s, f)), ...again]) for (let attempt = 1; ; attempt++) {
    try { rows.push(...await episode(lab, ...c, run)); break; }
    catch (x) { spoil(c, x as Error); if (attempt === 3) throw x; await lab.stop(); lab = await Lab.start(`faults-${run}`, { gateways: 2 }); }
  }
} finally { await lab.stop(); }
save(`faults-${run}`, { about: 'one row per action; four actions per episode; spoiled episodes were repeated, not counted', run, seconds: took(), spoiled, rows });
for (const s of [...Object.keys(DESIGNS), 'gateway']) {
  const m = rows.filter((r) => r.system === s), n = (k: keyof Row) => m.filter((r) => r[k]).length;
  console.log(s.padEnd(16), { actions: m.length, duplicate: n('duplicate'), causedAfterRevoke: n('causedAfterRevoke'), wrong: n('wrong'), missing: n('missing'), open: n('open'), outsideReceipt: n('outsideReceipt') });
}
