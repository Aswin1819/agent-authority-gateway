import assert from 'node:assert/strict';
import { test } from 'node:test';
import { explore } from '../../src/explore.ts';

const CAN = {
  void: { key: true, lookup: true, void: true },
  lookup: { key: false, lookup: true, void: false, settleMs: 2000 },
  key: { key: true, keyWindowMs: 6000, lookup: false, void: false },
  nothing: { key: false, lookup: false, void: false },
};

for (const [name, can] of Object.entries(CAN)) test(`every ordering is safe for a tool with: ${name}`, () => {
  const r = explore(can);
  assert.deepEqual(r.violations, {});
  assert.ok(r.states > 100, `only ${r.states} states`);
});

test('the search finds the damage when a rule is removed', () => {
  assert.ok(explore(CAN.key, { unsafe: ['resend-without-authority'] }).violations['sent after revoke']);
  assert.ok(explore(CAN.void, { unsafe: ['resend-without-authority'] }).violations['sent after revoke']);
  assert.ok(explore(CAN.lookup, { unsafe: ['no-settling'] }).violations['duplicate']);
});

test('the settling time is a real assumption: slower requests break lookup-only tools, not voidable ones', () => {
  assert.ok(explore(CAN.lookup, { maxDelay: 3 }).violations['duplicate']);
  assert.deepEqual(explore(CAN.void, { maxDelay: 8 }).violations, {});
});
