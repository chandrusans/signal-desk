import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nyClock, eveningDue, splitInstant, queueDigest, digestLines, MAX_QUEUE } from '../daily.js';

test('the New York clock, in winter and in summer', () => {
  assert.deepEqual(nyClock(Date.parse('2026-12-02T21:10:00Z')), { date: '2026-12-02', hm: 1610, dow: 3 });
  assert.deepEqual(nyClock(Date.parse('2026-07-01T20:10:00Z')), { date: '2026-07-01', hm: 1610, dow: 3 });
  assert.deepEqual(nyClock(Date.parse('2026-12-06T03:30:00Z')), { date: '2026-12-05', hm: 2230, dow: 6 }, 'late evening is still the same New York day');
  assert.equal(nyClock(Date.parse('2026-12-02T05:05:00Z')).hm, 5, 'just after midnight reads 0005, not 2405');
});

test('the evening message is due once a day, from ten past four New York time', () => {
  const at = (s) => Date.parse(s);
  assert.equal(eveningDue({}, at('2026-12-02T21:09:00Z')), false, '4:09 pm');
  assert.equal(eveningDue({}, at('2026-12-02T21:10:00Z')), true, '4:10 pm');
  assert.equal(eveningDue({ eveningSentFor: '2026-12-02' }, at('2026-12-02T23:00:00Z')), false, 'already sent today');
  assert.equal(eveningDue({ eveningSentFor: '2026-12-01' }, at('2026-12-02T23:00:00Z')), true, 'a missed evening is made up');
  assert.equal(eveningDue({ eveningSentFor: '2026-12-02' }, at('2026-12-03T14:00:00Z')), false, 'not in the morning');
});

const A = (type, ticker, title = `${ticker} ${type}`) => ({ type, ticker, title, ts: 1 });

test('orders go now; news waits; a big move or earnings goes now only for a stock you hold', () => {
  const fired = [A('entry', 'KMI'), A('position', 'JNJ'), A('news', 'KMI'), A('rating', 'JNJ'), A('big_move', 'JNJ'), A('big_move', 'DIS'), A('earnings', 'jnj'), A('earnings', 'DIS'), A('insider', 'DIS')];
  const { now, later } = splitInstant(fired, ['jnj']);
  assert.deepEqual(now.map((a) => `${a.type}:${a.ticker}`), ['entry:KMI', 'position:JNJ', 'big_move:JNJ', 'earnings:jnj']);
  assert.deepEqual(later.map((a) => `${a.type}:${a.ticker}`), ['news:KMI', 'rating:JNJ', 'big_move:DIS', 'earnings:DIS', 'insider:DIS']);
  assert.equal(splitInstant(fired, ['JNJ'], false).now.length, fired.length, 'digest off: everything at once, as before');
  assert.deepEqual(splitInstant(null), { now: [], later: [] });
});

test('the queue keeps one line per item and has a cap', () => {
  const q = queueDigest([], [{ type: 'news', ticker: 'KMI', title: 'x'.repeat(400), body: 'long body', link: '/a', ts: 5 }]);
  assert.deepEqual(Object.keys(q[0]), ['type', 'ticker', 'title', 'ts']); assert.equal(q[0].title.length, 140);
  const big = queueDigest(Array.from({ length: MAX_QUEUE }, (_, i) => A('news', 'KMI', `old ${i}`)), [A('news', 'KMI', 'newest')]);
  assert.equal(big.length, MAX_QUEUE); assert.equal(big.at(-1).title, 'newest'); assert.equal(big[0].title, 'old 1');
});

test('the digest groups by stock, busiest first, and says how many it left out', () => {
  const q = [A('news', 'KMI', 'KMI: pipeline approved'), A('rating', 'DIS', 'DIS — upgrade at Citi'), A('news', 'DIS', 'DIS: parks record'), A('insider', 'DIS', 'DIS director buys')];
  const d = digestLines(q, { news: '📰', rating: '★', insider: '👤' });
  assert.equal(d.count, 4);
  assert.deepEqual(d.lines, ['DIS (3)', '  👤 director buys', '  📰 parks record', '  ★ upgrade at Citi', 'KMI (1)', '  📰 pipeline approved']);
  const many = digestLines(Array.from({ length: 40 }, (_, i) => A('news', `T${String(i % 20).padStart(2, '0')}`, `headline ${i}`)), {}, { maxLines: 10, perTicker: 1 });
  assert.equal(many.lines.length, 11); assert.equal(many.lines.at(-1), '+35 more on the Alerts tab');
  assert.deepEqual(digestLines([]), { count: 0, lines: [] });
});
