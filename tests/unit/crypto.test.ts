import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonical, newIdentity, seal, verified } from '../../src/crypto.ts';

test('canonical form ignores key order and refuses what JSON would silently change', () => {
  assert.equal(canonical({ b: 1, a: [true, null, 'x'] }), canonical({ a: [true, null, 'x'], b: 1 }));
  assert.throws(() => canonical({ a: undefined }));
  assert.throws(() => canonical(NaN));
});

test('a signature is bound to its purpose, body and key', () => {
  const me = newIdentity(), other = newIdentity();
  const m = seal('act', me, { amount: 5 });
  assert.ok(verified('act', m));
  assert.ok(!verified('approve', m));
  assert.ok(!verified('act', { ...m, body: { amount: 6 } }));
  assert.ok(!verified('act', { ...m, key: other.key }));
  assert.ok(!verified('act', { ...m, key: 'rubbish' }));
});
