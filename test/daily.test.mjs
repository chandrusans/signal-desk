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

import { gateLine, summaryLines } from '../daily.js';
import { regime } from '../analyze.js';
import { applySpyTrend } from '../strategies.js';

test('the gate, in one sentence', () => {
  assert.equal(gateLine(applySpyTrend(regime(18.5), false)), 'Market gate: closed, because the S&P 500 is under its 50-day average. No new buys.');
  assert.equal(gateLine(applySpyTrend(regime(28), false)), 'Market gate: closed, because the S&P 500 is under its 50-day average and the VIX is above 25. No new buys.');
  assert.equal(gateLine(regime(17)), 'Market gate: open, full size.');
  assert.equal(gateLine(regime(22)), 'Market gate: open for pullbacks only, at 50% size.');
  assert.equal(gateLine(null), 'Market gate: could not be read tonight.');
});

test('the evening summary: gate, buys, next in line, positions, the call record', () => {
  const quiet = summaryLines({ rg: applySpyTrend(regime(18.5), false), spy: { p: 740.04, c: 0.13 }, vix: 18.48, buys: [], indexBuys: [],
    near: { items: [{ t: 'GEN' }, { t: 'WAT' }, { t: 'AAPL' }], counts: { held: 19 } }, positions: [], score: null });
  assert.deepEqual(quiet, [
    'Market gate: closed, because the S&P 500 is under its 50-day average. No new buys. SPY $740.04 (+0.1%), VIX 18.5.',
    'Buy alerts today: none.',
    'Closest to a buy (19 held back only by the market): GEN, WAT, AAPL.',
    'Your positions: none tracked.',
  ]);
  const busy = summaryLines({ rg: regime(17), spy: { p: 760, c: -0.4 }, vix: 17, buys: [{ t: 'KMI', strategy: 'breakout' }], indexBuys: ['KMI', 'DIS', 'JNJ'], near: null,
    positions: [{ name: 'KMI', action: 'HOLD', gainPct: 2.14 }, { name: 'JNJ', action: 'SELL', gainPct: -5.2 }, { name: 'AAPL $355 CALL', action: 'TRIM', gainPct: 52 }], score: 'Suggested calls since 2026-12-03: none closed yet; 1 open at +3.8%.' });
  assert.deepEqual(busy, [
    'Market gate: open, full size. SPY $760.00 (−0.4%), VIX 17.0.',
    'Buy alerts today: KMI (breakout).',
    'Also meeting a buy rule in the index, not on your watchlist (earnings dates not checked): DIS, JNJ.',
    'Closest to a buy: could not be scanned tonight.',
    'Your positions (3): KMI hold +2.1% · JNJ SELL −5.2% · AAPL $355 CALL take profit +52.0%.',
    'Suggested calls since 2026-12-03: none closed yet; 1 open at +3.8%.',
  ]);
  assert.equal(summaryLines({ rg: regime(17), near: { items: [], counts: {} } })[2], 'Closest to a buy: nothing is near.');
});

test('gathering the summary: a source that fails leaves a gap the message admits, not a crash', async () => {
  const { eveningFacts } = await import('../api/notify.js');
  const clock = { date: '2026-12-02', hm: 1615, dow: 3 };
  const down = await eveningFacts({ portfolio: [{ id: 'p1', ticker: 'KMI', qty: 1, buyPrice: 10 }], dayBuys: { date: '2026-12-02', list: [{ t: 'KMI', strategy: 'breakout' }] }, calls: [] }, clock, { base: 'https://app.example', fetchFn: async () => { throw new Error('down'); } });
  assert.deepEqual(summaryLines(down), ['Market gate: could not be read tonight.', 'Buy alerts today: KMI (breakout).', 'Closest to a buy: could not be scanned tonight.', 'Your positions: 1 tracked, but they could not be priced tonight.'], 'a held position is never reported as "none tracked"');
  assert.match(summaryLines({ positions: [{ name: 'KMI', action: 'HOLD', gainPct: 1 }], held: 3 }).at(-1), /Your positions \(1\): KMI hold \+1\.0%\. 2 more could not be priced tonight\./);
  const stale = await eveningFacts({ dayBuys: { date: '2026-12-01', list: [{ t: 'OLD' }] } }, clock, { base: 'x', fetchFn: async () => { throw new Error('down'); } });
  assert.deepEqual(stale.buys, [], "yesterday's buys are not today's");

  // the index scan answers; the universe scan is too thin to trust
  const fetchFn = async (u) => ({ ok: true, json: async () => (u.includes('SPY') ? { rows: [{ t: 'SPY', p: 760, c: 0.5, a50: true }, { t: '^VIX', p: 17 }] } : u.includes('/api/universe') ? { constituents: Array.from({ length: 500 }, (_, i) => ({ symbol: `T${i}` })) } : { rows: [] }) });
  const thin = await eveningFacts({ portfolio: [] }, clock, { base: 'https://app.example', fetchFn });
  assert.deepEqual(summaryLines(thin), ['Market gate: open, full size. SPY $760.00 (+0.5%), VIX 17.0.', 'Buy alerts today: none.', 'Closest to a buy: could not be scanned tonight.', 'Your positions: none tracked.']);
});

import { morningDue, isTradingDay, morningText } from '../daily.js';

test('the morning brief is due once, 9:00 to noon New York time, on trading days only', () => {
  const at = (s) => Date.parse(s);
  assert.equal(morningDue({}, at('2026-12-03T13:59:00Z')), false, '8:59 am');
  assert.equal(morningDue({}, at('2026-12-03T14:00:00Z')), true, '9:00 am');
  assert.equal(morningDue({ morningSentFor: '2026-12-03' }, at('2026-12-03T14:30:00Z')), false, 'already sent');
  assert.equal(morningDue({}, at('2026-12-03T17:00:00Z')), false, 'noon: too late to be a morning brief');
  assert.equal(morningDue({}, at('2026-12-05T14:30:00Z')), false, 'Saturday');
  assert.equal(morningDue({}, at('2026-12-25T14:30:00Z')), false, 'Christmas, a Friday');
  assert.equal(morningDue({}, at('2026-07-01T13:00:00Z')), true, '9:00 am in summer time');
  assert.equal(isTradingDay({ date: '2026-11-26', dow: 4 }), false, 'Thanksgiving'); assert.equal(isTradingDay({ date: '2026-11-27', dow: 5 }), true);
});

test('the morning brief on a closed-gate day: every section answers, including with "nothing"', () => {
  const t = morningText({ rg: applySpyTrend(regime(18.5), false), spy: { close: 740.04, ma50: 755.94 }, vix: 18.5, buys: [], indexBuys: [], sells: [], held: 2, earnings: [], macroNote: 'Average Hourly Earnings m/m in 28h. Half size on new entries.', overnight: [], near: { items: [{ t: 'GEN' }, { t: 'WAT' }], counts: { held: 16 } } });
  assert.equal(t, [
    'DO TODAY',
    'Buy: nothing. The market gate is closed, because the S&P 500 is under its 50-day average.',
    'Your 2 positions: nothing to sell or adjust.',
    '',
    'RISKS TODAY',
    'Earnings: none of your stocks reports within five days.',
    'Economic calendar: Average Hourly Earnings m/m in 28h. Half size on new entries.',
    '',
    'OVERNIGHT',
    'Nothing notable on your stocks since the close.',
    '',
    'WATCH',
    'SPY closed at $740.04, 2.1% under its 50-day average ($755.94). A close back above it is what reopens the gate.',
    'Closest to a buy (16 held back only by the market): GEN, WAT.',
  ].join('\n'));
});

test('the morning brief on a busy day: tickets for the best three, sells with theirs, earnings and overnight moves', () => {
  const buys = ['KMI', 'DIS', 'JNJ', 'XOM'].map((t, i) => ({ t, strategy: 'breakout', score: 90 - i * 5, ticket: `#RobinhoodAlert · you place it\nBUY 10 shares ${t} · limit $10.00` }));
  const t = morningText({ rg: regime(17), spy: { close: 760, ma50: 750 }, vix: 17, buys, indexBuys: ['KMI', 'AAA', 'BBB'],
    sells: [{ name: 'PFE', head: 'SELL', reason: 'Closed below the stop.', ticket: '#RobinhoodAlert · you place it\nSELL all 20 shares PFE · market order (last $24.10)' }], held: 3, unpriced: 0,
    earnings: [{ t: 'CRM', date: '2026-12-03', daysAway: 0, held: true }, { t: 'AVGO', date: '2026-12-07', daysAway: 4, estimated: true }], macroNote: null,
    overnight: [{ t: 'PFE', movePct: -3.2, headline: 'Trial halted', held: true }, { t: 'DIS', movePct: null, headline: 'Parks record' }], near: null });
  assert.match(t, /^DO TODAY\nBuy: 4 of your watched stocks met a buy rule at the last close, best score first\. A rule being met is not a promise; over ten years these rules roughly broke even\.\n\nKMI · breakout · score 90\n#RobinhoodAlert · you place it\nBUY 10 shares KMI · limit \$10\.00\n\nDIS · breakout · score 85\n/);
  assert.match(t, /\n\nAlso met a rule: XOM\. Their tickets are on the Swing tab\.\n\nElsewhere in the index, meeting a rule \(not on your watchlist, earnings dates not checked\): AAA, BBB\.\nSell or adjust: 1 of your 3 positions\.\n\nSELL: PFE\nClosed below the stop\.\n#RobinhoodAlert · you place it\nSELL all 20 shares PFE/);
  assert.match(t, /RISKS TODAY\nEarnings: CRM today, you hold it · AVGO Mon \(in 4 days\) \(date estimated\)\. No new entry inside five days of a report\.\nEconomic calendar: nothing major close\./);
  assert.match(t, /OVERNIGHT\nPFE \(held\) −3\.2% before the open: Trial halted\nDIS: Parks record\n\nWATCH\nSPY closed at \$760\.00, 1\.3% above its 50-day average \(\$750\.00\)\. VIX 17\.0\.\nClosest to a buy: could not be scanned this morning\.$/);
  assert.doesNotMatch(t, /JNJ\. Their|\n\n\n/, 'three tickets, then names; no double blank lines');
  assert.match(morningText({ rg: null, overnight: null }), /Buy: the market gate could not be read, so nothing is offered\.\nPositions: none tracked\.[\s\S]*OVERNIGHT\nCould not be read this morning\./);
});

test('gathering the morning brief: with every source down, each section says so; with a held stop hit, the sell ticket is there', async () => {
  const { morningFacts } = await import('../api/notify.js');
  const clock = { date: '2026-12-03', hm: 900, dow: 4 }, now = Date.parse('2026-12-03T14:00:00Z');
  const pos = { id: 'p1', ticker: 'KMI', qty: 10, buyPrice: 34.43, buyDate: '2026-11-20', stop: 32.71, assetClass: 'stock' };
  const down = await morningFacts({ watch: ['KMI'], portfolio: [pos] }, clock, { base: 'https://app.example', now, fetchFn: async () => { throw new Error('down'); } });
  const t = morningText(down);
  assert.match(t, /Buy: the market gate could not be read, so nothing is offered\.\nYour 1 position: nothing to sell or adjust \(1 could not be priced\)\./);
  assert.match(t, /OVERNIGHT\nCould not be read this morning\.\n\nWATCH\nClosest to a buy: could not be scanned this morning\.$/);

  // quotes answer: SPY above its average, VIX calm, KMI closed under its stop and is lower again before the open
  const day = (i) => Date.parse('2026-12-02T05:00:00Z') - i * 864e5;
  const bars = (c) => Array.from({ length: 60 }, (_, i) => ({ t: day(59 - i), o: c, h: c, l: c, c }));
  const fetchFn = async (u) => ({ ok: true, json: async () => {
    if (u.includes('tickers=SPY')) return { quotes: { SPY: { price: 760, bars: [...bars(750).slice(0, 59), { t: day(0), c: 760 }, { t: Date.parse('2026-12-03T05:00:00Z'), c: 999 }] }, '^VIX': { price: 17 } } };
    if (u.includes('/api/quotes')) return { quotes: { KMI: { price: 31, asOf: now, bars: bars(32) } } };
    if (u.includes('op=macro')) return { macroRisk: { level: 'clear', note: 'nothing' } };
    if (u.includes('/api/news')) return { news: { KMI: { items: [{ title: 'Pipeline shut after leak', ts: now - 3600e3, primary: true, sentiment: -3, relatedTickers: ['KMI'] }, { title: 'Rival wins contract', ts: now - 3600e3, primary: true, sentiment: -5, relatedTickers: ['ET', 'KMI'] }] } } };
    if (u.includes('/api/fundamentals')) return { fundamentals: { KMI: { earnings: { date: '2026-12-07', daysAway: 4, estimated: false } } } };
    return { rows: [], constituents: [] };
  } });
  const f = await morningFacts({ watch: ['KMI'], portfolio: [pos], account: { capital: 10000, riskPct: 1, fractional: false } }, clock, { base: 'https://app.example', now, fetchFn });
  assert.deepEqual(f.spy, { close: 760, ma50: 750.2 }, "today's own bar is not the last close");
  assert.equal(f.sells.length, 1); assert.equal(f.sells[0].head, 'SELL'); assert.match(f.sells[0].ticket, /SELL all 10 shares KMI · market order \(last \$31\.00\)/);
  assert.deepEqual(f.earnings, [{ t: 'KMI', date: '2026-12-07', daysAway: 4, held: true, estimated: false }]);
  assert.deepEqual(f.overnight, [{ t: 'KMI', held: true, movePct: -3.125, headline: 'Pipeline shut after leak' }], "the story that leads with another company is passed over");
  assert.match(morningText(f), /Sell or adjust: 1 of your 1 position\.\n\nSELL: KMI\n/);
});
