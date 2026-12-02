// Signal Desk — "I placed that order": the link in an order ticket, and what the Dashboard makes of it.
//
// A buy ticket ends with a link. It opens the Dashboard with the position already filled in
// (ticker, size, price, stop, target, or the option contract), so recording a real trade is one
// confirmation instead of typing it in. Nothing is added until the person confirms, and they can
// correct the size and the price they actually got.
//
// The link carries only the suggested order, the same numbers as the ticket text above it.
// Pure functions, shared by ticket.js (server) and dashboard.html.

const TICKER = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const STRATEGIES = ['breakout', 'pullback', 'meanrev', 'pead'];
const n2 = (x) => String(+Number(x).toFixed(4));

/** OCC symbol as the Options tab writes it: NVDA260815C00220000. */
export function occSymbol(underlying, expiration, type, strike) {
  const [y, m, d] = String(expiration).split('-');
  return `${underlying}${y.slice(2)}${m}${d}${type === 'PUT' ? 'P' : 'C'}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}

/** The link for a share order. `base` is the app's address. */
export function recordShareUrl(base, { ticker, qty, price, stop, target, strategy, timeStopDays }) {
  const q = new URLSearchParams({ r: '1', t: ticker, q: n2(qty), p: n2(price) });
  if (stop > 0) q.set('s', n2(stop));
  if (target > 0) q.set('g', n2(target));
  if (strategy) q.set('st', strategy);
  if (timeStopDays > 0) q.set('ts', String(Math.round(timeStopDays)));
  return `${base}/dashboard?${q}`;
}
/** The link for a call. Price, stop and target are premiums per share. */
export function recordCallUrl(base, { ticker, qty, strike, expiration, price, stop, target }) {
  const q = new URLSearchParams({ r: '1', t: ticker, o: 'C', k: n2(strike), x: expiration, q: n2(qty), p: n2(price) });
  if (stop > 0) q.set('s', n2(stop));
  if (target > 0) q.set('g', n2(target));
  return `${base}/dashboard?${q}`;
}

/**
 * Read a record link. → null when the address is not one; otherwise
 *   { ok: true, draft, summary }  or  { ok: false, error }.
 * `draft` is everything but the id, the date and the two numbers the person may correct (qty, buyPrice).
 */
export function parseRecord(search) {
  const q = new URLSearchParams(search || '');
  if (q.get('r') !== '1') return null;
  const num = (k) => { const v = parseFloat(q.get(k)); return isFinite(v) && v > 0 ? v : null; };
  const ticker = String(q.get('t') || '').toUpperCase();
  const qty = num('q'), price = num('p'), stop = num('s'), target = num('g');
  if (!TICKER.test(ticker)) return { ok: false, error: 'The link has no valid ticker.' };
  if (!qty || !price) return { ok: false, error: 'The link has no size or price.' };
  if (qty > 1e6 || price > 1e6) return { ok: false, error: 'The size or price in the link is not believable.' };
  if (stop && stop >= price) return { ok: false, error: 'The stop in the link is not below the price.' };
  if (target && target <= price) return { ok: false, error: 'The target in the link is not above the price.' };
  const money = (x) => '$' + (x >= 1000 ? Math.round(x).toLocaleString('en-US') : x.toFixed(2));
  const tail = `${stop ? ` · stop ${money(stop)}` : ''}${target ? ` · target ${money(target)}` : ''}`;
  if (q.get('o')) {
    const strike = num('k'), expiration = String(q.get('x') || '');
    if (q.get('o') !== 'C' || !strike || !/^\d{4}-\d{2}-\d{2}$/.test(expiration) || !isFinite(Date.parse(expiration))) return { ok: false, error: 'The option contract in the link is not complete.' };
    if (!Number.isInteger(qty)) return { ok: false, error: 'Contracts come in whole numbers.' };
    const draft = { ticker: occSymbol(ticker, expiration, 'CALL', strike), underlying: ticker, optionType: 'CALL', strike, expiration, isOption: true, multiplier: 100, assetClass: 'option',
      ...(stop ? { stop, planStop: stop } : {}), ...(target ? { target, planTarget: target } : {}) };
    return { ok: true, option: true, qty, price, draft, name: `${ticker} ${money(strike)} call exp ${expiration}`, unit: 'contracts', priceLabel: 'Premium paid, per share', summary: `${ticker} ${money(strike)} call exp ${expiration}${tail}` };
  }
  const strategy = STRATEGIES.includes(q.get('st')) ? q.get('st') : null, ts = num('ts');
  const draft = { ticker, assetClass: 'stock', ...(stop ? { stop, initialStop: stop, planStop: stop } : {}), ...(target ? { target, planTarget: target } : {}), ...(strategy ? { strategy } : {}), ...(ts ? { timeStopDays: Math.round(ts) } : {}) };
  return { ok: true, option: false, qty, price, draft, name: ticker, unit: 'shares', priceLabel: 'Price paid, per share', summary: `${ticker}${strategy ? ` · ${strategy}` : ''}${tail}` };
}

/** The position to store, once the person has confirmed the size and the price they got. */
export function recordedPosition(parsed, { qty, price, date, now = Date.now() }) {
  if (!parsed?.ok) return { ok: false, error: 'Nothing to record.' };
  if (!(qty > 0) || !(price > 0)) return { ok: false, error: 'Enter the size and the price you paid.' };
  if (parsed.option && !Number.isInteger(qty)) return { ok: false, error: 'Contracts come in whole numbers.' };
  const d = parsed.draft;
  if (d.stop && d.stop >= price) return { ok: false, error: `The stop $${d.stop} is not below the price you paid. Add the position by hand with your own stop.` };
  return { ok: true, pos: { id: `${d.ticker}-${now}`, ...d, qty, buyPrice: price, buyDate: date } };
}
