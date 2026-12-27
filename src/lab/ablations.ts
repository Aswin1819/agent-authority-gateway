// Each safeguard, and an experiment in which its absence shows. `damage` counts broken outcomes.
import { CASES, runCase } from './attacks.ts';
import { episode, setGwEnv, type FaultName, type EventName, type Row } from './episode.ts';
import { raceTrial } from './race.ts';
import type { Lab } from './lab.ts';

const meet = (fault: FaultName, event: EventName, bad: (r: Row) => unknown) => async (lab: Lab) => (await episode(lab, 'gateway', fault, event, 0)).filter(bad).length;
const attack = (name: string) => async (lab: Lab) => +(await runCase(lab, CASES.find((c) => c.name === name)!)).gateway;

export const ABLATIONS: { invariant: string; safeguard: string; env: Record<string, string>; times: number; damage: (lab: Lab, i: number) => Promise<number> }[] = [
  { invariant: 'I1', safeguard: 'every hop is checked, not only the last', env: { UNSAFE: 'leaf-only' }, times: 3, damage: attack('child grant asks for more than its parent') },
  { invariant: 'I2', safeguard: 'authority rows stay locked until the send is recorded', env: { MODE: 'check' }, times: 60, damage: async (lab, i) => (await raceTrial(lab, `ablate-${i}-${Date.now()}`)).landedUnlisted },
  { invariant: 'I2', safeguard: 'a resend needs current authority', env: { UNSAFE: 'resend-without-authority' }, times: 3, damage: meet('crash before send', 'middle revoked', (r) => r.causedAfterRevoke) },
  { invariant: 'I3', safeguard: 'the gateway recognises the same action from a restarted agent', env: { UNSAFE: 'no-fingerprint' }, times: 3, damage: meet('crash after effect', 'none', (r) => r.duplicate) },
  { invariant: 'I3', safeguard: '"not found" counts only after the settling time', env: { UNSAFE: 'no-settling' }, times: 3, damage: meet('crash, request arrives late', 'none', (r) => r.duplicate) },
  { invariant: 'I4', safeguard: 'the same, when authority is gone', env: { UNSAFE: 'no-settling' }, times: 3, damage: async (lab) => {
    const before = await contradictions(lab); await episode(lab, 'gateway', 'crash, request arrives late', 'middle revoked', 0); return +(await wrongNow(lab) > 0 || await contradictions(lab) > before); } },
  { invariant: 'I5', safeguard: 'budget rows are locked while they are checked', env: { UNSAFE: 'no-budget-lock' }, times: 3, damage: attack('24 requests at once against a budget of 5 calls') },
  { invariant: 'I6', safeguard: 'an approval names one digest', env: { UNSAFE: 'any-digest' }, times: 3, damage: attack('values changed after approval was asked') },
];
const contradictions = async (lab: Lab) => (await lab.gateway.query(`select count(*) as n from events where kind = 'contradiction'`)).rows[0].n as number;
async function wrongNow(lab: Lab): Promise<number> {
  const refs = (await lab.tools.query<{ ref: string }>('select ref from effects')).rows.map((r) => r.ref.split(':')[0]);
  return (await lab.gateway.query(`select 1 from actions where state in ('stopped','failed','refused') and id::text = any($1)`, [refs])).rowCount ?? 0;
}
export async function ablate(lab: Lab, a: (typeof ABLATIONS)[number], removed: boolean, times = a.times): Promise<number> {
  const env = removed ? a.env : {};
  setGwEnv(env);
  for (const g of ['gw0', 'gw1']) { await lab.kill(g); await lab.up(g, env); }
  let n = 0;
  for (let i = 0; i < times; i++) n += await a.damage(lab, i);
  setGwEnv({});
  return n;
}
