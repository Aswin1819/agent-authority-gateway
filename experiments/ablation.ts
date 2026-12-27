// E8: take away one safeguard at a time. If nothing breaks, the safeguard or its test is worthless.
import { ABLATIONS, ablate } from '../src/lab/ablations.ts';
import { Lab } from '../src/lab/lab.ts';
import { save } from './common.ts';

const rows = [];
for (const a of ABLATIONS) {
  const lab = await Lab.start('ablation', { gateways: 2 });
  try {
    const present = await ablate(lab, a, false), removed = await ablate(lab, a, true);
    rows.push({ invariant: a.invariant, safeguard: a.safeguard, tries: a.times, damageWithSafeguard: present, damageWithout: removed });
    console.log(rows.at(-1));
  } finally { await lab.stop(); }
}
console.table(rows);
save('ablation', { rows });
