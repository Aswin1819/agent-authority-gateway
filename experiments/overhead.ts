// E3: what the gateway adds to each action. Open loop: a slow answer does not slow down the next request.
import { randomUUID } from 'node:crypto';
import { call } from '../src/http.ts';
import { Lab, sleep, URLS } from '../src/lab/lab.ts';
import { save, summary } from './common.ts';

const RATE = 50, SECONDS = 10, REPEATS = 3;
const limits = { caps: [{ tool: 'ticket' }], exp: Date.now() + 1e6 };
const lab = await Lab.start('overhead', { gateways: 1 });
const variants = ['direct', 'lock', 'lock, one busy task with a budget', 'check', 'ttl'];
const raw: { variant: string; repeat: number; ms: number[]; errors: number }[] = [];
try {
  for (let repeat = 0; repeat <= REPEATS; repeat++) for (const variant of repeat % 2 ? variants : [...variants].reverse()) {
    const mode = variant.split(',')[0]!;
    await lab.kill('gw0'); await lab.up('gw0', { MODE: mode === 'direct' ? 'lock' : mode });
    const busy = variant.includes('busy');
    const agents = await Promise.all(Array.from({ length: busy ? 1 : 20 }, async () => {
      const l = busy ? { ...limits, calls: 1e6 } : limits;
      return (await (await lab.person('alice').start(l)).delegate(l)).delegate(l);
    }));
    const ms: number[] = [];
    let errors = 0;
    const one = async (i: number, keep: boolean) => {
      const args = { project: 'shared', title: randomUUID() };
      const m = mode === 'direct' ? null : agents[i % agents.length]!.request('ticket', args);
      const t = performance.now();
      const r = await (m ? call('POST', `${URLS.gw[0]}/act`, m) : call('POST', `${URLS.tools}/call/ticket`, args, { headers: { 'x-tool-key': lab.keys.toolKey, 'x-ref': randomUUID() } })).catch(() => null);
      if (!keep) return;
      if (r?.status === 200 && (mode === 'direct' || r.body.status === 'done')) ms.push(performance.now() - t); else errors++;
    };
    for (let i = 0; i < 100; i++) await one(i, false);
    const flying: Promise<void>[] = [], t0 = performance.now();
    for (let i = 0; i < RATE * SECONDS; i++) { const wait = t0 + (i * 1000) / RATE - performance.now(); if (wait > 0) await sleep(wait); flying.push(one(i, true)); }
    await Promise.all(flying);
    console.log(repeat, variant, summary(ms), errors);
    if (repeat > 0) raw.push({ variant, repeat, ms: ms.map((x) => +x.toFixed(2)), errors }); // repetition 0 is warm-up
  }
} finally { await lab.stop(); }
const table = variants.map((v) => { const mine = raw.filter((r) => r.variant === v); return { variant: v, errors: mine.reduce((a, r) => a + r.errors, 0), ...summary(mine.flatMap((r) => r.ms)), p99PerRepeat: mine.map((r) => summary(r.ms).p99), p50PerRepeat: mine.map((r) => summary(r.ms).p50) }; });
console.table(table);
save('overhead', { rate: RATE, seconds: SECONDS, repeats: REPEATS, table, raw });
