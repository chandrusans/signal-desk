import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callRecord, addCalls, markCall, callReturn, scoreSummary, scoreLine } from '../scorecard.js';

const alert = (o = {}) => ({ type: 'entry', ticker: 'KMI', strategy: 'breakout', call: { strike: 35, expiration: '2026-12-31', dte: 28, mid: 1.25, bid: 1.2, ask: 1.3, stopPremium: 0.63, target1: 1.88, target2: 2.5 }, ...o });
const q = (mid, spread = 0.1) => ({ mid, bid: +(mid - spread / 2).toFixed(2), ask: +(mid + spread / 2).toFixed(2) });

test('a suggested call is written down at the ask, once', () => {
  const r = callRecord(alert(), '2026-12-03');
  assert.deepEqual({ id: r.id, paid: r.paid, mid: r.mid, open: r.open, left: r.left }, { id: 'KMI:2026-12-31:35:2026-12-03', paid: 1.3, mid: 1.25, open: true, left: 1 });
  assert.equal(callRecord(alert({ call: null }), '2026-12-03'), null);
  const recs = addCalls(addCalls([], [alert(), alert(), { type: 'news', ticker: 'KMI' }, alert({ ticker: 'DIS' })], '2026-12-03'), [alert()], '2026-12-03');
  assert.deepEqual(recs.map((x) => x.t), ['KMI', 'DIS'], 'the same call on the same day is one record');
  assert.equal(addCalls(recs, [alert()], '2026-12-04').length, 3, 'a new day is a new suggestion');
});

test('stop: sold at the bid the day the mid is at or under half', () => {
  let r = callRecord(alert(), '2026-12-03');
  r = markCall(r, q(0.4), '2026-12-03'); assert.equal(r.open, true, 'never closed on the day it was suggested');
  r = markCall(r, q(0.9), '2026-12-04'); assert.equal(r.open, true); assert.equal(+callReturn(r).toFixed(4), +(0.85 / 1.3 - 1).toFixed(4));
  r = markCall(r, q(0.6), '2026-12-07');
  assert.equal(r.open, false); assert.equal(r.why, 'stop: premium halved'); assert.equal(r.closedOn, '2026-12-07');
  assert.equal(r.ret, +(0.55 / 1.3 - 1).toFixed(4), 'bought at 1.30, sold at the 0.55 bid: −57.7%, worse than the −50% on the ticket');
  assert.equal(markCall(r, q(5), '2026-12-08'), r, 'closed stays closed');
});

test('half at +50%, the rest at +100%, or back at entry', () => {
  let r = markCall(callRecord(alert(), '2026-12-03'), q(1.9), '2026-12-04');
  assert.equal(r.halved, true); assert.equal(r.left, 0.5); assert.equal(r.open, true);
  const win = markCall(r, q(2.6), '2026-12-08');
  assert.equal(win.why, '+100% target'); assert.equal(win.ret, +((0.5 * 1.85 + 0.5 * 2.55) / 1.3 - 1).toFixed(4));
  const flat = markCall(r, q(1.25), '2026-12-08');
  assert.equal(flat.why, 'stopped at entry after +50%'); assert.equal(flat.ret, +((0.5 * 1.85 + 0.5 * 1.2) / 1.3 - 1).toFixed(4));
  assert.equal(markCall(callRecord(alert(), '2026-12-03'), q(2.7), '2026-12-04').why, '+100% target', 'a jump straight past +100% sells it all');
});

test('seven days to expiry, a day with no price, and expiry with no price', () => {
  const r0 = callRecord(alert(), '2026-12-03');
  assert.equal(markCall(r0, q(1.3), '2026-12-24').open, true, '7 days left: still held');
  assert.equal(markCall(r0, q(1.3), '2026-12-25').why, '7 days to expiry');
  const gap = markCall(r0, null, '2026-12-10'); assert.equal(gap.open, true); assert.equal(gap.missed, 1); assert.equal(gap.last, 1.25, 'the last known price stands');
  const dead = markCall(r0, null, '2026-12-31'); assert.equal(dead.open, false); assert.equal(dead.ret, -1);
});

test('the summary counts closed calls, keeps open ones apart, and says so in one line', () => {
  assert.equal(scoreLine([]), null); assert.equal(scoreSummary([]).suggested, 0);
  const a = markCall(callRecord(alert(), '2026-12-03'), q(0.6), '2026-12-07');                       // −57.7%
  const b = markCall(callRecord(alert({ ticker: 'DIS' }), '2026-12-04'), q(2.7), '2026-12-08');      // +103.8%
  const c = markCall(callRecord(alert({ ticker: 'JNJ' }), '2026-12-08'), q(1.4), '2026-12-09');      // open, +3.8%
  const s = scoreSummary([a, b, c]);
  assert.deepEqual({ suggested: s.suggested, open: s.open, closed: s.closed, wins: s.wins, avgPct: s.avgPct, bestPct: s.bestPct, worstPct: s.worstPct, per100: s.per100, openAvgPct: s.openAvgPct, since: s.since },
    { suggested: 3, open: 1, closed: 2, wins: 1, avgPct: 23.1, bestPct: 103.8, worstPct: -57.7, per100: 46, openAvgPct: 3.8, since: '2026-12-03' });
  assert.equal(scoreLine([a, b, c]), 'Suggested calls since 2026-12-03: 2 closed, 1 made money, average +23.1% of the premium; 1 open at +3.8%.');
  assert.equal(scoreLine([c]), 'Suggested calls since 2026-12-08: none closed yet; 1 open at +3.8%.');
});

test('the evening marking asks for each open call once, and leaves the record alone when the quote service is down', async () => {
  const { markCalls } = await import('../api/notify.js');
  const open = callRecord(alert(), '2026-12-03'), done = markCall(callRecord(alert({ ticker: 'DIS' }), '2026-12-01'), q(0.5), '2026-12-02');
  let url = null;
  const fetchFn = async (u) => { url = u; return { ok: true, json: async () => ({ quotes: { KMI261231C00035000: q(0.6) } }) }; };
  const out = await markCalls([open, done], '2026-12-04', { base: 'https://app.example', fetchFn });
  assert.equal(url, 'https://app.example/api/option-quote?occ=KMI261231C00035000', 'only the open call is asked about');
  assert.equal(out[0].why, 'stop: premium halved'); assert.equal(out[1], done);
  const down = await markCalls([open], '2026-12-04', { base: 'x', fetchFn: async () => { throw new Error('down'); } });
  assert.equal(down[0], open, 'no answer at all: nothing is written');
  const none = await markCalls([open], '2026-12-04', { base: 'x', fetchFn: async () => ({ ok: true, json: async () => ({ quotes: {} }) }) });
  assert.equal(none[0].missed, 1, 'the service answered but had no price for this contract');
});
