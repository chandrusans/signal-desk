import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordShareUrl, recordCallUrl, parseRecord, recordedPosition, occSymbol } from '../record.js';
import { orderTicket } from '../ticket.js';

const B = 'https://app.example';

test('a share link round-trips into a Dashboard position', () => {
  const url = recordShareUrl(B, { ticker: 'KMI', qty: 58, price: 34.43, stop: 32.71, target: 38.73, strategy: 'breakout', timeStopDays: 15 });
  assert.equal(url, 'https://app.example/dashboard?r=1&t=KMI&q=58&p=34.43&s=32.71&g=38.73&st=breakout&ts=15');
  const p = parseRecord(new URL(url).search);
  assert.equal(p.ok, true); assert.equal(p.option, false); assert.equal(p.qty, 58); assert.equal(p.price, 34.43);
  assert.equal(p.summary, 'KMI · breakout · stop $32.71 · target $38.73');
  const r = recordedPosition(p, { qty: 50, price: 34.6, date: '2026-12-03', now: 1 });
  assert.deepEqual(r.pos, { id: 'KMI-1', ticker: 'KMI', assetClass: 'stock', stop: 32.71, initialStop: 32.71, planStop: 32.71, target: 38.73, planTarget: 38.73, strategy: 'breakout', timeStopDays: 15, qty: 50, buyPrice: 34.6, buyDate: '2026-12-03' }, 'the size and price are the ones the person confirmed');
});

test('a call link becomes an option position the exit rules understand', () => {
  const url = recordCallUrl(B, { ticker: 'AAPL', qty: 1, strike: 355, expiration: '2026-12-31', price: 7.2, stop: 3.6, target: 10.8 });
  assert.equal(url, 'https://app.example/dashboard?r=1&t=AAPL&o=C&k=355&x=2026-12-31&q=1&p=7.2&s=3.6&g=10.8');
  const p = parseRecord(new URL(url).search);
  assert.equal(p.option, true); assert.equal(p.name, 'AAPL $355.00 call exp 2026-12-31'); assert.equal(p.unit, 'contracts');
  const { pos } = recordedPosition(p, { qty: 2, price: 7.25, date: '2026-12-03', now: 9 });
  assert.deepEqual(pos, { id: 'AAPL261231C00355000-9', ticker: 'AAPL261231C00355000', underlying: 'AAPL', optionType: 'CALL', strike: 355, expiration: '2026-12-31', isOption: true, multiplier: 100, assetClass: 'option', stop: 3.6, planStop: 3.6, target: 10.8, planTarget: 10.8, qty: 2, buyPrice: 7.25, buyDate: '2026-12-03' });
  assert.equal(occSymbol('VZ', '2027-01-15', 'CALL', 47.5), 'VZ270115C00047500');
  assert.equal(recordedPosition(p, { qty: 1.5, price: 7, date: 'x' }).ok, false, 'no half contracts');
});

test('anything that is not a sane record link is refused, and an ordinary address is ignored', () => {
  assert.equal(parseRecord(''), null); assert.equal(parseRecord('?add=1'), null);
  const bad = (s) => parseRecord(s).ok;
  assert.equal(bad('?r=1&t=<script>&q=1&p=1'), false);
  assert.equal(bad('?r=1&t=KMI&q=0&p=10'), false);
  assert.equal(bad('?r=1&t=KMI&q=5&p=10&s=11'), false, 'stop above price');
  assert.equal(bad('?r=1&t=KMI&q=5&p=10&g=9'), false, 'target below price');
  assert.equal(bad('?r=1&t=KMI&q=5e9&p=10'), false);
  assert.equal(bad('?r=1&t=KMI&o=C&k=35&x=soon&q=1&p=1'), false);
  assert.equal(bad('?r=1&t=KMI&o=P&k=35&x=2026-12-18&q=1&p=1'), false, 'only calls are suggested');
  assert.equal(parseRecord('?r=1&t=kmi&q=5&p=10&st=made-up').draft.strategy, undefined, 'an unknown strategy is dropped, the ticker upper-cased');
  const p = parseRecord('?r=1&t=KMI&q=5&p=10&s=9');
  assert.match(recordedPosition(p, { qty: 5, price: 8.5, date: 'x' }).error, /stop \$9 is not below the price you paid/);
  assert.equal(recordedPosition(p, { qty: 0, price: 10, date: 'x' }).ok, false);
});

test('the buy ticket carries the links', () => {
  const a = { type: 'entry', ticker: 'KMI', strategy: 'breakout', plan: { entry: 34.43, stop: 32.71, target: 38.73, timeStopDays: 15, sizeMult: 1 }, call: { strike: 35, expiration: '2026-12-18', dte: 24, mid: 1.25, bid: 1.2, ask: 1.3, stopPremium: 0.63, target1: 1.88, target2: 2.5 } };
  const t = orderTicket(a, { capital: 20000, riskPct: 1, fractional: false }, { base: B });
  assert.match(t, /Placed it\? Record it in one tap: https:\/\/app\.example\/dashboard\?r=1&t=KMI&q=116&p=34\.43&s=32\.71&g=38\.73&st=breakout&ts=15\n/);
  assert.match(t, /Bought the call\? Record it: https:\/\/app\.example\/dashboard\?r=1&t=KMI&o=C&k=35&x=2026-12-18&q=1&p=1\.25&s=0\.63&g=1\.88$/);
  assert.doesNotMatch(orderTicket(a, { capital: 20000, riskPct: 1, fractional: false }), /Record it/, 'no address known: no link');
  const tooBig = orderTicket({ ...a, ticker: 'AZO', plan: { entry: 3200, stop: 3040, target: 3600, sizeMult: 1 }, call: null }, { capital: 1000, riskPct: 1, fractional: false }, { base: B });
  assert.doesNotMatch(tooBig, /Record it/, 'no size to record when even one share is too much');
});
