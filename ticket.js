// Signal Desk — the order ticket an alert carries.
//
// A buy or exit alert already says WHY. The ticket says WHAT TO TYPE into the broker, in the
// order the broker's screen asks for it: side, quantity, symbol, order type and price, then the
// stop and target. It is tagged #RobinhoodAlert so the tickets can be found in a chat with one tap.
//
// The app never places the order. The ticket is text for a person to read, check against the
// live quote, and enter by hand.
//
// Pure functions, shared by the server runner (api/notify.js) and the pages.

import { sizePosition } from './strategies.js';

export const TICKET_TAG = '#RobinhoodAlert';
/** What the Swing tab starts with; used until a device has synced its own numbers. */
export const DEFAULT_ACCOUNT = { capital: 1000, riskPct: 1, fractional: true };

/** Account numbers as synced from a browser: kept only when they are sane. */
export function cleanAccount(a) {
  if (!a || typeof a !== 'object') return null;
  const capital = +a.capital, riskPct = +a.riskPct;
  if (!(capital >= 100 && capital <= 1e8) || !(riskPct >= 0.1 && riskPct <= 5)) return null;
  return { capital: Math.round(capital), riskPct: +riskPct.toFixed(2), fractional: a.fractional !== false };
}

const px = (x) => (x >= 1000 ? '$' + Math.round(x).toLocaleString('en-US') : '$' + Number(x).toFixed(2));
const usd = (x) => '$' + (x >= 100 ? Math.round(x).toLocaleString('en-US') : Number(x).toFixed(2));
const qtyText = (q) => (Number.isInteger(q) ? String(q) : String(+q.toFixed(3)));
const shares = (q) => `${qtyText(q)} share${q === 1 ? '' : 's'}`;
const contracts = (q) => `${qtyText(q)} contract${q === 1 ? '' : 's'}`;
const optionName = (o) => `${o.underlying} ${px(o.strike)} ${String(o.type || '').toLowerCase()}${o.expiration ? ` exp ${o.expiration}` : ''}`.replace(/\s+/g, ' ').trim();
const head = `${TICKET_TAG} · you place it`;

/** A buy alert → the buy ticket, sized for the account. */
function buyTicket(a, account) {
  const p = a.plan;
  if (!p || !(p.entry > 0) || !(p.stop > 0) || !(p.entry > p.stop)) return null;
  const acct = cleanAccount(account) || DEFAULT_ACCOUNT;
  const s = sizePosition({ capital: acct.capital, riskPct: acct.riskPct, entry: p.entry, stop: p.stop, sizeMult: p.sizeMult ?? 1, fractional: acct.fractional });
  const stopPct = ((p.entry - p.stop) / p.entry) * 100;
  const exits = `Stop-loss ${px(p.stop)} (−${stopPct.toFixed(1)}%) · ${p.target > 0 ? `target ${px(p.target)}` : 'no target: sell on the first close above the 5-day average'}`;
  const sizedFor = `Sized for a ${usd(acct.capital)} account risking ${acct.riskPct}% a trade (set on the Swing tab).`;
  if (!s || !s.feasible) {
    const perShare = p.entry - p.stop;
    return [head, `BUY ${a.ticker}: one share risks ${usd(perShare)}, more than this account's ${usd(acct.capital * (acct.riskPct / 100) * (p.sizeMult ?? 1))} a trade. Skip it, or use fractional shares.`, exits, sizedFor].join('\n');
  }
  const capped = s.cappedBy === 'concentration' ? ' Capped at 25% of the account in one name.' : '';
  return [head,
    `BUY ${shares(s.qty)} ${a.ticker} · limit ${px(p.entry)}`,
    exits,
    `About ${usd(s.notional)} of stock, about ${usd(s.risk)} lost if stopped.${capped}`,
    sizedFor].join('\n');
}

/** A position alert → sell all, sell half, or move the stop. Watch-only alerts carry no ticket. */
function positionTicket(a) {
  const o = a.order;
  if (!o || !(o.qty > 0)) return null;
  const opt = o.option, isOpt = !!opt;
  const unit = isOpt ? contracts : shares;
  const what = isOpt ? optionName(opt) : a.ticker;
  const last = o.price > 0 ? px(o.price) : null;
  const how = isOpt
    ? `limit near ${last || 'the bid'} a share (never a market order on options)`
    : `market order${last ? ` (last ${last})` : ''}`;
  const sell = isOpt ? 'SELL TO CLOSE' : 'SELL';
  if (a.action === 'SELL' || a.rule === 'option_target_2') return [head, `${sell} all ${unit(o.qty)} ${what} · ${how}`].join('\n');
  if (a.action === 'TRIM') {
    const whole = isOpt || Number.isInteger(o.qty);
    const half = whole ? Math.floor(o.qty / 2) : +(o.qty / 2).toFixed(3);
    if (!(half > 0)) return [head, `You hold ${unit(o.qty)} ${what}: half is not possible. ${sell} it · ${how}, or keep it and raise the stop to your entry ${px(o.buy)}.`].join('\n');
    const then = a.rule === 'option_target_1' || a.rule === 'target' ? `\nThen raise the stop on the rest${a.rule === 'option_target_1' ? ` to your entry ${px(o.buy)}` : ''}.` : '';
    return [head, `${sell} ${unit(half)} of ${qtyText(o.qty)} ${what} · ${how}${then}`].join('\n');
  }
  if (a.rule === 'trail_1r' && o.buy > 0 && o.R > 0) return [head, `MOVE THE STOP on ${unit(o.qty)} ${what} up to ${px(o.buy + o.R)}`].join('\n');
  if (a.rule === 'trail_be' && o.buy > 0) return [head, `MOVE THE STOP on ${unit(o.qty)} ${what} up to your entry ${px(o.buy)}`].join('\n');
  return null;
}

/**
 * The ticket for an alert, or null when the alert is not an order (news, earnings, a "watch").
 * @param alert   from alerts.js: a buy alert carries `plan`, a position alert carries `order`
 * @param account { capital, riskPct, fractional } — the Swing tab's numbers
 */
export function orderTicket(alert, account = DEFAULT_ACCOUNT) {
  if (!alert) return null;
  if (alert.type === 'entry') return buyTicket(alert, account);
  if (alert.type === 'position') return positionTicket(alert);
  return null;
}
