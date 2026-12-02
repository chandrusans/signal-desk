import { test, expect } from '@playwright/test';
import { mockApi, watchErrors, answerDialog } from './fixtures.mjs';

const stored = (page, key) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) || 'null'), key);

test('Today → Track → Dashboard → Close → journal', async ({ page }) => {
  const errors = watchErrors(page);
  await mockApi(page);
  await page.goto('/today');
  await expect(page.locator('#light-title')).toHaveText('Clear to trade at full size.');
  const kmi = page.locator('.pick', { hasText: 'KMI' });
  await expect(kmi).toContainText('Breaking out');
  await expect(page.locator('.pick', { hasText: 'DIS' })).toContainText('Pulling back');
  await expect(page.locator('.pick', { hasText: 'MSFT' })).toHaveCount(0);

  await kmi.getByRole('button', { name: /track/i }).click();
  expect(await answerDialog(page)).toContain('How many shares');
  await expect(kmi.getByRole('button', { name: /tracked/i })).toBeVisible();
  const book = await stored(page, 'sd-portfolio-v1');
  expect(book).toHaveLength(1);
  expect(book[0]).toMatchObject({ ticker: 'KMI', stop: 32.71, target: 38.73, assetClass: 'stock' });
  await expect(page.locator('.risk-box')).toContainText('positions 1/6');

  await page.goto('/dashboard');
  const card = page.locator('.pos-card', { hasText: 'KMI' });
  await expect(card).toContainText('Stop $32.71');
  await expect(card).toContainText(/HOLD|WATCH/);
  await card.getByRole('button', { name: 'Close' }).click();
  expect(await answerDialog(page, '36.00')).toContain('Exit price');
  await expect(page.locator('.pos-card')).toHaveCount(0);
  const journal = await stored(page, 'sd-journal-v1');
  expect(journal).toHaveLength(1);
  expect(journal[0]).toMatchObject({ ticker: 'KMI', exitPrice: 36 });
  expect(journal[0].r).toBeGreaterThan(0.8);                     // (36 − 34.43) / (34.43 − 32.71)
  expect(await stored(page, 'sd-portfolio-v1')).toEqual([]);
  expect(errors, errors.join('\n')).toEqual([]);
});

test('one market gate: index under its 50-day closes stock buys on Today, Swing and Stocks alike', async ({ page }) => {
  await mockApi(page, { indexDown: true });
  await page.goto('/today');
  await expect(page.locator('#light-title')).toHaveText('No new stock buys today.');
  await expect(page.locator('.pick', { hasText: 'Stock' })).toHaveCount(0);
  await expect(page.locator('.avoid-list')).toContainText('held back by the market gate');
  await page.goto('/swing');
  await expect(page.locator('#light-title')).toHaveText('No new buys today.');
  await expect(page.locator('#light-why')).toContainText('S&P 500 BELOW its 50-day');
  await expect(page.locator('[data-buy]')).toHaveCount(0);
  await page.goto('/');
  await expect(page.locator('.verdict-pill').first()).toBeVisible();
  await expect(page.locator('.verdict-pill.verdict-BUY')).toHaveCount(0);
});

test('elevated volatility: pullbacks only, on Today as on Swing', async ({ page }) => {
  await mockApi(page, { vix: 22 });
  await page.goto('/today');
  await expect(page.locator('#light-title')).toContainText('50% of normal size');
  await expect(page.locator('.pick', { hasText: 'DIS' })).toBeVisible();
  await expect(page.locator('.pick', { hasText: 'KMI' })).toHaveCount(0);
});

test('Swing: add to the watchlist → buy signal → paper buy → paper sell → scorecard; the list is shared with Alerts', async ({ page }) => {
  const errors = watchErrors(page);
  await mockApi(page);
  await page.goto('/swing');
  await expect(page.locator('#light-title')).toHaveText('Clear to buy at full size.');
  await page.locator('#sw-add').fill('kmi');
  await page.locator('#sw-add').press('Enter');
  const card = page.locator('#list .sw', { hasText: 'KMI' });
  await expect(card).toContainText('Buy signal');
  await expect(card).toContainText('Grade A');
  await expect(card).not.toContainText('no next-earnings date');
  await card.locator('[data-buy="KMI"]').click();
  await answerDialog(page);                                         // confirm (and price, if asked)
  if (await page.locator('dialog[open]').count()) await answerDialog(page);
  const open = page.locator('#book .sw', { hasText: 'KMI' });
  await expect(open).toContainText('Breakout');
  await expect(page.locator('#acct')).toContainText('1 of 6');
  const pos = (await stored(page, 'sd-swing-book-v1'))[0];
  expect(pos).toMatchObject({ ticker: 'KMI', strategy: 'breakout', book: 'swing' });
  expect(pos.qty * pos.buyPrice).toBeLessThanOrEqual(250.01);      // 25% of the $1,000 account
  expect(pos.qty * (pos.buyPrice - pos.stop)).toBeLessThanOrEqual(10.01);   // 1% risk

  await open.locator('[data-sell]').click();
  await answerDialog(page, '36.15');
  await expect(page.locator('#book')).toContainText('No paper trades yet');
  await expect(page.locator('#score')).toContainText('KMI');
  const j = await stored(page, 'sd-swing-journal-v1');
  expect(j).toHaveLength(1);
  expect(j[0].r).toBeCloseTo(1, 0);
  expect(errors, errors.join('\n')).toEqual([]);

  await page.goto('/alerts');
  await expect(page.locator('#watch')).toContainText('KMI');
});

test('earnings inside five days: the Swing card says avoid and offers no buy', async ({ page }) => {
  await mockApi(page, { earningsDays: 3 });
  await page.addInitScript(() => localStorage.setItem('sd-alerts-watch-v1', JSON.stringify(['KMI'])));
  await page.goto('/swing');
  const card = page.locator('#list .sw', { hasText: 'KMI' });
  await expect(card.locator('.pill')).toHaveText('Avoid');
  await expect(card).toContainText('Earnings in 3 days');
  await expect(card.locator('[data-buy]')).toHaveCount(0);
});

test('economic calendar unreadable: the Swing light says so instead of "no release ahead"', async ({ page }) => {
  await mockApi(page, { macro: 'unavailable' });
  await page.goto('/swing');
  await expect(page.locator('#light-title')).toContainText('economic calendar is unavailable');
  await expect(page.locator('#light-why')).toContainText('UNAVAILABLE');
});

test('the ten-year replay is on the Swing page with its chart and honest headline', async ({ page }) => {
  await mockApi(page);
  await page.goto('/swing');
  await expect(page.locator('.rp-verdict')).toContainText('Holding the S&P 500');
  await expect(page.locator('#replay svg path')).toHaveCount(2);
  await page.locator('#replay .hit').hover({ position: { x: 200, y: 60 } });
  await expect(page.locator('.rp-tip')).toContainText('S&P 500');
});

test('sync: set up on one device, join on another, and the data arrives', async ({ browser }) => {
  const PASS = `e2e-${Date.now()}-passphrase`;
  const A = await browser.newContext(), B = await browser.newContext();
  const a = await A.newPage(), b = await B.newPage();
  await mockApi(a); await mockApi(b);
  await a.addInitScript(() => { if (!localStorage.getItem('sd-portfolio-v1')) localStorage.setItem('sd-portfolio-v1', JSON.stringify([{ id: 'DIS-e2e', ticker: 'DIS', qty: 3, buyPrice: 118, buyDate: '2026-11-18', stop: 112, assetClass: 'stock' }])); });
  await a.goto('/dashboard');
  await expect(a.locator('#sync-state')).toHaveText('Off');
  await a.locator('#sync-setup').click();
  await answerDialog(a, PASS); await answerDialog(a, PASS);
  const codeBox = a.locator('dialog[open] textarea, dialog[open] input').first();
  await expect(codeBox).toHaveValue(/^[A-Z2-9]{4}(-[A-Z2-9]{4}){4}$/);
  const code = await codeBox.inputValue();
  await a.locator('dialog[open] button.ok').click();
  await expect(a.locator('#sync-state')).toHaveText('On');

  await b.goto('/dashboard');
  await expect(b.locator('.pos-card')).toHaveCount(0);
  await b.locator('#sync-join').click();
  await answerDialog(b, code); await answerDialog(b, 'not-the-passphrase');
  expect(await answerDialog(b)).toContain('Wrong passphrase');
  await b.locator('#sync-join').click();
  await answerDialog(b, code.toLowerCase()); await answerDialog(b, PASS);
  await expect(b.locator('.pos-card', { hasText: 'DIS' })).toBeVisible();
  await expect(b.locator('#sync-state')).toHaveText('On');

  // a change on B reaches A the next time A opens a page
  await b.evaluate(() => localStorage.setItem('sd-capital', '4321'));
  await b.locator('#sync-now').click();
  await expect(b.locator('#sync-state')).toHaveText('In step');
  await a.reload();
  // A pulls the change and reloads itself once; a read that lands mid-reload is simply retried.
  await expect.poll(() => a.evaluate(() => localStorage.getItem('sd-capital')).catch(() => null)).toBe('4321');
  await expect(a.locator('#sync-state')).toHaveText('On');

  await a.locator('#sync-wipe').click(); await answerDialog(a);
  await expect(a.locator('#sync-state')).toHaveText('Off');
  await A.close(); await B.close();
});

test('Alerts: the push panel offers to turn push on, and explains installing first on an iPhone in Safari', async ({ page, browser }) => {
  const errors = watchErrors(page);
  await mockApi(page);
  await page.goto('/alerts');
  await expect(page.locator('#wp-st')).toHaveText(/notifications are blocked/);      // a fresh headless browser blocks them: the panel says so
  // a browser that has not been asked yet (headless always reports "denied", so say "default" for it)
  await page.addInitScript(() => Object.defineProperty(Notification, 'permission', { get: () => 'default' }));
  await page.reload();
  await expect(page.locator('#wp-st')).toHaveText(/push is off on this device/);
  await expect(page.locator('#wp-enable')).toBeVisible();
  expect(errors, errors.join('\n')).toEqual([]);

  // Safari on an iPhone, not installed: there is no PushManager until the app is on the Home Screen
  const ctx = await browser.newContext({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', viewport: { width: 390, height: 844 } });
  const phone = await ctx.newPage();
  await phone.addInitScript(() => { delete window.PushManager; });
  await mockApi(phone);
  await phone.goto('/alerts');
  await expect(phone.locator('#wp-st')).toHaveText(/install the app first/);
  await expect(phone.locator('#wp-note')).toContainText('Add to Home Screen');
  await ctx.close();
});

test('Swing: the paper-broker panel explains itself when the device is not linked, and shows the account when it is', async ({ page }) => {
  await mockApi(page);
  await page.goto('/swing');
  await expect(page.locator('#broker')).toContainText('Not linked to the server yet');

  await page.addInitScript(() => localStorage.setItem('sd-sync-key-v1', 'e2e-key'));
  await page.route('**/api/notify?op=broker', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, configured: true, problem: null, enabled: true,
    account: { equity: 100250, cash: 80000, status: 'ACTIVE' }, positions: [{ symbol: 'KMI', qty: 581, entry: 34.43, price: 34.9, pl: 273.07, mine: true }],
    trades: { KMI: { stop: 32.71, strategy: 'breakout' } }, log: [{ at: Date.now(), kind: 'buy', symbol: 'KMI', text: 'KMI: paper order for 581 shares (breakout), about $20,004, stop $32.71, target $38.73.' }], lastRun: { at: Date.now(), ok: true, note: '1 action' } }) }));
  await page.reload();
  const b = page.locator('#broker');
  await expect(b).toContainText('$100,250');
  await expect(b.locator('table')).toContainText('Breakout');
  await expect(b).toContainText('paper order for 581 shares');
  await expect(b).toContainText('refuses live keys');
  await expect(b.locator('#broker-toggle')).toHaveText('Turn automatic paper trading off');
});

test('Today, index gate shut: "Closest to a buy" lists the held-back setups with what they wait for, and Watch adds one to the shared watchlist', async ({ page }) => {
  const errors = watchErrors(page);
  await mockApi(page, { indexDown: true });
  await page.goto('/today');
  const near = page.locator('#near');
  await expect(near).toContainText('None of these is a buy today');
  await expect(near.locator('.near-row')).toHaveCount(3);                    // KMI and DIS held back, AAPL forming; XOM, JNJ, MSFT are not close
  await expect(near.locator('.near-row').nth(0)).toContainText('KMI');
  await expect(near.locator('.near-row').nth(0)).toContainText('Breakout, score 92');
  await expect(near.locator('.near-shared')).toHaveText('All waiting for the S&P 500 to close back above its 50-day average.');   // said once for the group
  await expect(near.locator('.near-row').nth(2)).toContainText('Waiting for a new 20-day high on rising volume, or a dip to its 10-day average.');
  await expect(near.locator('.near-row').nth(1)).toContainText('DIS');
  await expect(near.locator('.near-row').nth(2)).toContainText('AAPL');
  await expect(near).toContainText('Uptrend forming, no entry yet');
  await expect(page.locator('#picks .pick', { hasText: 'KMI' })).toHaveCount(0);    // not offered as a buy
  await expect(page.locator('#near-sub')).toContainText('showing 3 of 3');

  const dis = near.locator('.near-row', { hasText: 'DIS' });
  await dis.getByRole('button', { name: '+ Watch' }).click();
  await expect(near.locator('.near-row', { hasText: 'DIS' }).getByRole('button')).toHaveText('✓ Watching');
  await expect(near.locator('.near-row', { hasText: 'DIS' }).getByRole('button')).toBeDisabled();
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('sd-alerts-watch-v1')))).toContain('DIS');
  await page.goto('/swing');
  await expect(page.locator('body')).toContainText('DIS');                   // the Swing tab lists the same watchlist
  expect(errors).toEqual([]);
});

test('Today, market open: the buys are cards, and "Closest to a buy" keeps only what is not yet a buy', async ({ page }) => {
  await mockApi(page);
  await page.goto('/today');
  await expect(page.locator('#picks .pick', { hasText: 'KMI' })).toHaveCount(1);
  const near = page.locator('#near');
  await expect(near.locator('.near-row')).toHaveCount(1);
  await expect(near.locator('.near-row')).toContainText('AAPL');
  await expect(near).not.toContainText('KMI');
  await expect(near).not.toContainText('held back');
});

test('Dashboard: the link in an order ticket fills in the position; nothing is added until confirmed', async ({ page }) => {
  const errors = watchErrors(page);
  await mockApi(page);
  await page.goto('/dashboard?r=1&t=KMI&q=58&p=34.43&s=32.71&g=38.73&st=breakout&ts=15');
  const card = page.locator('#record-card');
  await expect(card).toBeVisible();
  await expect(card.locator('#record-what')).toHaveText('KMI · breakout · stop $32.71 · target $38.73');
  await expect(card.locator('#record-qty')).toHaveValue('58');
  await expect(card.locator('#record-price')).toHaveValue('34.43');
  expect(await stored(page, 'sd-portfolio-v1')).toBeNull();                         // not added yet
  await card.locator('#record-qty').fill('50');
  await card.locator('#record-price').fill('34.6');
  await card.getByRole('button', { name: 'Add to my positions' }).click();
  await answerDialog(page);
  await expect(card).toBeHidden();
  const book = await stored(page, 'sd-portfolio-v1');
  expect(book).toHaveLength(1);
  expect(book[0]).toMatchObject({ ticker: 'KMI', qty: 50, buyPrice: 34.6, stop: 32.71, target: 38.73, strategy: 'breakout', timeStopDays: 15, assetClass: 'stock' });
  expect(new URL(page.url()).search).toBe('');                                       // a reload does not offer it twice

  // a call, and "I did not place it"
  await page.goto('/dashboard?r=1&t=AAPL&o=C&k=355&x=2027-01-15&q=1&p=7.2&s=3.6&g=10.8');
  await expect(card.locator('#record-what')).toHaveText('AAPL $355.00 call exp 2027-01-15 · stop $3.60 · target $10.80');
  await expect(card.locator('#record-qty-label')).toHaveText('Contracts');
  await card.getByRole('button', { name: 'I did not place it' }).click();
  await expect(card).toBeHidden();
  expect(await stored(page, 'sd-portfolio-v1')).toHaveLength(1);

  // a broken link says so and adds nothing
  await page.goto('/dashboard?r=1&t=KMI&q=5&p=10&s=11');
  await expect(card.locator('#record-note')).toHaveText('The stop in the link is not below the price.');
  expect(await stored(page, 'sd-portfolio-v1')).toHaveLength(1);
  expect(errors).toEqual([]);
});

test('Options: the suggested-call record says when it is empty, and shows results with a small-sample warning', async ({ page }) => {
  const errors = watchErrors(page);
  await mockApi(page);
  await page.goto('/options');
  await expect(page.locator('#scorecard')).toContainText('No call has been suggested yet.');
  await expect(page.locator('#score-aside')).toHaveText('nothing suggested yet');

  await mockApi(page, { scorecard: { ok: true, summary: { suggested: 3, open: 1, closed: 2, wins: 1, avgPct: 23.1, bestPct: 103.8, worstPct: -57.7, per100: 46, openAvgPct: 3.8, since: '2026-12-03' }, line: 'x',
    calls: [{ t: 'JNJ', date: '2026-12-08', strike: 150, exp: '2027-01-15', paid: 1.3, open: true, halved: false, retPct: 3.8 }, { t: 'DIS', date: '2026-12-04', strike: 110, exp: '2026-12-31', paid: 1.3, open: false, why: '+100% target', closedOn: '2026-12-08', retPct: 103.8 }, { t: 'KMI', date: '2026-12-03', strike: 35, exp: '2026-12-31', paid: 1.3, open: false, why: 'stop: premium halved', closedOn: '2026-12-07', retPct: -57.7 }] } });
  await page.reload();
  const sc = page.locator('#scorecard');
  await expect(page.locator('#score-aside')).toHaveText('3 suggested since 2026-12-03');
  await expect(sc.locator('.score-cell', { hasText: 'Made money' })).toContainText('1 of 2');
  await expect(sc.locator('.score-cell', { hasText: 'Average' })).toContainText('+23.1%');
  await expect(sc).toContainText('Only 2 closed so far.');
  await expect(sc.locator('table.score tbody tr')).toHaveCount(3);
  await expect(sc.locator('table.score tbody tr').nth(2)).toContainText('stop: premium halved · 2026-12-07');
  expect(errors).toEqual([]);
});
