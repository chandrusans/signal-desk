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
