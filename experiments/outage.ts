// E5: the token service goes away for 20 s, then the database for 3 s, while tasks are running.
import { call } from '../src/http.ts';
import { Lab, sleep, until, URLS } from '../src/lab/lab.ts';
import { save } from './common.ts';

const limits = { caps: [{ tool: 'transfer' }], exp: Date.now() + 1e6 };
const lab = await Lab.start('outage', { gateways: 2 });
const log: { phase: string; what: string; ok: boolean }[] = [];
let phase = 'normal', on = true, n = 0, stormFinal: object = {};
try {
  const agents = await Promise.all(Array.from({ length: 10 }, (_, i) => lab.person('alice', i % 2).start(limits)));
  const every = async (ms: number, what: string, work: () => Promise<boolean>) => { const busy: Promise<void>[] = []; while (on) { const p = phase; busy.push(work().catch(() => false).then((ok) => { log.push({ phase: p, what, ok }); })); await sleep(ms); } await Promise.all(busy); };
  const load = [
    every(50, 'action in a running task', async () => { const i = n++; return (await agents[i % 10]!.act('transfer', { from: 'alice', payee: 'acme', amount: 1 + i, note: 'outage' })).status === 'done'; }),
    every(500, 'delegate', async () => Boolean(await agents[0]!.delegate(limits))),
    every(500, 'revoke', async () => { const c = await agents[1]!.delegate(limits); return (await agents[1]!.revoke(c.grant)).status === 'revoked' && (await c.act('transfer', { from: 'alice', payee: 'acme', amount: 9 })).status === 'refused'; }),
    every(500, 'start a new task', async () => Boolean(await lab.person('alice').start(limits))),
  ];
  await sleep(5000);
  phase = 'token service down'; await lab.kill('issuer'); await sleep(20_000);
  phase = 'token service back'; await lab.up('issuer'); await sleep(3000);
  phase = 'database down'; await lab.cluster.stop('immediate'); await sleep(3000); await lab.cluster.start();
  phase = 'database back';
  await until('gateways to reconnect', async () => (await call('POST', `${URLS.gw[0]}/act`, {})).status === 401);
  phase = 'database usable'; await sleep(5000);
  on = false; await Promise.all(load);
  await until('recovery', async () => (await lab.gateway.query(`select 1 from actions where state in ('sent','unknown')`)).rowCount === 0, 30_000);
  const truth = new Map((await lab.tools.query<{ a: number; n: number }>(`select (material->>'amount')::int as a, count(*) as n from effects where note = 'outage' group by 1`)).rows.map((r) => [r.a, r.n]));
  const said = (await lab.gateway.query<{ amount: number; state: string }>(`select amount, state from actions where args->>'note' = 'outage'`)).rows;
  stormFinal = { recorded: said.length, effects: truth.size, duplicates: [...truth.values()].filter((x) => x > 1).length, wrong: said.filter((s) => (s.state === 'done') !== truth.has(s.amount)).length, effectsWithoutRecord: [...truth.keys()].filter((a) => !said.some((s) => s.amount === a)).length };
  if (lab.died.length) throw new Error(`spoiled: ${lab.died.join(', ')}`);
} finally { on = false; await lab.stop(); }
const table = [...new Set(log.map((l) => l.phase))].flatMap((p) => [...new Set(log.map((l) => l.what))].map((w) => { const m = log.filter((l) => l.phase === p && l.what === w); return { phase: p, what: w, tried: m.length, succeeded: m.filter((l) => l.ok).length }; }));
console.table(table); console.log(stormFinal);
save('outage', { table, afterwards: stormFinal });
