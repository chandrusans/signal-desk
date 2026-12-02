import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderTicket, cleanAccount, pickCall, DEFAULT_ACCOUNT, TICKET_TAG } from '../ticket.js';
import { evaluate, evaluatePositions, useStore, memoryStore, DEFAULT_SETTINGS, swingAccount, syncWatchToServer } from '../alerts.js';
import { fmtAlert, attachCalls } from '../api/notify.js';

const buy = (o = {}) => ({ type: 'entry', ticker: 'KMI', plan: { entry: 34.43, stop: 32.71, target: 38.73, timeStopDays: 15, sizeMult: 1 }, ...o });
const lines = (t) => t.split('\n');

test('a buy ticket states side, size, limit, stop and target, sized from the account', () => {
  const t = lines(orderTicket(buy(), { capital: 10000, riskPct: 1, fractional: false }));
  assert.equal(t[0], `${TICKET_TAG} · you place it`);
  assert.equal(t[1], 'BUY 58 shares KMI · limit $34.43');                      // $100 risk ÷ $1.72 a share = 58
  assert.equal(t[2], 'Stop-loss $32.71 (−5.0%) · target $38.73');
  assert.match(t[3], /About \$1,997 of stock, about \$99\.76 lost if stopped\./);
  assert.match(t[4], /Sized for a \$10,000 account risking 1% a trade/);
});

test('a small account gets fractional shares, or is told plainly when one share is too much', () => {
  assert.match(orderTicket(buy(), { capital: 1000, riskPct: 1, fractional: true }), /BUY 5\.813 shares KMI · limit \$34\.43/);
  const big = buy({ ticker: 'AZO', plan: { entry: 3200, stop: 3040, target: 3600, sizeMult: 1 } });
  const t = orderTicket(big, { capital: 1000, riskPct: 1, fractional: false });
  assert.match(t, /BUY AZO: one share risks \$160, more than this account's \$10\.00 a trade\. Skip it, or use fractional shares\./);
  assert.match(orderTicket(big, { capital: 1000, riskPct: 1, fractional: true }), /BUY 0\.062 shares AZO · limit \$3,200/);
  const tight = orderTicket(buy({ plan: { entry: 100, stop: 99, target: 103, sizeMult: 1 } }), { capital: 1000, riskPct: 1, fractional: true });
  assert.match(tight, /BUY 2\.5 shares KMI · limit \$100\.00/); assert.match(tight, /Capped at 25% of the account in one name\./);
});

test('mean reversion has no target; a broken or missing plan gives no ticket', () => {
  assert.match(orderTicket(buy({ plan: { entry: 100, stop: 95, target: null, sizeMult: 1 } })), /no target: sell on the first close above the 5-day average/);
  assert.equal(orderTicket(buy({ plan: null })), null);
  assert.equal(orderTicket(buy({ plan: { entry: 10, stop: 12 } })), null, 'a stop above the entry is not an order');
  assert.equal(orderTicket({ type: 'news', ticker: 'KMI' }), null);
  assert.equal(orderTicket(null), null);
});

test('exit tickets: sell all, sell half, move the stop; a watch carries none', () => {
  const pos = (o = {}) => ({ type: 'position', ticker: 'KMI', action: 'SELL', rule: 'stop', order: { qty: 10, price: 32.5, buy: 34.43, R: 1.72 }, ...o });
  assert.equal(lines(orderTicket(pos()))[1], 'SELL all 10 shares KMI · market order (last $32.50)');
  assert.equal(lines(orderTicket(pos({ action: 'TRIM', rule: 'target' })))[1], 'SELL 5 shares of 10 KMI · market order (last $32.50)');
  assert.match(orderTicket(pos({ action: 'TRIM', rule: 'target' })), /Then raise the stop on the rest\./);
  assert.equal(lines(orderTicket(pos({ action: 'TRIM', rule: 'target', order: { qty: 0.366, price: 280, buy: 273.23, R: 13.66 } })))[1], 'SELL 0.183 shares of 0.366 KMI · market order (last $280.00)');
  assert.match(orderTicket(pos({ action: 'TRIM', rule: 'target', order: { qty: 1, price: 40, buy: 34.43, R: 1.72 } })), /You hold 1 share KMI: half is not possible/);
  assert.equal(lines(orderTicket(pos({ action: 'HOLD', rule: 'trail_1r' })))[1], 'MOVE THE STOP on 10 shares KMI up to $36.15');
  assert.equal(lines(orderTicket(pos({ action: 'HOLD', rule: 'trail_be' })))[1], 'MOVE THE STOP on 10 shares KMI up to your entry $34.43');
  assert.equal(orderTicket(pos({ action: 'WATCH', rule: 'near_stop' })), null);
  assert.equal(orderTicket(pos({ order: null })), null);
});

test('option exits are sell-to-close with a limit, never a market order', () => {
  const opt = (o = {}) => ({ type: 'position', ticker: 'AAPL', action: 'SELL', rule: 'option_stop', order: { qty: 2, price: 3.4, buy: 6.85, R: 3.43, option: { underlying: 'AAPL', strike: 350, type: 'CALL', expiration: '2026-12-18' } }, ...o });
  assert.equal(lines(orderTicket(opt()))[1], 'SELL TO CLOSE all 2 contracts AAPL $350.00 call exp 2026-12-18 · limit near $3.40 a share (never a market order on options)');
  const half = orderTicket(opt({ action: 'TRIM', rule: 'option_target_1', order: { ...opt().order, price: 10.3 } }));
  assert.match(half, /SELL TO CLOSE 1 contract of 2 AAPL \$350\.00 call exp 2026-12-18 · limit near \$10\.30/);
  assert.match(half, /Then raise the stop on the rest to your entry \$6\.85\./);
  assert.match(orderTicket(opt({ action: 'TRIM', rule: 'option_target_2' })), /SELL TO CLOSE all 2 contracts/);
});

test('account numbers from a browser are kept only when sane', () => {
  assert.deepEqual(cleanAccount({ capital: '5000', riskPct: '0.5', fractional: false }), { capital: 5000, riskPct: 0.5, fractional: false });
  assert.equal(cleanAccount({ capital: 5, riskPct: 1 }), null);
  assert.equal(cleanAccount({ capital: 5000, riskPct: 50 }), null);
  assert.equal(cleanAccount('x'), null);
  assert.match(orderTicket(buy(), { capital: -1 }), new RegExp(`Sized for a \\$1,000 account risking ${DEFAULT_ACCOUNT.riskPct}%`), 'nonsense falls back to the defaults');
});

test('the engine hands the ticket what it needs: a buy alert its plan, a position alert its order', () => {
  useStore(memoryStore({ 'sd-alerts-seen-v1': { __init: 1 } }));
  const row = { t: 'KMI', p: 34.43, c: 1.2, sc: 92, su: 'BREAKOUT', rs: 13.4, r20: 9, a50: true, a200: true, rsi2: 70, ma5: 34, atr: 2.5, vr: 1.4, stop: 32.71, tgt: 38.73, cls: 'stock' };
  const [a] = evaluate(['KMI'], { scan: { KMI: row }, news: {}, gate: { vix: 17, spyAbove50: true, macroLevel: 'clear' }, next: { KMI: { date: '2027-03-01', daysAway: 60 } } }, DEFAULT_SETTINGS).filter((x) => x.type === 'entry');
  assert.deepEqual({ entry: a.plan.entry, stop: a.plan.stop, target: a.plan.target }, { entry: 34.43, stop: 32.71, target: 38.73 }, 'the plan reaches the alert (the paper broker needs it too)');
  const m = fmtAlert(a, { capital: 10000, riskPct: 1, fractional: false });
  assert.match(m.text, /time stop\.[\s\S]*\n\n#RobinhoodAlert · you place it\nBUY 58 shares KMI · limit \$34\.43\n[\s\S]*\nhttps:\/\/signal-desk-virid\.vercel\.app\/swing\n— Signal Desk$/);

  useStore(memoryStore({}));
  const pos = { id: 'p1', ticker: 'KMI', qty: 10, buyPrice: 34.43, buyDate: '2026-11-02', stop: 32.71, assetClass: 'stock' };
  const [s] = evaluatePositions([pos], { p1: { price: 32.0 } }, DEFAULT_SETTINGS);
  assert.equal(s.action, 'SELL'); assert.equal(s.order.qty, 10); assert.equal(s.order.price, 32.0);
  assert.match(fmtAlert(s).text, /#RobinhoodAlert · you place it\nSELL all 10 shares KMI · market order \(last \$32\.00\)/);
  assert.doesNotMatch(fmtAlert({ type: 'news', title: 'x', body: 'y' }).text, /RobinhoodAlert/, 'news carries no ticket');
});

test('the Swing tab size and risk travel with the sync', async () => {
  const storage = (o) => ({ getItem: (k) => (k in o ? o[k] : null) });
  assert.deepEqual(swingAccount(storage({})), { capital: 1000, riskPct: 1, fractional: true });
  assert.deepEqual(swingAccount(storage({ 'sd-swing-capital': '5000', 'sd-swing-risk': '0.5', 'sd-swing-fractional': '0' })), { capital: 5000, riskPct: 0.5, fractional: false });
  let sent = null;
  await syncWatchToServer({ storage: storage({ 'sd-sync-key-v1': 'k1', 'sd-swing-capital': '2500' }), fetchFn: async (_u, init) => { sent = JSON.parse(init.body); return { ok: true }; }, deviceSyncOn: () => false });
  assert.deepEqual(sent.account, { capital: 2500, riskPct: 1, fractional: true });
});

const rec = (o = {}) => ({ underlying: 'KMI', underlyingPrice: 34.43, direction: 'CALL', horizon: 'short', strike: 35, expiration: '2026-12-18', dte: 24, mid: 1.25, bid: 1.2, ask: 1.3, spreadPct: 7.7, openInterest: 900, stopPremium: 0.63, exitTargets: [{ pct: 50, premium: 1.88 }, { pct: 100, premium: 2.5 }], score: 80, ...o });

test('the call beside a buy: the best short-dated call for that stock, labelled untested, premium fully at risk', () => {
  const recs = [rec({ horizon: 'long', dte: 200, expiration: '2027-06-18' }), rec({ underlying: 'DIS' }), rec({ dte: 16, strike: 37, mid: 0.11 }), rec({ strike: 38 }), rec(), rec({ strike: 36 })];
  const c = pickCall(recs, 'KMI');
  assert.deepEqual({ strike: c.strike, expiration: c.expiration, mid: c.mid, stop: c.stopPremium, t1: c.target1, t2: c.target2 }, { strike: 35, expiration: '2026-12-18', mid: 1.25, stop: 0.63, t1: 1.88, t2: 2.5 }, 'the first that fits: long-dated, other tickers, under 21 days and strikes over 5% away are passed over');
  assert.equal(pickCall(recs, 'AAPL'), null); assert.equal(pickCall(null, 'KMI'), null);
  assert.equal(pickCall([rec({ direction: 'PUT' })], 'KMI'), null, 'a buy alert never suggests a put');

  const t = orderTicket(buy({ call: c }), { capital: 20000, riskPct: 1, fractional: false });
  const block = t.split('\n\n')[1].split('\n');
  assert.match(block[0], /^Or a call instead of the shares\. Untested: in a 93-trade sample, calls bought on these signals showed no edge\.$/);
  assert.equal(block[1], 'BUY TO OPEN 1 contract KMI $35.00 call exp 2026-12-18 (24 days) · limit near $1.25 a share (bid $1.20, ask $1.30)');
  assert.equal(block[2], "That is about $125 of premium, within this account's $200 a trade. All of it can be lost.");
  assert.equal(block[3], 'Sell if the premium closes at or under $0.63; sell half at $1.88, the rest at $2.50; never hold inside 7 days of expiry.');
  assert.match(orderTicket(buy({ call: c }), { capital: 1000, riskPct: 1, fractional: true }), /One contract is about \$125, more than this account's \$10\.00 a trade\. All of it can be lost\./);
  assert.match(orderTicket(buy({ call: c }), { capital: 100000, riskPct: 1, fractional: true }), /BUY TO OPEN 8 contracts KMI/);
  assert.doesNotMatch(orderTicket(buy()), /call instead/, 'no chain, no call lines');
});

test('the runner asks the Options endpoint once for the tickers that fired, and survives it failing', async () => {
  const fired = [buy(), buy({ ticker: 'DIS' }), { type: 'news', ticker: 'KMI' }, { type: 'position', ticker: 'KMI', order: { qty: 1 } }];
  let url = null;
  const n = await attachCalls(fired, { base: 'https://app.example', fetchFn: async (u) => { url = u; return { ok: true, json: async () => ({ recommendations: [rec()] }) }; } });
  assert.equal(n, 1); assert.equal(fired[0].call.strike, 35); assert.equal(fired[1].call, undefined, 'no chain for DIS: share ticket only');
  assert.equal(url, 'https://app.example/api/options?tickers=KMI%2CDIS&directions=KMI%3ACALL%2CDIS%3ACALL&perTicker=10&limit=40');
  assert.equal(fired[2].call, undefined); assert.equal(fired[3].call, undefined);
  const again = [buy()];
  assert.equal(await attachCalls(again, { base: 'x', fetchFn: async () => { throw new Error('down'); } }), 0); assert.equal(again[0].call, undefined);
  assert.equal(await attachCalls([{ type: 'news' }], { base: 'x', fetchFn: async () => { throw new Error('must not be called'); } }), 0);
});
