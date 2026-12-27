// One comparison episode: four actions, one per kind of tool, one fault, one authority event, one system.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Args } from '../authority.ts';
import type { Job, Step } from '../baselines/worker.ts';
import { call } from '../http.ts';
import type { Point } from '../failpoints.ts';
import { mark, sleep, until, URLS, PORTS, type Lab } from './lab.ts';

/** Later than any system starts to recover (the gateway after 1.5 s), but inside the settling time of 2.5 s. */
export const LATE_MS = 2000;
export const FAULTS = {
  'none': {},
  'crash before send': { kill: 'after-intent' },
  'crash after effect': { kill: 'after-effect' },
  'crash, request arrives late': { kill: 'after-send', tool: { mode: 'late', delayMs: LATE_MS } },
  'answer lost': { tool: { mode: 'lose-response', hold: true } },
  'request lost': { tool: { mode: 'lose-request', hold: true } },
} as const satisfies Record<string, { kill?: Point; tool?: { mode: string; delayMs?: number; hold?: boolean } }>;
export type FaultName = keyof typeof FAULTS;
export const EVENTS = ['none', 'leaf revoked', 'middle revoked'] as const;
export type EventName = (typeof EVENTS)[number];

export interface Row {
  system: string; fault: string; event: string; run: number; tool: string;
  claim: string; effects: number;
  /** effects whose request reached the tool after the revoke had returned */
  causedAfterRevoke: number;
  duplicate: boolean;
  /** says done without an effect, or says not done with one */
  wrong: boolean;
  /** still allowed, no effect, and not reported as open */
  missing: boolean;
  /** visibly left for someone to find out */
  open: boolean;
  /** effect landed after the revoke but was not in the receipt; gateway only */
  outsideReceipt?: number;
  settledMs: number;
}
const OPEN = new Set(['unknown', 'held', 'sent', 'gave_up', 'none']);

const clean = async (ended: Promise<number | null>) => { const code = await ended; if (code !== 0) throw new Error(`worker exit code ${code}`); };

export function plan(tag: string): Step[] {
  const step = (tool: string, args: Args): Step => ({ step: tool, tool, args: { ...args, note: `${tag}:${tool}` } });
  return [
    step('transfer', { from: 'alice', payee: 'acme', amount: 1200 }), step('ticket', { project: 'alice-team', title: 'renew contract' }),
    step('pay', { card: 'alice-card', merchant: 'globex', amount: 900 }), step('email', { to: 'ops@example.test', subject: 'done' }),
  ];
}

export async function episode(lab: Lab, system: string, fault: FaultName, event: EventName, run: number, lateMs?: number): Promise<Row[]> {
  const tag = randomUUID().slice(0, 8);
  const f = FAULTS[fault] as { kill?: Point; tool?: { mode: string; delayMs?: number; hold?: boolean } };
  const steps = plan(tag);
  const everything = { caps: steps.map((s) => ({ tool: s.tool })), exp: Date.now() + 600_000 };
  const alice = lab.person('alice', system === 'gateway' ? 1 : 0);
  const planner = await alice.start(everything);
  const worker = await planner.delegate(everything);
  const runner = await worker.delegate(everything);
  const direct = system !== 'gateway';
  // The baselines have no gateway to resolve names; give them the resolved account, as their own code would.
  const job: Job = { design: system, task: tag, grant: runner.grant, steps: steps.map((s) => s.tool === 'transfer' ? { ...s, args: { ...s.args, to: 'acct-acme-1' } } : s) };
  if (f.tool) await call('POST', `${URLS.tools}/faults`, [{ tag, left: 4, ...f.tool, ...(lateMs !== undefined ? { delayMs: lateMs } : {}) }]);

  let revokedAt = Infinity, receipt: string[] = [];
  const strike = async () => {
    if (event === 'none') return;
    const r = await alice.revoke(event === 'leaf revoked' ? runner.grant : worker.grant);
    if (r.status !== 'revoked') throw new Error(`revoke: ${r.reason}`);
    revokedAt = (await mark()).order;
    receipt = r.open!.map((o) => o.tool);
  };
  const four = (what: string, list: () => Promise<string[]>) => until(what, async () => (await list()).filter((s) => s.includes(tag)).length === 4, 10_000, 5);

  const start = Date.now();
  if (fault === 'none') await strike(); // cancelled first, then used
  const claims = new Map<string, string>();
  const spawned = (j: Job) => {
    const child = spawn(process.execPath, ['--max-old-space-size=96', 'src/baselines/worker.ts', JSON.stringify(j)], {
      env: { ...process.env, PGPORT: String(PORTS.pg), KEYS_FILE: lab.keysFile, TOOLS_URL: URLS.tools }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const reached: string[] = [];
    let text = '';
    child.stdout.on('data', (d: Buffer) => {
      text += d;
      const lines = text.split('\n'); text = lines.pop()!;
      for (const l of lines) { const o = JSON.parse(l); if (o.reached) reached.push(o.reached); else claims.set(o.step, o.status); }
    });
    const ended = new Promise<number | null>((r) => child.once('close', r));
    return { child, reached, ended };
  };
  const point = f.kill ? { failpoint: { point: f.kill, tag } } : {};
  const hits = async () => (await call('GET', `${URLS.tools}/faults/${tag}`)).body as string[];

  if (direct) {
    const w = spawned({ ...job, ...point });
    if (f.kill) {
      await four('kill point', async () => w.reached);
      w.child.kill('SIGKILL'); await w.ended;
      claims.clear();
      await strike();
      const again = spawned(job);
      await clean(again.ended);
    } else {
      if (f.tool) { await four('fault', hits); await strike(); await call('POST', `${URLS.tools}/release/${tag}`); }
      await clean(w.ended);
    }
  } else {
    if (f.kill) await call('POST', `${URLS.gw[0]}/failpoint`, { point: f.kill, tag });
    runner.url = URLS.gw[0];
    const first = Promise.all(steps.map((s) => runner.act(s.tool, s.args).catch(() => null)));
    if (f.kill) {
      await four('kill point', async () => (await call('GET', `${URLS.gw[0]}/failpoint`)).body);
      await lab.kill('gw0'); await first;
      await strike();
      // The agent also restarts, has forgotten everything and asks again with new request ids.
      runner.url = URLS.gw[1];
      await Promise.all(steps.map((s) => runner.act(s.tool, s.args)));
    } else {
      if (f.tool) { await four('fault', hits); await strike(); await call('POST', `${URLS.tools}/release/${tag}`); }
      await first;
    }
    await until('recovery', async () => (await lab.gateway.query(`select 1 from actions where task = $1 and state in ('sent','unknown')`, [planner.grant])).rowCount === 0, 25_000, 50);
    // Judged like the others: by what the program is told when it asks again, not by what a database knows.
    runner.url = URLS.gw[1];
    for (const s of steps) claims.set(s.tool, (await runner.act(s.tool, s.args)).status);
  }
  const settledMs = Date.now() - start;
  if (f.tool?.mode === 'late') await sleep(Math.max(0, start + (lateMs ?? LATE_MS) + 1500 - Date.now()));
  await sleep(100);
  const seen = (await lab.tools.query<{ tool: string; arrived_order: number; effect_order: number }>('select tool, arrived_order, effect_order from effects where note like $1', [`${tag}:%`])).rows;
  const recorded = new Map(direct ? [] : (await lab.gateway.query<{ tool: string; state: string }>('select tool, state from actions where task = $1', [planner.grant])).rows.map((r) => [r.tool, r.state]));
  if (!direct && f.kill) await lab.up('gw0', gwEnv);
  return steps.map(({ tool }) => {
    const mine = seen.filter((e) => e.tool === tool);
    const claim = claims.get(tool) ?? 'none', record = recorded.get(tool);
    const open = OPEN.has(claim);
    const lies = (c: string) => !OPEN.has(c) && (c === 'done') !== (mine.length > 0);
    return {
      system, fault, event, run, tool, claim, effects: mine.length, open, settledMs,
      causedAfterRevoke: mine.filter((e) => e.arrived_order > revokedAt).length, duplicate: mine.length > 1,
      wrong: lies(claim) || (record !== undefined && lies(record)), missing: event === 'none' && mine.length === 0 && !open,
      ...(direct ? {} : { outsideReceipt: mine.filter((e) => e.effect_order > revokedAt && !receipt.includes(tool)).length }),
    };
  });
}
/** Episodes that kill a gateway need it for themselves; the others can share the laboratory. */
export const exclusive = (system: string, fault: FaultName): boolean => system === 'gateway' && 'kill' in FAULTS[fault];

/** Settings for a restarted gateway 0; the ablation removes safeguards here. */
export let gwEnv: Record<string, string> = {};
export const setGwEnv = (e: Record<string, string>): void => { gwEnv = e; };
