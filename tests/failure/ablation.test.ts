// Proves that the checks can fail: with a safeguard removed, its invariant breaks.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { ABLATIONS, ablate } from '../../src/lab/ablations.ts';
import { Lab } from '../../src/lab/lab.ts';

let lab: Lab;
before(async () => { lab = await Lab.start('test-ablation', { gateways: 2 }); });
after(() => lab?.stop());
// The race without locks needs many tries to show; it is measured in experiments/ablation.ts instead.
for (const a of ABLATIONS.filter((x) => !x.env['MODE'])) test(`${a.invariant} breaks without: ${a.safeguard}`, async () => {
  assert.ok(await ablate(lab, a, true, 1) > 0);
});
