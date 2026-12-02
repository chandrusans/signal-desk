import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderTicket, cleanAccount, DEFAULT_ACCOUNT, TICKET_TAG } from '../ticket.js';
import { evaluate, evaluatePositions, useStore, memoryStore, DEFAULT_SETTINGS, swingAccount, syncWatchToServer } from '../alerts.js';
import { fmtAlert } from '../api/notify.js';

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
