// E4: attacks, and the legitimate work that must still get through.
import { CASES, runCase, type Verdict } from '../src/lab/attacks.ts';
import { Lab } from '../src/lab/lab.ts';
import { save } from './common.ts';

const lab = await Lab.start('attacks', { gateways: 2 });
const rows: Verdict[] = [];
try { for (const c of CASES) rows.push(await runCase(lab, c)); } finally { await lab.stop(); }
console.table(rows);
const attacks = rows.filter((r) => r.kind === 'attack');
save('attacks', { about: 'true = the effect happened. shared: shared account. bearer: signed token that carries its own scope and expiry',
  summary: { attacks: attacks.length, succeeded: attacks.filter((r) => r.gateway).length, controls: rows.filter((r) => r.kind === 'control').length, controlsPassed: rows.filter((r) => r.kind === 'control' && r.gateway).length }, rows });
