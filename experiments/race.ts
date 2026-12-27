// E2: how long can a revoked grant still be used, and does the receipt name everything that lands?
// Also: can a busy agent delay its own revocation?
import { Lab } from '../src/lab/lab.ts';
import { raceTrial, type Trial } from '../src/lab/race.ts';
import { save, summary } from './common.ts';

const LIFE_MS = 2000;
const out: Record<string, object> = {};
const variants: [name: string, mode: string, trials: number, senders: number, unsafe?: string][] = [
  ['lock', 'lock', 100, 8], ['lock, 32 senders', 'lock', 100, 32], ['lock without a queue, 32 senders', 'lock', 100, 32, 'no-queue'],
  ['check, then send', 'check', 100, 8], ['status cached for 1 s', 'cache', 60, 8], ['token lifetime only', 'ttl', 20, 8]];
for (const [name, mode, trials, senders, unsafe] of variants) {
  const lab = await Lab.start('race', { gateways: 2, env: { MODE: mode, UNSAFE: unsafe ?? '' } });
  try {
    for (let i = 0; i < 5; i++) await raceTrial(lab, `warm-${i}`, mode === 'ttl' ? LIFE_MS : 60_000, senders);
    const t: Trial[] = [];
    for (let i = 0; i < trials; i++) t.push(await raceTrial(lab, `${mode}-${i}`, mode === 'ttl' ? LIFE_MS : 60_000, senders));
    const sum = (f: (x: Trial) => number) => t.reduce((a, x) => a + f(x), 0);
    out[name] = {
      trials, senders, revokeMs: summary(t.map((x) => x.revokeMs)), exposureMs: summary(t.map((x) => x.exposureMs)),
      trialsWithUnlisted: t.filter((x) => x.landedUnlisted > 0).length, landedUnlisted: sum((x) => x.landedUnlisted), landedListed: sum((x) => x.landedListed), raw: t,
    };
    console.log(name, { ...out[name], raw: undefined });
    if (lab.died.length) throw new Error(`spoiled: ${lab.died.join(', ')}`);
  } finally { await lab.stop(); }
}
save('race', { about: `loops through two gateways; token life in ttl mode ${LIFE_MS} ms`, modes: out });
