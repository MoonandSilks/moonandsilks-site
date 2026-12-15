// Pure tests for the Summer multi-session discount. No database needed.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MULTI_SESSION_DISCOUNT_PERCENT, priceSessions, totalCents } from '../src/lib/pricing';

const s = (sessionId: number, priceCents: number, kind = 'summer') => ({ sessionId, kind, priceCents });

describe('summer multi-session pricing', () => {
  test('discount is 30%', () => assert.equal(MULTI_SESSION_DISCOUNT_PERCENT, 30));

  test('one session is full price', () => {
    const [l] = priceSessions([s(1, 1500)]);
    assert.deepEqual(l, { sessionId: 1, listCents: 1500, unitCents: 1500, discounted: false });
  });

  test('the most expensive session is full price, every other is 30% off', () => {
    const lines = priceSessions([s(1, 1500), s(2, 2000), s(3, 2000)]);
    // $20 (id 2, the lowest id among the two most expensive) is full; the other $20 and the $15 are 30% off.
    assert.deepEqual(lines.map((l) => [l.sessionId, l.unitCents, l.discounted]), [[1, 1050, true], [2, 2000, false], [3, 1400, true]]);
    assert.equal(totalCents(lines), 1050 + 2000 + 1400);
  });

  test('result does not depend on the order the sessions were chosen in', () => {
    const a = priceSessions([s(1, 1500), s(2, 2000), s(3, 2000)]);
    const b = priceSessions([s(3, 2000), s(1, 1500), s(2, 2000)]);
    assert.equal(totalCents(a), totalCents(b));
    assert.deepEqual(new Map(a.map((l) => [l.sessionId, l.unitCents])), new Map(b.map((l) => [l.sessionId, l.unitCents])));
  });

  test('six sessions: one full price, five discounted', () => {
    const lines = priceSessions([1, 2, 3, 4, 5, 6].map((i) => s(i, 2000)));
    assert.equal(lines.filter((l) => !l.discounted).length, 1);
    assert.equal(totalCents(lines), 2000 + 5 * 1400);
  });

  test('discounts round to the nearest cent', () => {
    const lines = priceSessions([s(1, 1999), s(2, 1001)]);
    assert.equal(lines[1].unitCents, 701); // 1001 × 0.7 = 700.7
  });

  test('weekly classes and Term 1 blocks are never discounted and never take the "first session" slot', () => {
    const lines = priceSessions([s(1, 2000, 'class'), s(2, 2000, 'class'), s(3, 12000, 'term'), s(4, 9000, 'term'), s(5, 1500)]);
    assert.deepEqual(lines.map((l) => l.unitCents), [2000, 2000, 12000, 9000, 1500]);
    assert.ok(lines.every((l) => !l.discounted));
  });

  test('a summer session next to a term block is still the summer "first" session', () => {
    const lines = priceSessions([s(1, 12000, 'term'), s(2, 2000), s(3, 1500)]);
    assert.deepEqual(lines.map((l) => l.unitCents), [12000, 2000, 1050]);
  });

  // The discount is per person: checkout.ts calls priceSessions once per participant.
  test('two people each booking two Summer sessions each get their own full price plus one discounted', () => {
    const person = (a: number, b: number) => totalCents(priceSessions([s(a, 2000), s(b, 2000)]));
    assert.equal(person(1, 2), 2000 + 1400);
    assert.equal(person(3, 4), 2000 + 1400); // the second person is not full price just because the first already has one
  });

  test('one person booking one Summer session gets no discount', () => {
    const [l] = priceSessions([s(7, 2000)]);
    assert.equal(l.unitCents, 2000);
    assert.equal(l.discounted, false);
  });

  test('Term 1 blocks never get the discount, even several for one person', () => {
    const lines = priceSessions([s(1, 12000, 'term'), s(2, 12000, 'term'), s(3, 9000, 'term')]);
    assert.deepEqual(lines.map((l) => l.unitCents), [12000, 12000, 9000]);
  });

  test('Tamarins ($15) + Lemurs ($20) for one person pays $20 + $10.50', () => {
    const lines = priceSessions([s(1, 1500), s(2, 2000)]);
    assert.deepEqual(lines.map((l) => l.unitCents), [1050, 2000]);
    assert.equal(totalCents(lines), 3050);
  });

  test('nothing chosen costs nothing', () => assert.equal(totalCents(priceSessions([])), 0));
});
