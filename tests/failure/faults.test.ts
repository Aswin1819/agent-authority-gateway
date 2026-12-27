import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { episode, FAULTS, type FaultName } from '../../src/lab/episode.ts';
import { Lab } from '../../src/lab/lab.ts';

let lab: Lab;
before(async () => { lab = await Lab.start('test-faults', { gateways: 2 }); });
after(() => lab?.stop());

test('the failure is real: a durable workflow with keys acts after its authority was revoked', async () => {
  const rows = await episode(lab, 'durable-token', 'crash before send', 'middle revoked', 0);
  assert.ok(rows.every((r) => r.causedAfterRevoke > 0));
});

for (const fault of Object.keys(FAULTS) as FaultName[]) for (const event of ['none', 'middle revoked'] as const) test(`gateway: ${fault}, ${event}`, async () => {
  for (const r of await episode(lab, 'gateway', fault, event, 0)) {
    assert.ok(!r.duplicate && !r.wrong && !r.missing, JSON.stringify(r));
    assert.equal(r.causedAfterRevoke, 0, JSON.stringify(r));
    assert.equal(r.outsideReceipt, 0, JSON.stringify(r));
  }
});
