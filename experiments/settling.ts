// E7: the settling time is an assumption: 2,500 ms, counted from the latest moment a request can leave (1,300 ms after its
// intent was committed). What if requests are slower, and does the later second look notice?
import { episode } from '../src/lab/episode.ts';
import { Lab, sleep } from '../src/lab/lab.ts';
import { save } from './common.ts';

const rows: object[] = [];
const lab = await Lab.start('settling', { gateways: 2 });
try {
  for (const event of ['none', 'middle revoked'] as const) for (const lateMs of [1000, 3000, 3500, 4000, 5000]) for (let run = 1; run <= 3; run++)
    for (const r of await episode(lab, 'gateway', 'crash, request arrives late', event, run, lateMs))
      if (r.tool !== 'email') rows.push({ lateMs, event, run, tool: r.tool, claim: r.claim, effects: r.effects, duplicate: r.duplicate, wrong: r.wrong });
  await sleep(9000); // the second look comes three settling times after a "never arrived"
  const contradictions = (await lab.gateway.query(`select count(*) as n from events where kind = 'contradiction'`)).rows[0].n;
  console.table(rows);
  save('settling', { settleMs: 2500, latestSendMs: 1300, contradictionsNoticed: contradictions, rows });
} finally { await lab.stop(); }
