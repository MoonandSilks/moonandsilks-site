// Pure tests: finished-session check and Summer capacities. No database needed.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isSessionFinished } from '../src/lib/dates';
import { SUMMER_SESSIONS } from '../src/lib/sessions-extra';

describe('isSessionFinished', () => {
  const start = new Date('2026-12-12T11:00:00+08:00');
  test('not finished before it starts', () => assert.equal(isSessionFinished(start, 60, new Date('2026-12-12T10:00:00+08:00')), false));
  test('not finished while running', () => assert.equal(isSessionFinished(start, 60, new Date('2026-12-12T11:30:00+08:00')), false));
  test('finished exactly at the end time', () => assert.equal(isSessionFinished(start, 60, new Date('2026-12-12T12:00:00+08:00')), true));
  test('finished long after', () => assert.equal(isSessionFinished(start, 60, new Date('2026-12-15T12:00:00+08:00')), true));
});

describe('Summer capacities', () => {
  test('Mighty Monkeys sessions hold 10, every other Summer session holds 12', () => {
    assert.ok(SUMMER_SESSIONS.length > 0);
    for (const x of SUMMER_SESSIONS) assert.equal(x.capacity, x.programme === 'monkeys' ? 10 : 12, x.slug);
    assert.equal(SUMMER_SESSIONS.filter((x) => x.programme === 'monkeys').length, 6);
  });
});
