// A different rulebook, tested on the same ten years: `node --max-old-space-size=6144 tools/experiments-rotation.mjs`
//
// The swing rules pick entries day by day and roughly broke even (see tools/experiments.mjs for the
// index-timing and stricter-entry variants, which did not help either). This asks a different
// question: forget entries and stops. Once a month, rank the index's members and hold the top
// few. Does THAT beat simply holding the index?
//
//   Universe   the S&P 500 as it stood on each rebalance day (point in time, not today's list)
//   Rank       12-1 momentum (the return from 12 months ago to 1 month ago), 6-month momentum,
//              or 60-day volatility (lowest first)
//   Rebalance  decided on the last close of each month, traded at the NEXT close (a day late on
//              purpose), equal weight, 10 bps charged on every dollar bought or sold
//   Returns    dividend-adjusted closes, so this is total return, like the SPY line it is set against
//
// Each idea is run over the whole window and over each half on its own. An idea counts only if it
// beats holding the index in BOTH halves, and its neighbours (top 10 / 20 / 50) agree.
//
// KNOWN BIAS. About 110 of the 725 names that were ever in the index over this window have no
// price history at the data source (taken over, renamed or delisted). They cannot be picked here.
// Most were takeovers, some were failures; the net effect on a momentum rank is unknown, so read
// small differences as noise.
//
// Prints tables; writes nothing the app reads.

import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { replayData, CACHE } from './replay-data.mjs';

const file = path.join(CACHE, 'pre-2016-01-01.v8');
// The price cache is rebuilt by `npm run replay` when stale; for a research run an older one is fine.
const data = fs.existsSync(file) ? v8.deserialize(fs.readFileSync(file)) : await replayData({ from: '2016-01-01' });
const { days, tickers } = data;
const SPLIT = '2021-01-01', COST_BPS = 10;
const names = Object.keys(tickers);

// Each stock's own bar history (it starts before 2016, which the look-back needs).
const hist = {};
for (const T of [...names, 'SPY']) {
  let bars; try { bars = JSON.parse(fs.readFileSync(path.join(CACHE, 'bars', `${T.replace(/[^A-Z0-9^.-]/gi, '_')}.json`), 'utf8')).bars; } catch { continue; }
  if (!bars?.length) continue;
  hist[T] = { a: bars.map((b) => b.a), c: bars.map((b) => b.c), at: new Map(bars.map((b, i) => [b.d, i])) };
}
const px = (T, d) => { const h = hist[T]; const j = h?.at.get(d); return j == null ? null : h.a[j]; };
const mom = (T, d, from, to) => { const h = hist[T], j = h?.at.get(d); if (j == null || j < from) return null; return h.a[j - to] / h.a[j - from] - 1; };
const vol = (T, d, n = 60) => { const h = hist[T], j = h?.at.get(d); if (j == null || j < n) return null; let s = 0, s2 = 0; for (let q = j - n + 1; q <= j; q++) { const r = h.a[q] / h.a[q - 1] - 1; s += r; s2 += r * r; } return Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2)); };
const spyAbove = (d, n) => { const h = hist.SPY, j = h.at.get(d); if (j < n - 1) return true; let s = 0; for (let q = j - n + 1; q <= j; q++) s += h.c[q]; return h.c[j] > s / n; };

// Signal days: the first day, then each month's last trading day.
const signalDay = new Set([0]);
for (let k = 0; k < days.length - 1; k++) if (days[k].slice(0, 7) !== days[k + 1].slice(0, 7)) signalDay.add(k);
const members = (k) => names.filter((T) => tickers[T].member[k] === 1 && hist[T]?.at.has(days[k]));

/** Run one rule. `pick(k)` → the tickers to hold, decided on the close of day k. */
function run(pick) {
  let eq = 1000, w = {}, cash = 1, pending = null, turnover = 0, held = 0, nReb = 0;
  const curve = [eq];
  for (let k = 0; k < days.length - 1; k++) {
    // trade at this close what was decided at the previous one
    if (pending) {
      const target = Object.fromEntries(pending.map((T) => [T, 1 / pending.length]));
      let moved = 0; for (const T of new Set([...Object.keys(w), ...Object.keys(target)])) moved += Math.abs((target[T] || 0) - (w[T] || 0));
      eq *= 1 - (moved * COST_BPS) / 1e4; turnover += moved / 2; nReb++; held += pending.length;
      w = target; cash = pending.length ? 0 : 1; pending = null;
    }
    if (signalDay.has(k)) pending = pick(k);
    // carry to the next close
    let ret = 0; const next = {}; let tot = cash;
    for (const [T, x] of Object.entries(w)) { const a = px(T, days[k]), b = px(T, days[k + 1]); const r = a && b ? b / a - 1 : 0; ret += x * r; next[T] = x * (1 + r); tot += next[T]; }
    eq *= 1 + ret; curve.push(eq);
    for (const T of Object.keys(next)) next[T] /= tot; cash /= tot; w = next;                         // weights drift between rebalances
  }
  return { curve, turnoverPerYear: turnover / ((days.length - 1) / 252), avgHeld: nReb ? held / nReb : 0 };
}
const top = (n, score, { desc = true, filter = () => true } = {}) => (k) => members(k).map((T) => [T, score(T, days[k])]).filter(([T, s]) => s != null && isFinite(s) && filter(T, days[k])).sort((a, b) => (desc ? b[1] - a[1] : a[1] - b[1])).slice(0, n).map(([T]) => T);
const m12 = (T, d) => mom(T, d, 252, 21), m6 = (T, d) => mom(T, d, 126, 0);

const RULES = [
  ['Every member, equal weight', (k) => members(k)],
  ['Top 10 by 12-1 momentum', top(10, m12)],
  ['Top 20 by 12-1 momentum', top(20, m12)],
  ['Top 50 by 12-1 momentum', top(50, m12)],
  ['Top 20 by 6-month momentum', top(20, m6)],
  ['Top 50 by 6-month momentum', top(50, m6)],
  ['Top 20 by 12-1, cash when SPY is under its 200-day', (k) => (spyAbove(days[k], 200) ? top(20, m12)(k) : [])],
  ['Top 50 by 12-1, cash when SPY is under its 200-day', (k) => (spyAbove(days[k], 200) ? top(50, m12)(k) : [])],
  ['Calmest 50 (lowest 60-day volatility)', top(50, vol, { desc: false })],
  ['Bottom 20 by 12-1 momentum (the losers, as a check)', top(20, m12, { desc: false })],
];

const yrs = (a, b) => (Date.parse(b) - Date.parse(a)) / (365.25 * 864e5);
const cagr = (c, i, j) => (Math.pow(c[j] / c[i], 1 / Math.max(yrs(days[i], days[j]), 0.01)) - 1) * 100;
const maxDd = (c) => { let pk = -Infinity, m = 0; for (const x of c) { pk = Math.max(pk, x); m = Math.min(m, x / pk - 1); } return m * 100; };
const f = (x, d = 1) => `${x >= 0 ? '+' : ''}${x.toFixed(d)}`;
const kSplit = days.findIndex((d) => d >= SPLIT), last = days.length - 1;
const spy = days.map((d) => px('SPY', d)); const spyCurve = spy.map((x) => (1000 * x) / spy[0]);
const row = (name, c, extra = '') => console.log(name.padEnd(54), ('$' + Math.round(c[last]).toLocaleString()).padStart(8), (f(cagr(c, 0, last)) + '%').padStart(8), (maxDd(c).toFixed(0) + '%').padStart(7), ('| ' + f(cagr(c, 0, kSplit)) + '%').padStart(10), (f(cagr(c, kSplit, last)) + '%').padStart(9), extra);

console.log(`$1,000, ${days[0]} → ${days[last]}, S&P 500 members on each day, monthly, traded a day late, ${COST_BPS} bps a side`);
console.log(`names with price history: ${Object.keys(hist).length - 1} of ${data.coverage.names} ever in the index; members priced on day one: ${members(0).length}\n`);
console.log('rule'.padEnd(54), '$1,000→'.padStart(8), 'a year'.padStart(8), 'worst'.padStart(7), '| 2016–20'.padStart(10), '2021–now'.padStart(9), '  turnover/yr · names held');
row('SPY held throughout', spyCurve);
const b1 = cagr(spyCurve, 0, kSplit), b2 = cagr(spyCurve, kSplit, last);
const out = [];
for (const [name, pick] of RULES) {
  const r = run(pick), c = r.curve;
  const beats = cagr(c, 0, kSplit) > b1 && cagr(c, kSplit, last) > b2;
  row(name, c, `  ${(r.turnoverPerYear * 100).toFixed(0)}% · ${r.avgHeld.toFixed(0)}${beats ? '   ← ahead in both halves' : ''}`);
  out.push({ name, final: c[last], cagr: cagr(c, 0, last), dd: maxDd(c), h1: cagr(c, 0, kSplit), h2: cagr(c, kSplit, last), beats, curve: c });
}

// Year by year for the rules worth a closer look
const show = out.filter((o) => /Top 20 by 12-1 momentum$|Top 50 by 12-1 momentum$|Every member/.test(o.name));
console.log('\nyear by year, %'.padEnd(18), 'SPY'.padStart(7), ...show.map((o) => o.name.replace(' momentum', '').replace('Every member, equal weight', 'Equal weight').padStart(16)));
const years = [...new Set(days.map((d) => d.slice(0, 4)))];
for (const y of years) {
  const i = Math.max(0, days.findIndex((d) => d.startsWith(y)) - 1), j = days.findLastIndex((d) => d.startsWith(y));
  const yr = (c) => ((c[j] / c[i] - 1) * 100);
  console.log(y.padEnd(17), f(yr(spyCurve)).padStart(7), ...show.map((o) => f(yr(o.curve)).padStart(16)));
}
const aheadYears = (o) => years.filter((y) => { const i = Math.max(0, days.findIndex((d) => d.startsWith(y)) - 1), j = days.findLastIndex((d) => d.startsWith(y)); return o.curve[j] / o.curve[i] > spyCurve[j] / spyCurve[i]; }).length;
console.log('years ahead of SPY'.padEnd(17), ''.padStart(7), ...show.map((o) => `${aheadYears(o)} of ${years.length}`.padStart(16)));
