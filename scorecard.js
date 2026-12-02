// Signal Desk — the record of the calls the buy alerts suggested.
//
// Every buy alert that mentions a call says "untested". This is the test, run forward: each
// suggested call is written down the moment the alert goes out, followed once a day after the
// close, and closed by the same rules the ticket prints (premium at or under the stop, half at
// +50%, the rest at +100%, never inside 7 days of expiry). Nobody has to buy anything for the
// record to grow, and a call is never dropped from it because it went badly.
//
// Prices are the unkind ones on purpose: bought at the ASK when the alert went out, sold at the
// BID on the day a rule fires. The rules themselves read the mid price, as the Dashboard does.
//
// Pure functions, used by api/notify.js, the Options page and tests.

const DAY = 864e5;
const dteOn = (date, exp) => Math.round((Date.parse(exp + 'T00:00:00Z') - Date.parse(date + 'T00:00:00Z')) / DAY);
export const MAX_CALLS = 400;

/** A new record from a buy alert that carries a call (see pickCall in ticket.js). `date` is the New York date. */
export function callRecord(alert, date) {
  const c = alert?.call;
  if (!c || !(c.mid > 0) || !(c.strike > 0) || !c.expiration || !alert.ticker) return null;
  const paid = c.ask > 0 ? c.ask : c.mid;
  return { id: `${alert.ticker}:${c.expiration}:${c.strike}:${date}`, t: alert.ticker, strategy: alert.strategy || null, date, strike: c.strike, exp: c.expiration,
    mid: c.mid, paid, stop: c.stopPremium, t1: c.target1, t2: c.target2, open: true, left: 1, got: 0, halved: false, last: c.mid, lastOut: c.bid > 0 ? c.bid : c.mid, lastDate: date };
}

/** Add this run's suggested calls to the record (one per stock, expiry, strike and day). */
export function addCalls(records, alerts, date) {
  const out = [...(records || [])], seen = new Set(out.map((r) => r.id));
  for (const a of alerts || []) { const r = a?.type === 'entry' ? callRecord(a, date) : null; if (r && !seen.has(r.id)) { out.push(r); seen.add(r.id); } }
  return out.slice(-MAX_CALLS);
}

/**
 * One day's look at an open call. `quote` is { bid, ask, mid } or null when the chain had no price.
 * Returns a new record; a closed record comes back unchanged.
 */
export function markCall(rec, quote, date) {
  if (!rec?.open || date <= rec.date) return rec;                         // the alert's own day is the entry, not a day to exit
  const dte = dteOn(date, rec.exp);
  const r = { ...rec };
  const close = (out, why) => { r.got += r.left * out; r.left = 0; r.open = false; r.closedOn = date; r.why = why; r.ret = +(r.got / r.paid - 1).toFixed(4); };
  if (!quote || !(quote.mid > 0)) {
    if (dte <= 0) close(0, 'expired with no price');
    else r.missed = (r.missed || 0) + 1;
    return r;
  }
  const mark = quote.mid, out = quote.bid > 0 ? quote.bid : quote.mid;
  r.last = mark; r.lastOut = out; r.lastDate = date;
  if (mark <= (r.halved ? r.mid : r.stop)) close(out, r.halved ? 'stopped at entry after +50%' : 'stop: premium halved');
  else if (dte < 7) close(out, '7 days to expiry');
  else if (mark >= r.t2) close(out, '+100% target');
  else if (!r.halved && mark >= r.t1) { r.got += 0.5 * out; r.left = 0.5; r.halved = true; r.halfOn = date; }
  return r;
}

/** Where a call stands: its return on the price paid, with any part still held valued at the last bid. */
export const callReturn = (r) => (r.open ? (r.got + r.left * r.lastOut) / r.paid - 1 : r.ret);

/** The headline numbers. Closed calls only for the averages; open ones are counted and shown apart. */
export function scoreSummary(records) {
  const all = records || [], closed = all.filter((r) => !r.open), open = all.filter((r) => r.open);
  const rets = closed.map((r) => r.ret);
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
  const pct = (x) => (x == null ? null : +(x * 100).toFixed(1));
  return {
    suggested: all.length, open: open.length, closed: closed.length,
    wins: rets.filter((x) => x > 0).length,
    avgPct: pct(avg(rets)), bestPct: rets.length ? pct(Math.max(...rets)) : null, worstPct: rets.length ? pct(Math.min(...rets)) : null,
    per100: rets.length ? +rets.reduce((s, x) => s + 100 * x, 0).toFixed(0) : null,          // $100 of premium in each closed call
    openAvgPct: pct(avg(open.map(callReturn))),
    since: all.length ? all.reduce((d, r) => (r.date < d ? r.date : d), all[0].date) : null,
  };
}

/** One sentence for the evening message. */
export function scoreLine(records) {
  const s = scoreSummary(records);
  if (!s.suggested) return null;
  const closed = s.closed ? `${s.closed} closed, ${s.wins} made money, average ${s.avgPct >= 0 ? '+' : ''}${s.avgPct}% of the premium` : 'none closed yet';
  const open = s.open ? `; ${s.open} open at ${s.openAvgPct >= 0 ? '+' : ''}${s.openAvgPct}%` : '';
  return `Suggested calls since ${s.since}: ${closed}${open}.`;
}
