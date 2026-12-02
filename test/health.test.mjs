import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alertRunnerVerdict } from '../api/_health.js';

test('the health check says when the phone-alert timer has stopped', () => {
  const now = Date.parse('2026-12-02T18:00:00Z'), min = (m) => now - m * 60000;
  assert.equal(alertRunnerVerdict(min(3), now), 'last check 3 min ago');
  assert.equal(alertRunnerVerdict(min(74), now), 'last check 74 min ago', 'two missed half-hour checks are tolerated');
  assert.throws(() => alertRunnerVerdict(min(76), now), /last check 76 min ago \(expected every 5 to 30 minutes\): the timer on GitHub has stopped/);
  assert.throws(() => alertRunnerVerdict(min(8 * 60), now), /last check 8\.0 hours ago/);
  assert.throws(() => alertRunnerVerdict(min(5 * 1440), now), /last check 5 days ago/);
  assert.throws(() => alertRunnerVerdict(undefined, now), /has never run/);
});
