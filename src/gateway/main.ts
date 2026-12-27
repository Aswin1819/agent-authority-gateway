import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { json, serve, type Handler } from '../http.ts';
import { pool } from '../db.ts';
import { arm, reachedList } from '../failpoints.ts';
import { sealOnce } from './audit.ts';
import { Gateway, Refusal, TOOL_TIMEOUT_MS, type Mode } from './core.ts';
import { ToolClient } from './toolclient.ts';

const env = process.env;
const keys = JSON.parse(readFileSync(env['KEYS_FILE']!, 'utf8'));
const db = pool('gateway', 8);
const mode = (env['MODE'] ?? 'lock') as Mode;
const unsafe = new Set((env['UNSAFE'] ?? '').split(',').filter(Boolean));
if (mode !== 'lock' || unsafe.size) console.log(`WARNING: safeguards removed for an experiment: mode=${mode} ${[...unsafe]}`);
const gw = new Gateway({ pool: db, tools: new ToolClient(env['TOOLS_URL']!, keys.toolKey, TOOL_TIMEOUT_MS), issuerKey: keys.issuer.key, mode, unsafe });

const route = (work: (body: any) => Promise<unknown>): Handler => async (body) => {
  try { return json(200, await work(body)); }
  catch (e) {
    if (e instanceof Refusal) return json(e.code, { status: 'refused', reason: e.message });
    console.error((e as Error).message);
    // Fail closed: with no database there is no intent and therefore no send. A lost commit answer is recovered later.
    return json(503, { status: 'unavailable' });
  }
};
const lab = env['LAB'] === '1';
await serve(Number(env['PORT']), {
  'GET health': async () => json(200, { ok: true }),
  'POST grants': route((b) => gw.register(b)),
  'POST act': route((b) => gw.act(b)),
  'POST approve': route((b) => gw.approve(b)),
  'POST revoke': route((b) => gw.revoke(b)),
  'POST settle': route((b) => gw.settle(b)),
  'POST why': route((b) => gw.why(b)),
  ...(lab ? { 'POST failpoint': async (b: any) => { arm(b.point, b.tag); return json(200, {}); }, 'GET failpoint': async () => json(200, reachedList()) } : {}),
});

const loop = (ms: number, work: () => Promise<unknown>) => {
  const turn = async () => { try { while (Number(await work()) >= 16) { /* backlog */ } } catch (e) { console.error((e as Error).message); } setTimeout(turn, ms); };
  void turn();
};
if (env['RECOVER'] !== '0') loop(150, () => gw.recoverOnce());
if (env['RECOVER'] !== '0') loop(500, () => gw.recheckOnce());
loop(200, () => sealOnce(db, keys.sealer, env['WITNESS'] ?? join('.data', 'witness.jsonl')));
loop(60_000, () => gw.forgetNonces());
console.log('ready');
