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

// ── The morning brief ────────────────────────────────────────────────────────
// Half an hour before the US open, on trading days: what there is to DO today (orders from
// yesterday's close, each with its ticket), what could hurt today (earnings, the economic
// calendar), what moved overnight, and what to keep an eye on. An action list, not a forecast.

/** Days the New York Stock Exchange is shut. Past the last year listed, only weekends are known. */
const NYSE_CLOSED = new Set(['2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24']);
export const isTradingDay = (clock) => clock.dow <= 5 && !NYSE_CLOSED.has(clock.date);

/** The brief goes once per trading day, between 9:00 and noon New York time (a late one is worse than none). */
export const MORNING_HM = 900, MORNING_LAST_HM = 1200;
export function morningDue(state, now = Date.now()) {
  const c = nyClock(now);
  return isTradingDay(c) && c.hm >= MORNING_HM && c.hm < MORNING_LAST_HM && state?.morningSentFor !== c.date;
}

const dayName = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
/** "today", "tomorrow", or "Fri (in 3 days)" for a report date. */
const whenText = (daysAway, date) => (daysAway <= 0 ? 'today' : daysAway === 1 ? 'tomorrow' : `${dayName(date)} (in ${daysAway} days)`);

/**
 * The brief as one text. Every section is always present; an empty one says so in a line.
 *   rg, spy { close, ma50 }, vix      the gate and what it reads
 *   buys      [{ t, strategy, score, ticket }] watchlist stocks that met a buy rule at the last close, best first
 *   indexBuys tickers elsewhere in the index that did (earnings not checked), or null
 *   sells     [{ name, head, reason, ticket }] positions the exit rules want acted on
 *   held      how many positions are tracked · unpriced  how many of them could not be priced
 *   earnings  [{ t, date, daysAway, held, estimated }] reports within five days on held or watched stocks
 *   macroNote one sentence from the economic calendar, or null
 *   overnight [{ t, movePct|null, headline|null, held }]
 *   near      from nearBuys(), or null
 * `maxTickets` full buy tickets are printed; the rest are named.
 */
export function morningText({ rg, spy, vix, buys = [], indexBuys = null, sells = [], held = 0, unpriced = 0, earnings = [], macroNote = null, overnight = null, near = null } = {}, { maxTickets = 3 } = {}) {
  const out = [];
  // 1 — do today
  out.push('DO TODAY');
  const closed = rg && !(rg.allow || []).length;
  if (buys.length) {
    out.push(`Buy: ${buys.length} of your watched stocks met a buy rule at the last close${buys.length > 1 ? ', best score first' : ''}. A rule being met is not a promise; over ten years these rules roughly broke even.`);
    for (const b of buys.slice(0, maxTickets)) out.push('', `${b.t} · ${b.strategy} · score ${Math.round(b.score)}`, b.ticket || '(no ticket could be built)');
    if (buys.length > maxTickets) out.push('', `Also met a rule: ${buys.slice(maxTickets).map((b) => b.t).join(', ')}. Their tickets are on the Swing tab.`);
    out.push('');
  } else out.push(!rg ? 'Buy: the market gate could not be read, so nothing is offered.' : closed ? `Buy: nothing. ${gateLine(rg).replace(/^Market gate: /, 'The market gate is ').replace(' No new buys.', '')}` : 'Buy: nothing on your watchlist met a buy rule at the last close.');
  if (indexBuys && indexBuys.length) { const extra = indexBuys.filter((t) => !buys.some((b) => b.t === t)); if (extra.length) out.push(`Elsewhere in the index, meeting a rule (not on your watchlist, earnings dates not checked): ${extra.slice(0, 12).join(', ')}${extra.length > 12 ? ` and ${extra.length - 12} more` : ''}.`); }
  if (sells.length) { out.push(`Sell or adjust: ${sells.length} of your ${held} position${held === 1 ? '' : 's'}.`); for (const s of sells) out.push('', `${s.head}: ${s.name}`, s.reason, ...(s.ticket ? [s.ticket] : [])); out.push(''); }
  else out.push(held ? `Your ${held} position${held === 1 ? '' : 's'}: nothing to sell or adjust${unpriced ? ` (${unpriced} could not be priced)` : ''}.` : 'Positions: none tracked.');

  // 2 — risks today
  out.push('', 'RISKS TODAY');
  if (earnings.length) out.push(`Earnings: ${earnings.map((e) => `${e.t} ${whenText(e.daysAway, e.date)}${e.estimated ? ' (date estimated)' : ''}${e.held ? ', you hold it' : ''}`).join(' · ')}. No new entry inside five days of a report.`);
  else out.push('Earnings: none of your stocks reports within five days.');
  out.push(macroNote ? `Economic calendar: ${macroNote}` : 'Economic calendar: nothing major close.');

  // 3 — overnight
  out.push('', 'OVERNIGHT');
  if (!overnight) out.push('Could not be read this morning.');
  else if (!overnight.length) out.push('Nothing notable on your stocks since the close.');
  else for (const o of overnight) out.push(`${o.t}${o.held ? ' (held)' : ''}${o.movePct != null ? ` ${pct(o.movePct)} before the open` : ''}${o.headline ? `: ${o.headline}` : ''}`);

  // 4 — watch
  out.push('', 'WATCH');
  if (spy?.close > 0 && spy?.ma50 > 0) {
    const gap = (spy.close / spy.ma50 - 1) * 100;
    out.push(gap < 0 ? `SPY closed at ${money(spy.close)}, ${Math.abs(gap).toFixed(1)}% under its 50-day average (${money(spy.ma50)}). A close back above it is what reopens the gate.` : `SPY closed at ${money(spy.close)}, ${gap.toFixed(1)}% above its 50-day average (${money(spy.ma50)}).${vix > 0 ? ` VIX ${vix.toFixed(1)}.` : ''}`);
  }
  if (!near) out.push('Closest to a buy: could not be scanned this morning.');
  else if (!near.items.length) out.push('Closest to a buy: nothing is near.');
  else { const h = near.counts?.held || 0; out.push(`Closest to a buy${h ? ` (${h} held back only by the market)` : ''}: ${near.items.map((i) => i.t).join(', ')}.`); }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}
