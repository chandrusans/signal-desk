// Signal Desk — what is sent at once, and what waits for the evening message.
//
// A buy or sell is worth an interruption. A headline about a stock you are only watching is
// not. So the server sends order alerts the moment they fire and keeps the rest (news, ratings,
// insider trades, big moves on stocks you do not hold) for ONE message after the US close.
//
// Pure functions, used by api/notify.js and by tests.

/** The New York calendar date and clock for an instant. → { date: 'YYYY-MM-DD', hm: 1610, dow: 1..7 (Mon..Sun) } */
export function nyClock(now = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hm: +p.hour * 100 + +p.minute, dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(p.weekday) + 1 };
}

/** The evening message goes once per New York day, from ten past four. */
export const EVENING_HM = 1610;
export function eveningDue(state, now = Date.now()) {
  const c = nyClock(now);
  return c.hm >= EVENING_HM && state?.eveningSentFor !== c.date;
}

/** Types that are always an interruption, and types that are one only for a stock you hold. */
const ALWAYS_NOW = new Set(['entry', 'position']);
const NOW_IF_HELD = new Set(['big_move', 'earnings']);

/**
 * Split what fired into what goes out now and what waits.
 * @param held   tickers the user holds (positions synced from the Dashboard and the Swing tab)
 * @param digestOn  false sends everything at once, as before
 */
export function splitInstant(alerts, held = [], digestOn = true) {
  if (!digestOn) return { now: [...(alerts || [])], later: [] };
  const mine = new Set((held || []).map((t) => String(t).toUpperCase()));
  const now = [], later = [];
  for (const a of alerts || []) (ALWAYS_NOW.has(a.type) || (NOW_IF_HELD.has(a.type) && mine.has(String(a.ticker || '').toUpperCase())) ? now : later).push(a);
  return { now, later };
}

/** What is kept of a waiting alert: enough for one line, nothing more. */
export const digestItem = (a) => ({ type: a.type, ticker: a.ticker || '', title: String(a.title || '').slice(0, 140), ts: a.ts || Date.now() });
export const MAX_QUEUE = 300;
/** Add to the queue, oldest dropped past the cap. */
export function queueDigest(queue, alerts) { return [...(queue || []), ...(alerts || []).map(digestItem)].slice(-MAX_QUEUE); }

/**
 * The digest as text: grouped by stock, most-mentioned first, one line per item, and short enough
 * for one Telegram message. → { count, lines: string[] } (empty lines when nothing waited)
 */
export function digestLines(queue, icons = {}, { maxLines = 28, perTicker = 4 } = {}) {
  const items = queue || [];
  if (!items.length) return { count: 0, lines: [] };
  const by = new Map();
  for (const it of items) { const k = it.ticker || '—'; if (!by.has(k)) by.set(k, []); by.get(k).push(it); }
  const groups = [...by.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const lines = []; let shown = 0;
  for (const [t, list] of groups) {
    if (lines.length >= maxLines) break;
    const take = list.slice(-perTicker).reverse();                      // newest first
    lines.push(`${t} (${list.length})`);
    for (const it of take) { if (lines.length >= maxLines) break; lines.push(`  ${icons[it.type] || '•'} ${it.title.replace(new RegExp(`^(${t})[:\\s—-]+`), '')}`); shown++; }
  }
  if (shown < items.length) lines.push(`+${items.length - shown} more on the Alerts tab`);
  return { count: items.length, lines };
}

// ── The evening summary ──────────────────────────────────────────────────────
// What a person would otherwise have to open the app to learn: is the market gate open, did
// anything become a buy, what is next in line, and where each position stands.

const pct = (x, d = 1) => `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(d)}%`;
const money = (x) => '$' + (x >= 1000 ? Math.round(x).toLocaleString('en-US') : Number(x).toFixed(2));

/** One sentence on the market gate, from the regime object the pages use (analyze.js + applySpyTrend). */
export function gateLine(rg) {
  if (!rg) return 'Market gate: could not be read tonight.';
  const allow = rg.allow || [], b = rg.breadth && typeof rg.breadth === 'object' ? rg.breadth.pctAbove50 : rg.breadth;
  if (!allow.length) {
    const why = [];
    if (rg.indexDown) why.push('the S&P 500 is under its 50-day average');
    if (rg.level === 'stress' || rg.level === 'crisis') why.push('the VIX is above 25');
    if (b != null && b < 30) why.push('fewer than 30% of stocks are above their own 50-day average');
    return `Market gate: closed${why.length ? `, because ${why.join(' and ')}` : ''}. No new buys.`;
  }
  if (allow.includes('BREAKOUT')) return `Market gate: open${(rg.sizeMult ?? 1) < 1 ? `, at ${Math.round(rg.sizeMult * 100)}% size` : ', full size'}.`;
  return `Market gate: open for pullbacks only${(rg.sizeMult ?? 1) < 1 ? `, at ${Math.round(rg.sizeMult * 100)}% size` : ''}.`;
}

/**
 * The summary, as lines of text. Any part may be missing (null): its line then says so rather than
 * being silently left out, except the optional ones (call record, digest).
 *   rg         regime object · spy { p, c } · vix number
 *   buys       [{ t, strategy }] buy alerts sent today for the watchlist
 *   indexBuys  tickers in the whole index that meet a buy rule tonight (earnings not checked) or null
 *   near       { items: [{ t }], counts: { held } } from nearBuys(), or null
 *   positions  [{ name, action, gainPct }] for those that could be priced, or null · held  how many are tracked
 *   score      one sentence from scoreLine(), or null
 */
export function summaryLines({ rg, spy, vix, buys = [], indexBuys = null, near = null, positions = null, held = 0, score = null } = {}) {
  const lines = [];
  const tape = [spy?.p > 0 ? `SPY ${money(spy.p)}${spy.c != null ? ` (${pct(spy.c)})` : ''}` : null, vix > 0 ? `VIX ${vix.toFixed(1)}` : null].filter(Boolean).join(', ');
  lines.push(`${gateLine(rg)}${tape ? ` ${tape}.` : ''}`);
  lines.push(buys.length ? `Buy alerts today: ${buys.map((b) => `${b.t}${b.strategy ? ` (${b.strategy})` : ''}`).join(', ')}.` : 'Buy alerts today: none.');
  if (indexBuys && indexBuys.length) { const extra = indexBuys.filter((t) => !buys.some((b) => b.t === t)); if (extra.length) lines.push(`Also meeting a buy rule in the index, not on your watchlist (earnings dates not checked): ${extra.slice(0, 12).join(', ')}${extra.length > 12 ? ` and ${extra.length - 12} more` : ''}.`); }
  if (!near) lines.push('Closest to a buy: could not be scanned tonight.');
  else if (!near.items.length) lines.push('Closest to a buy: nothing is near.');
  else { const held = near.counts?.held || 0; lines.push(`Closest to a buy${held ? ` (${held} held back only by the market)` : ''}: ${near.items.map((i) => i.t).join(', ')}.`); }
  const unpriced = Math.max(0, held - (positions ? positions.length : 0));
  if (positions && positions.length) lines.push(`Your positions (${positions.length}): ${positions.map((p) => `${p.name} ${p.action === 'SELL' ? 'SELL' : p.action === 'TRIM' ? 'take profit' : p.action === 'WATCH' ? 'watch' : 'hold'} ${pct(p.gainPct)}`).join(' · ')}.${unpriced ? ` ${unpriced} more could not be priced tonight.` : ''}`);
  else if (unpriced) lines.push(`Your positions: ${unpriced} tracked, but they could not be priced tonight.`);
  else if (positions) lines.push('Your positions: none tracked.');
  if (score) lines.push(score);
  return lines;
}
