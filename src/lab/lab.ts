// Starts and stops the whole laboratory: one PostgreSQL and up to five Node processes, all on 127.0.0.1.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, createWriteStream } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import type pg from 'pg';
import { Person } from '../agent.ts';
import type { Entitlement } from '../authority.ts';
import { newIdentity, type Identity } from '../crypto.ts';
import { pool } from '../db.ts';
import { call } from '../http.ts';
import { Cluster } from './cluster.ts';

const url = (p: number) => `http://127.0.0.1:${p}`;
export const PORTS = { pg: 4600, issuer: 4601, gw: [4610, 4611] as [number, number], tools: 4612 };
export const URLS = { issuer: '', gw: ['', ''] as [string, string], tools: '' };
/** Up to four laboratories can run at once, each in its own process and port range. Holding a port is the claim. */
let slot: Promise<number> | undefined;
const claimSlot = () => slot ??= (async () => {
  for (let s = 0; s < 4; s++) {
    const base = 4600 + s * 20, free = await new Promise<boolean>((ok) => { const g = createServer().on('error', () => ok(false)).listen(base + 19, '127.0.0.1', () => { g.unref(); ok(true); }); });
    if (!free) continue;
    Object.assign(PORTS, { pg: base, issuer: base + 1, gw: [base + 10, base + 11], tools: base + 12 });
    Object.assign(URLS, { issuer: url(PORTS.issuer), gw: PORTS.gw.map(url), tools: url(PORTS.tools) });
    process.env['PGPORT'] = String(base);
    return s;
  }
  throw new Error('ports 4600-4679 are in use');
})();
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export async function until<T>(what: string, probe: () => Promise<T | undefined | false | null>, ms = 15_000, every = 20): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(every);
  }
}

export interface Keys { issuer: Identity; sealer: Identity; toolKey: string; people: Record<string, Identity> }
const OWN = (who: string): Entitlement[] => [
  { tool: 'transfer', where: { from: { eq: who }, amount: { max: 1_000_000 } }, approveAbove: 50_000 },
  { tool: 'pay', where: { card: { eq: `${who}-card` }, amount: { max: 1_000_000 } }, approveAbove: 50_000 },
  { tool: 'ticket', where: { project: { in: [`${who}-team`, 'shared'] } } },
  { tool: 'email' },
];
export const PEOPLE: Record<string, Entitlement[]> = { alice: OWN('alice'), bob: OWN('bob') };

type Env = Record<string, string>;
/** The tools' own position in time, taken right after a revoke returned. */
export const mark = async (): Promise<{ order: number; at: number }> => (await call('POST', `${URLS.tools}/mark`)).body;
export class Lab {
  readonly dir: string; readonly cluster: Cluster; readonly keys: Keys;
  readonly #children = new Map<string, ChildProcess>();
  #pools: pg.Pool[] = [];
  /** Processes that ended although nobody killed them. Results from such a run do not count. */
  readonly died: string[] = [];
  gateway!: pg.Pool; tools!: pg.Pool; baseline!: pg.Pool;

  private constructor(name: string) {
    this.dir = resolve('.data', name);
    this.cluster = new Cluster('pg', this.dir, PORTS.pg);
    this.keys = { issuer: newIdentity(), sealer: newIdentity(), toolKey: newIdentity().secret, people: Object.fromEntries(Object.keys(PEOPLE).map((p) => [p, newIdentity()])) };
  }
  get witness(): string { return join(this.dir, 'witness.jsonl'); }
  get keysFile(): string { return join(this.dir, 'keys.json'); }

  static async start(name: string, opts: { gateways?: number; env?: Env } = {}): Promise<Lab> {
    const lab = new Lab(`${name}-${await claimSlot()}`);
    try {
      await lab.cluster.stop('immediate');
      rmSync(lab.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      mkdirSync(lab.dir, { recursive: true });
      writeFileSync(lab.keysFile, JSON.stringify(lab.keys));
      await lab.cluster.create();
      await lab.cluster.start();
      const admin = pool('postgres', 1);
      for (const d of ['gateway', 'tools', 'baseline']) await admin.query(`create database ${d}`);
      await admin.end();
      lab.gateway = pool('gateway', 4); lab.tools = pool('tools', 2); lab.baseline = pool('baseline', 1);
      lab.#pools = [lab.gateway, lab.tools, lab.baseline];
      await lab.gateway.query(readFileSync(new URL('../gateway/schema.sql', import.meta.url), 'utf8'));
      await lab.tools.query(`
        create table effects (n bigserial primary key, tool text not null, ref text not null, material jsonb not null, note text, arrived_at bigint not null, arrived_order bigint not null, effect_at bigint not null, effect_order bigint not null);
        create index on effects (tool, ref); create index on effects (note);
        create table refs (tool text, ref text, at bigint not null, reply jsonb, primary key (tool, ref));`);
      await lab.baseline.query('create table steps (task text, step text, state text not null, at timestamptz not null, primary key (task, step))');
      for (const [id, ent] of Object.entries(PEOPLE)) await lab.gateway.query('insert into people values ($1,$2,$3)', [id, lab.keys.people[id]!.key, JSON.stringify(ent)]);
      await lab.gateway.query(`insert into payees values ('acme','acct-acme-1'),('globex','acct-globex-1'),('mallory','acct-mallory-9')`);
      await Promise.all([lab.up('issuer'), lab.up('tools', opts.env)]);
      for (let i = 0; i < (opts.gateways ?? 1); i++) await lab.up(`gw${i}`, opts.env);
      return lab;
    } catch (e) { await lab.stop(); throw e; }
  }

  person(id: string, gw = 0): Person { return new Person(id, this.keys.people[id]!, URLS.issuer, URLS.gw[gw as 0 | 1]); }

  async up(name: string, env: Env = {}): Promise<void> {
    const [file, port] = name === 'issuer' ? ['src/issuer.ts', PORTS.issuer] : name === 'tools' ? ['src/tools.ts', PORTS.tools] : ['src/gateway/main.ts', PORTS.gw[Number(name.slice(2)) as 0 | 1]];
    const child = spawn(process.execPath, ['--max-old-space-size=128', file], {
      env: { ...process.env, PORT: String(port), PGPORT: String(PORTS.pg), KEYS_FILE: this.keysFile, WITNESS: this.witness, TOOLS_URL: URLS.tools, LAB: '1', ...env },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    const log = createWriteStream(join(this.dir, `${name}.log`), { flags: 'a' });
    child.stdout.pipe(log); child.stderr.pipe(log);
    this.#children.set(name, child);
    child.once('exit', (code) => { if (this.#children.get(name) === child) { this.died.push(`${name} exit code ${code}`); console.log(`UNEXPECTED: ${this.died.at(-1)}`); } });
    await until(`${name} to start (see ${name}.log)`, async () => {
      if (child.exitCode !== null) throw new Error('exited');
      return (await call('GET', `${url(port as number)}/health`, undefined, { timeoutMs: 500 })).status === 200;
    });
  }
  /** SIGKILL; on Windows TerminateProcess. The process gets no chance to clean up. */
  async kill(name: string): Promise<void> {
    const c = this.#children.get(name);
    this.#children.delete(name);
    if (!c || c.exitCode !== null) return;
    const gone = new Promise((r) => c.once('exit', r));
    c.kill('SIGKILL');
    await gone;
  }
  alive(name: string): boolean { return this.#children.get(name)?.exitCode === null; }

  async stop(): Promise<void> {
    for (const n of [...this.#children.keys()]) await this.kill(n);
    await Promise.all(this.#pools.map((p) => p.end().catch(() => undefined)));
    this.#pools = [];
    await this.cluster.destroy();
  }
}
