import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, freemem, platform, release, totalmem } from 'node:os';

export const load = <T>(name: string): T | null => (existsSync(`results/${name}.json`) ? JSON.parse(readFileSync(`results/${name}.json`, 'utf8')) as T : null);
export function save(name: string, data: object): void {
  mkdirSync('results', { recursive: true });
  const machine = { cpu: cpus()[0]?.model.trim(), cores: cpus().length, memoryGB: +(totalmem() / 2 ** 30).toFixed(1), freeGB: +(freemem() / 2 ** 30).toFixed(1), os: `${platform()} ${release()}`, node: process.version };
  writeFileSync(`results/${name}.json`, JSON.stringify({ experiment: name, date: new Date().toISOString(), machine, ...data }, null, 1) + '\n');
  console.log(`wrote results/${name}.json`);
}
export const quantile = (xs: number[], q: number): number => { const s = [...xs].sort((a, b) => a - b); return +(s[Math.min(s.length - 1, Math.floor(q * s.length))] ?? NaN).toFixed(2); };
export const summary = (xs: number[]) => ({ n: xs.length, p50: quantile(xs, 0.5), p95: quantile(xs, 0.95), p99: quantile(xs, 0.99), max: quantile(xs, 1) });
export function shuffled<T>(xs: T[], seed: number): T[] {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { seed = (seed * 1103515245 + 12345) % 2147483648; const j = seed % (i + 1); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
}
