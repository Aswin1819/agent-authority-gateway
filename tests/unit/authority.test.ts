import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsApproval, permitted, validLimits, type Cap, type Limits, type Rule } from '../../src/authority.ts';

const L = (...caps: Cap[]): Limits => ({ caps, exp: 1 });
let state = 7;
const rnd = (n: number) => (state = (state * 1103515245 + 12345) % 2147483648) % n;
const rule = (): Rule => rnd(3) === 0 ? { max: rnd(6) } : rnd(2) ? { in: [rnd(6), rnd(6)] } : { eq: rnd(6) };
const cap = (): Cap => ({ tool: 'abc'[rnd(3)]!, ...(rnd(3) ? { where: { x: rule(), ...(rnd(2) ? { y: rule() } : {}) } } : {}) });

test('I1: adding a hop never allows an action that was refused before', () => {
  let narrowed = 0;
  for (let i = 0; i < 20_000; i++) {
    const chain = Array.from({ length: 1 + rnd(4) }, () => L(...Array.from({ length: 1 + rnd(3) }, cap)));
    const person = [{ tool: 'a' }, { tool: 'b' }, { tool: 'c', where: { x: { max: 3 } } }];
    const [tool, args] = ['abc'[rnd(3)]!, { x: rnd(6), y: rnd(6) }];
    const before = permitted(person, chain.slice(0, -1), tool, args).ok, after = permitted(person, chain, tool, args).ok;
    assert.ok(before || !after);
    if (before && !after) narrowed++;
  }
  assert.ok(narrowed > 500, 'the test must also see real narrowing');
});

test('missing fields and unknown rules refuse', () => {
  const p = [{ tool: 'a' }];
  assert.ok(!permitted(p, [L({ tool: 'a', where: { to: { eq: 'x' } } })], 'a', {}).ok);
  assert.ok(!permitted(p, [L({ tool: 'a', where: { to: { min: 3 } as Rule } })], 'a', { to: 5 }).ok);
  assert.ok(!permitted(p, [L({ tool: 'a', where: { toString: { eq: 'x' } } })], 'a', {}).ok);
  assert.ok(!permitted(p, [L({ tool: 'a', where: { n: { max: 3 } } })], 'a', { n: '1' }).ok);
});

test('approval belongs to the person and needs every matching entitlement to ask for it', () => {
  const strict = [{ tool: 'a', approveAbove: 10 }];
  assert.ok(needsApproval(strict, 'a', {}, 11));
  assert.ok(!needsApproval(strict, 'a', {}, 10));
  assert.ok(!needsApproval([...strict, { tool: 'a' }], 'a', {}, 11));
});

test('limits with unknown or malformed parts are rejected', () => {
  assert.ok(validLimits({ caps: [{ tool: 'a' }], exp: 5, calls: 0 }));
  for (const bad of [null, {}, { caps: [], exp: 1.5 }, { caps: [{}], exp: 1 }, { caps: [], exp: 1, amount: -1 }, { caps: [], exp: 1, admin: true }, { caps: [{ tool: 'a', where: { x: 1 } }], exp: 1 }]) assert.ok(!validLimits(bad));
});

test('a rule that restricts nothing is not accepted as a rule', () => {
  for (const where of [[], { amount: [] }, { amount: {} }, { to: { in: 'abc' } }, { n: { max: '3' } }, { n: { min: 1 } }]) assert.ok(!validLimits({ caps: [{ tool: 'a', where }], exp: 1 }), JSON.stringify(where));
  assert.ok(validLimits({ caps: [{ tool: 'a', where: { to: { in: ['x'] }, n: { max: 3 } } }], exp: 1 }));
});
