// Signal Desk — alert engine (browser module).
//
// Turns live data into the seven alert types a trader is told to watch, with
// one rule each, written down here so every alert can be explained by
// pointing at the line that fired it:
//
//   big_move    |day change| >= min(8% equities / 12% coins, max(2 x ATR%, 4%)), or 3x average
//               volume with |day change| >= 2%. ATR-relative so a 4% day is
//               news for Coca-Cola and noise for a small cap — but capped at
//               8%, because validation against a real session showed the
//               five largest movers (MRNA -17.6% on a 10% ATR, LRCX -11.8%
//               on 6.7%) all slipping under a pure 2xATR bar. An 8% day is a
//               big move for anything in the S&P 500, whatever its history.
//   news        a headline not seen before with |sentiment| >= 0.5, or any
//               headline tagged earnings / deal / lawsuit.
//   earnings    the last report landed inside 3 days: BEAT or MISS with the
//               surprise %. (The pre-earnings gate is a separate thing.)
//   rating      a named firm UPGRADED, DOWNGRADED or INITIATED coverage, or
//               moved its price target >= 5% (per-firm events from the
//               stockanalysis.com ratings page, dated to the day). Secondary:
//               the NASDAQ consensus moved since the prior monthly snapshot.
//   insider     a Form 4 open-market BUY or SELL not seen before, by an
//               officer or director, worth >= $100k.
//   deal        a new headline tagged deal or lawsuit.
//   sentiment   headline sentiment flipped sign vs the prior window with a
//               gap >= 0.4 — server-side when enough headlines exist, else
//               against yesterday's stored average on this device.
//
// State lives in localStorage: what has been seen (so nothing fires twice),
// daily sentiment snapshots, the alert history, and the user's settings.
// Notifications use the browser Notification API via the service worker, so
// they show while the Alerts tab is open anywhere in the browser, including
// in the background. True push with the browser closed needs a subscription
// store on a server, which this app does not have; that limit is stated on
// the page rather than papered over.

import { positionVerdict, alertKey, classOf } from './exits.js';
import { analyze, regime, cryptoRegime } from './analyze.js';
import { signalFor, applySpyTrend, STRATEGIES } from './strategies.js';

const LS = {
  seen: 'sd-alerts-seen-v1',
  history: 'sd-alerts-history-v1',
  sent: 'sd-alerts-sentiment-v1',
  settings: 'sd-alerts-settings-v1',
  watch: 'sd-alerts-watch-v1',
  swingWatch: 'sd-swing-watch-v1',   // retired: the Swing list used to be separate; folded into `watch` on first read
  coins: 'sd-coins-v1',              // last known crypto symbols, so a list can be split into stocks and coins without a fetch
  swingBook: 'sd-swing-book-v1',     // the Swing tab's paper positions — exit alerts are raised for these too
};
const MAX_HISTORY = 400;
const MAX_SEEN = 3000;

// Storage is pluggable so the SAME engine runs in the browser (localStorage)
// and on the server (a JSON object persisted by /api/notify). Keys are
// identical in both places, so a device and the server can even share state.
let store = {
  get: (k) => { try { if (typeof localStorage === 'undefined') return null; return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set: (k, v) => { try { if (typeof localStorage !== 'undefined') localStorage.setItem(k, JSON.stringify(v)); } catch { /* quota or private mode */ } },
};
export function useStore(s) { store = s; }
export function memoryStore(obj = {}) { return { get: (k) => (k in obj ? obj[k] : null), set: (k, v) => { obj[k] = v; }, data: obj }; }
const load = (k, d) => { const v = store.get(k); return v == null ? d : v; };
const save = (k, v) => store.set(k, v);

export const TYPES = {
  entry:     { label: 'Buy signal',       icon: '🟢' },
  big_move:  { label: 'Big price move',   icon: '📈' },
  news:      { label: 'Breaking news',    icon: '📰' },
  earnings:  { label: 'Earnings report',  icon: '📄' },
  rating:    { label: 'Analyst rating',   icon: '★' },
  insider:   { label: 'Insider trade',    icon: '👤' },
  deal:      { label: 'Deal or lawsuit',  icon: '⚖' },
  sentiment: { label: 'Sentiment shift',  icon: '👥' },
  position:  { label: 'Your position',    icon: '💼' },
};

export const DEFAULT_SETTINGS = { enabled: Object.fromEntries(Object.keys(TYPES).map((k) => [k, true])), notify: false, minInsiderValue: 100000, minInsiderSell: 1000000,
  digest: true };   // phone: buy and sell alerts at once, the rest in one message after the close (daily.js)

export function getSettings() { return { ...DEFAULT_SETTINGS, ...load(LS.settings, {}), enabled: { ...DEFAULT_SETTINGS.enabled, ...(load(LS.settings, {}).enabled || {}) } }; }
export function setSettings(s) { save(LS.settings, s); }
export function getWatch() { mergeOldSwingList(); return load(LS.watch, null); }
export function setWatch(list) { save(LS.watch, [...new Set(list.map((t) => String(t).toUpperCase().trim()).filter(Boolean))]); }
export function getHistory() { return load(LS.history, []); }
// ONE WATCHLIST. The Alerts tab and the Swing tab used to keep a list each; now there is one
// (LS.watch). The Swing tab works with the stocks on it, the Alerts tab with all of it, coins
// included. An old separate Swing list is merged in the first time either is read.
const TICKER = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const DEFAULT_COINS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'BCH', 'DOT', 'MATIC', 'POL', 'SHIB', 'UNI', 'ATOM', 'XLM', 'NEAR', 'APT', 'ARB', 'OP', 'SUI', 'PEPE', 'BNB', 'TRX', 'TON', 'HBAR', 'ICP', 'FIL', 'ETC', 'AAVE', 'RENDER', 'INJ', 'SEI', 'TIA', 'WIF', 'BONK'];
const knownCoins = () => { const c = load(LS.coins, null); return new Set(Array.isArray(c) && c.length ? c : DEFAULT_COINS); };
function mergeOldSwingList() {
  const old = load(LS.swingWatch, null);
  if (!Array.isArray(old) || !old.length) return;
  save(LS.watch, [...new Set([...(load(LS.watch, null) || []), ...old.filter((t) => TICKER.test(t))])]);
  save(LS.swingWatch, []);
}
/** The stocks on the one watchlist: what the Swing tab lists and sizes. */
export function getSwingWatch() {
  mergeOldSwingList();
  const coins = knownCoins();
  return (load(LS.watch, null) || []).filter((t) => TICKER.test(t) && !coins.has(t)).slice(0, 30);
}
/** Replace the stock part of the watchlist; coins on it are left as they are. */
export function setSwingWatch(list) {
  mergeOldSwingList();
  const coins = knownCoins();
  const stocks = [...new Set((list || []).map((t) => String(t).toUpperCase().trim()).filter((t) => TICKER.test(t) && !coins.has(t)))].slice(0, 30);
  save(LS.watch, [...stocks, ...(load(LS.watch, null) || []).filter((t) => coins.has(t))]);
}
export function getSwingBook() { const b = load(LS.swingBook, []); return Array.isArray(b) ? b.filter((p) => p && p.ticker && p.qty > 0 && p.buyPrice > 0) : []; }
export function setSwingBook(book) { save(LS.swingBook, (book || []).slice(0, 40)); }
/** Everything the alert engine should watch: the watchlist plus whatever the paper book holds. */
export function watchUnion(watch = getWatch() || []) { return [...new Set([...(watch || []), ...getSwingWatch(), ...getSwingBook().map((p) => p.ticker)])]; }
export function bookUnion(portfolio = []) { return [...(portfolio || []), ...getSwingBook()]; }
/**
 * Send the watchlist (and positions) to the alert server, so phone alerts follow a change made on
 * any page. Does nothing unless this device is linked (the Alerts tab did that), and nothing on a
 * device that only joined an existing link, unless device sync makes its lists the shared ones.
 * @returns true when something was sent
 */
/** The Swing tab's account numbers, as an order ticket needs them (ticket.js). */
export function swingAccount(storage = globalThis.localStorage) {
  const num = (k, d) => { try { const v = parseFloat(storage.getItem(k)); return v > 0 ? v : d; } catch { return d; } };
  let fractional = true; try { fractional = storage.getItem('sd-swing-fractional') !== '0'; } catch { /* default */ }
  return { capital: num('sd-swing-capital', 1000), riskPct: num('sd-swing-risk', 1), fractional };
}
export async function syncWatchToServer({ storage = globalThis.localStorage, fetchFn = (...a) => globalThis.fetch(...a), deviceSyncOn = () => !!(globalThis.window?.sdSync && globalThis.window.sdSync.state()) } = {}) {
  let key = ''; try { key = storage.getItem('sd-sync-key-v1') || ''; } catch { /* no storage */ }
  if (!key) return false;
  try { if (storage.getItem('sd-sync-follower') === '1' && !deviceSyncOn()) return false; } catch { /* treat as owner */ }
  let dash = []; try { dash = JSON.parse(storage.getItem('sd-portfolio-v1') || '[]'); } catch { /* empty */ }
  try {
    await fetchFn('/api/notify?op=sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ syncKey: key, watch: watchUnion().slice(0, 30), settings: getSettings(), portfolio: bookUnion(Array.isArray(dash) ? dash : []), account: swingAccount(storage) }) });
    return true;
  } catch { return false; }                                  // the next change retries
}
/** Record alerts built elsewhere (the Swing tab builds its own buy signals) through the same
 *  seen-store and history, so nothing is raised twice across tabs. Returns the new ones. */
export function recordAlerts(alerts) {
  const seen = load(LS.seen, {}); const now = Date.now(); const out = [];
  for (const a of alerts || []) { if (!a || !a.id || seen[a.id]) continue; seen[a.id] = now; out.push({ ts: now, ...a }); }
  if (out.length) { seen.__init = seen.__init || now; save(LS.seen, seen); const hist = load(LS.history, []); hist.unshift(...out); save(LS.history, hist.slice(0, MAX_HISTORY)); }
  return out;
}
/** The one sentence a buy alert carries, built from a signalFor() result. */
export function entryAlert(t, sig, today) {
  const S = STRATEGIES[sig.strategy];
  const stopPct = ((sig.entry - sig.stop) / sig.entry) * 100;
  const px = (x) => (x >= 1000 ? '$' + Math.round(x).toLocaleString('en-US') : '$' + Number(x).toFixed(2));
  return { id: `entry:${t}:${sig.strategy}:${today}`, type: 'entry', ticker: t, severity: 'high', link: '/swing', strategy: sig.strategy,
    plan: { entry: sig.entry, stop: sig.stop, target: sig.target, timeStopDays: sig.timeStopDays, sizeMult: sig.sizeMult },   // what a paper order needs
    title: `Buy signal: ${t} — ${S.name.toLowerCase()}`,
    body: `${sig.reason} Entry near ${px(sig.entry)}, stop ${px(sig.stop)} (−${stopPct.toFixed(1)}%)${sig.target ? `, target ${px(sig.target)}` : ', exit on the first close above the 5-day average'}, ${sig.timeStopDays}-session time stop.${sig.caveats[0] ? ' ' + sig.caveats[0] : ''}` };
}
export function clearHistory() { save(LS.history, []); save(LS.seen, {}); }

const pct = (x, d = 1) => `${x >= 0 ? '+' : ''}${Number(x).toFixed(d)}%`;
const money = (x) => '$' + Math.round(x).toLocaleString('en-US');

/**
 * Evaluate one poll's worth of data for a set of tickers and return the NEW
 * alerts. `data` is the raw endpoint output keyed by ticker:
 *   scan: { t, p, c, atr, vr, ... }          from /api/scan rows
 *   news: { items:[{title,ts,sentiment,category,link}], avgSentiment, shift }
 *   earnings, analyst, insider                from /api/intel results
 */
export function evaluate(tickers, data, settings = getSettings()) {
  const seen = load(LS.seen, {});
  const sentHist = load(LS.sent, {});
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400e3).toISOString().slice(0, 10);
  const now = Date.now();
  // First run on this device: everything that already exists is history, not
  // news. Record it as seen and fire nothing, so alerts mean "since you
  // started watching" rather than "here are 40 old headlines". Big moves and
  // fresh earnings prints are the exception — they are about today.
  const baseline = Object.keys(seen).length === 0 && !seen.__init;
  seen.__init = seen.__init || now;
  const out = [];
  const fire = (type, ticker, id, title, body, meta = {}) => {
    const key = `${type}:${ticker}:${id}`;
    if (seen[key]) return;
    seen[key] = now;                      // recorded even when the type is switched off, so re-enabling never floods old items
    if (!settings.enabled[type]) return;
    if (baseline && type !== 'big_move' && type !== 'earnings' && type !== 'entry') return;   // recorded, not raised
    out.push({ id: key, type, ticker, title, body, ts: now, ...meta });
  };

  for (const t of tickers) {
    const s = data.scan?.[t];
    const n = data.news?.[t];
    const e = data.earnings?.[t];
    const a = data.analyst?.[t];
    const ins = data.insider?.[t];

    // 0. buy signal — a watched stock meets a swing strategy's entry rule with the gates open.
    //    Needs the market gate (VIX, macro) from the slow cycle; without it nothing is raised,
    //    because a "buy" issued blind to the regime is worse than no alert.
    if (s && s.cls !== 'crypto' && data.gate) {
      const sig = signalFor(s, { regime: data.gate.vix != null ? applySpyTrend(regime(data.gate.vix), data.gate.spyAbove50) : null, macroLevel: data.gate.macroLevel || null,
        nextEarnings: data.next ? (t in data.next ? data.next[t] : null) : undefined, lastEarnings: e || null });
      if (sig.action === 'BUY') { const al = entryAlert(t, sig, today); fire('entry', t, `${sig.strategy}:${today}`, al.title, al.body, { severity: 'high', link: '/swing', strategy: sig.strategy, plan: al.plan }); }
    }

    // 1. big move — one alert per ticker per day per direction
    if (s && s.c != null) {
      // Cap: 8% for equities; 12% for coins, where an 8% day is unremarkable for an alt
      const thr = Math.min(s.cls === 'crypto' ? 12 : 8, Math.max(2 * (s.atr || 2), 4));
      const bigVol = (s.vr || 0) >= 3 && Math.abs(s.c) >= 2;
      if (Math.abs(s.c) >= thr || bigVol) {
        fire('big_move', t, `${today}:${s.c >= 0 ? 'up' : 'down'}`,
          `${t} ${s.c >= 0 ? 'up' : 'down'} ${pct(s.c)} today`,
          bigVol && Math.abs(s.c) < thr
            ? `On ${(s.vr).toFixed(1)}x normal volume. Something is being repriced.`
            : `That is more than ${(Math.abs(s.c) / (s.atr || 2)).toFixed(1)}x its usual daily range (ATR ${(s.atr || 0).toFixed(1)}%).`,
          { severity: Math.abs(s.c) >= thr * 1.5 ? 'high' : 'medium', price: s.p, change: s.c });
      }
    }

    // 2. news + 6. deal/lawsuit — per headline, keyed by link or title
    if (n?.items) {
      for (const h of n.items) {
        if (h.primary === false) continue;               // merely mentions the ticker
        const id = h.link || h.title;
        const strong = Math.abs(h.sentiment) >= 0.5;
        if (h.category === 'deal' || h.category === 'lawsuit') {
          fire('deal', t, id, `${t}: ${h.category === 'deal' ? 'deal' : 'legal / regulatory'} headline`, h.title, { link: h.link, sentiment: h.sentiment, severity: h.category === 'lawsuit' ? 'high' : 'medium' });
        } else if (strong || h.category === 'earnings') {
          fire('news', t, id, `${t}: ${h.sentiment >= 0.5 ? 'bullish' : h.sentiment <= -0.5 ? 'bearish' : 'earnings'} headline`, h.title, { link: h.link, sentiment: h.sentiment, severity: strong ? 'medium' : 'low' });
        }
      }
    }

    // 3. earnings result — once per report date
    if (e?.recent && e.result) {
      fire('earnings', t, e.dateReported, `${t} ${e.result === 'BEAT' ? 'beat' : e.result === 'MISS' ? 'missed' : 'met'} estimates`,
        `EPS ${e.eps} vs ${e.estimate} expected (${pct(e.surprisePct, 1)} surprise), reported ${e.dateReported}.`,
        { severity: Math.abs(e.surprisePct || 0) >= 10 ? 'high' : 'medium' });
    }

    // 4a. rating EVENTS — "Apple gets upgraded to Buy": one alert per firm action
    if (a?.events) {
      for (const ev of a.events) {
        if (!ev.isEvent) continue;
        const verb = ev.kind === 'upgrade' ? 'upgraded' : ev.kind === 'downgrade' ? 'downgraded' : ev.kind === 'initiate' || ev.kind === 'assume' || ev.kind === 'resume' ? 'initiated coverage on' : ev.kind === 'target_raised' ? 'raised its target on' : 'cut its target on';
        const tgt = ev.targetFrom && ev.targetTo ? ` (${money(ev.targetFrom)} → ${money(ev.targetTo)}, ${pct(ev.targetChangePct)})` : ev.targetTo ? ` (target ${money(ev.targetTo)})` : '';
        fire('rating', t, ev.id, `${t}: ${ev.firm} ${verb} ${t}${ev.kind.startsWith('target') ? '' : ' — ' + ev.rating}`,
          `${ev.analyst ? ev.analyst + ' at ' : ''}${ev.firm}: ${ev.action} ${ev.rating}${tgt}${ev.upside != null ? `, ${pct(ev.upside)} to target` : ''}. ${ev.date}.`,
          { severity: ev.kind === 'upgrade' || ev.kind === 'downgrade' ? 'high' : 'medium', date: ev.date });
      }
    }
    // 4b. rating CONSENSUS — once per prior-snapshot date (i.e. once a month per ticker)
    if (a?.changed && a.prior) {
      const parts = a.change.map((c) => c.kind === 'consensus' ? `consensus ${c.from} → ${c.to}`
        : c.kind === 'counts' ? `buys ${c.buy >= 0 ? '+' : ''}${c.buy}, sells ${c.sell >= 0 ? '+' : ''}${c.sell}`
        : `mean target ${money(c.from)} → ${money(c.to)} (${pct(c.pct)})`);
      fire('rating', t, a.prior.date, `${t}: analyst consensus moved`, `${parts.join(' · ')} — now ${a.buy}B/${a.hold}H/${a.sell}S of ${a.analysts}, target ${a.target != null ? money(a.target) : '—'}.`,
        { severity: a.change.some((c) => c.kind === 'consensus') ? 'high' : 'medium' });
    }

    // 5. insider — per filing transaction, officers/directors, >= threshold
    if (ins?.trades) {
      for (const tr of ins.trades) {
        if (!tr.insider) continue;
        // Officer SELLS are overwhelmingly scheduled 10b5-1 plans and option
        // exercises being cashed; only a large one is worth a ping. BUYS are
        // rare and discretionary, so the bar is lower.
        if (tr.type === 'BUY' ? tr.value < settings.minInsiderValue : tr.value < (settings.minInsiderSell || 1000000)) continue;
        fire('insider', t, tr.id, `${t}: insider ${tr.type === 'BUY' ? 'bought' : 'sold'} ${money(tr.value)}`,
          `${tr.owner} (${tr.role}) ${tr.type === 'BUY' ? 'bought' : 'sold'} ${tr.shares.toLocaleString()} shares at $${tr.price.toFixed(2)} on ${tr.txnDate}, filed ${tr.filingDate}.`,
          { link: tr.url, severity: tr.type === 'BUY' ? 'high' : 'low' });
      }
    }

    // 7. sentiment shift — server-side when it has enough headlines, else vs yesterday's stored average
    if (n) {
      const h = (sentHist[t] ||= {});
      h[today] = n.avgSentiment ?? 0;
      for (const k of Object.keys(h)) if (k < new Date(now - 10 * 86400e3).toISOString().slice(0, 10)) delete h[k];
      if (n.shift?.flipped) {
        fire('sentiment', t, `${today}:srv`, `${t} sentiment flipped ${n.shift.direction}`, `Headline tone ${n.shift.prior >= 0 ? '+' : ''}${n.shift.prior} → ${n.shift.now >= 0 ? '+' : ''}${n.shift.now} over ${n.shift.n24} headlines in 24h.`, { severity: 'medium' });
      } else if (h[yesterday] != null && (n.count24h || 0) >= 3) {
        const prev = h[yesterday], cur = h[today];
        if (Math.sign(prev) !== Math.sign(cur) && Math.abs(cur - prev) >= 0.4) {
          fire('sentiment', t, `${today}:dev`, `${t} sentiment flipped ${cur > prev ? 'bullish' : 'bearish'}`, `Headline tone ${prev >= 0 ? '+' : ''}${prev} yesterday → ${cur >= 0 ? '+' : ''}${cur} today.`, { severity: 'medium' });
        }
      }
    }
  }

  // persist
  const keys = Object.keys(seen);
  if (keys.length > MAX_SEEN + 1) { keys.sort((x, y) => seen[x] - seen[y]); for (const k of keys.slice(0, keys.length - MAX_SEEN)) delete seen[k]; }
  save(LS.seen, seen);
  save(LS.sent, sentHist);
  if (out.length) {
    const hist = load(LS.history, []);
    hist.unshift(...out);
    save(LS.history, hist.slice(0, MAX_HISTORY));
  }
  out.baseline = baseline;
  return out;
}

/**
 * Position alerts — "when to sell what you hold". Runs the SAME exit rulebook
 * the Dashboard displays (exits.js), so the notification and the card agree.
 * `ctxByPos` maps position id -> { price, analysis, regime, earnings }.
 * SELL/TRIM fire once per rule per day; WATCH and "move your stop" once.
 */
export function evaluatePositions(portfolio, ctxByPos, settings = getSettings()) {
  if (!settings.enabled.position) return Object.assign([], { verdicts: [] });
  const seen = load(LS.seen, {});
  const now = Date.now();
  const out = []; const verdicts = [];
  for (const pos of portfolio) {
    const ctx = ctxByPos[pos.id]; if (!ctx || ctx.price == null) continue;
    const v = positionVerdict(pos, ctx);
    verdicts.push({ pos, v });
    const k = alertKey(pos, v); if (!k) continue;
    const key = `position:${k}`;
    if (seen[key]) continue;
    seen[key] = now;
    const name = pos.label || (pos.isOption ? `${pos.underlying} $${pos.strike} ${pos.optionType || ''}`.trim() : pos.ticker);
    const head = v.action === 'SELL' ? 'SELL' : v.action === 'TRIM' ? 'Take profit / tighten' : v.action === 'WATCH' ? 'Watch' : 'Move your stop';
    out.push({ id: key, type: 'position', ticker: pos.ticker, ts: now, severity: v.severity,
      title: `${head}: ${name}`,
      body: `${v.reason} (${v.gainR >= 0 ? '+' : ''}${v.gainR.toFixed(1)}R, ${v.gainPct >= 0 ? '+' : ''}${v.gainPct.toFixed(1)}%, day ${v.daysHeld})`,
      link: pos.book === 'swing' ? '/swing' : '/dashboard', action: v.action, rule: v.rule,
      // what an order ticket needs (ticket.js): how many, at what price, and the contract if it is an option
      order: { qty: pos.qty, price: v.price, buy: v.buy, R: v.R, ...(pos.isOption ? { option: { underlying: pos.underlying || pos.ticker, strike: pos.strike, type: pos.optionType, expiration: pos.expiration } } : {}) } });
  }
  save(LS.seen, seen);
  if (out.length) { const hist = load(LS.history, []); hist.unshift(...out); save(LS.history, hist.slice(0, MAX_HISTORY)); }
  return Object.assign(out, { verdicts });
}

// ── Data gathering shared by the Alerts page and the server runner ─────────
// `base` is '' in the browser and the deployed origin on the server. `fetchFn`
// lets the server inject a fetch with its own options.
const jget = async (url, fetchFn = fetch) => { const r = await fetchFn(url, { cache: 'no-store' }); if (!r.ok) throw new Error(`${url.split('?')[0]} ${r.status}`); return r.json(); };

// Which watchlist entries are coins. The tradeable-coin universe is cached per
// process; a symbol in it is routed to the crypto scan and crypto news, the
// rest to equities. Filings sources (earnings, analyst, insider) have no
// crypto analogue and are skipped for coins.
let coinSet = null, coinAt = 0;
export async function cryptoSymbols({ base = '', fetchFn = fetch } = {}) {
  if (coinSet && Date.now() - coinAt < 3600e3) return coinSet;
  try { const d = await jget(`${base}/api/crypto?op=universe&limit=100`, fetchFn); coinSet = new Set((d.constituents || []).map((c) => c.symbol)); coinAt = Date.now(); if (coinSet.size) { try { save(LS.coins, [...coinSet]); } catch { /* storage full or absent */ } } }
  catch { coinSet = coinSet || new Set(['BTC', 'ETH', 'SOL', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK', 'DOT', 'LTC']); }
  return coinSet;
}
export function isCoin(t, set) { return set ? set.has(String(t).toUpperCase()) : false; }

/** Market data for a watchlist (equities AND coins). `slow` toggles the filings sources. */
export async function fetchAlertData(tickers, { base = '', slow = true, fetchFn = fetch } = {}) {
  const coins = await cryptoSymbols({ base, fetchFn });
  const all = tickers.slice(0, 40);
  const eq = all.filter((t) => !isCoin(t, coins)).slice(0, 30);
  const cr = all.filter((t) => isCoin(t, coins)).slice(0, 20);
  const q = encodeURIComponent(eq.join(','));
  const qc = encodeURIComponent(cr.join(','));
  const [scanR, newsR, earnR, anaR, insR, cscanR, cnewsR, vixR, macroR, nextR] = await Promise.allSettled([
    eq.length ? jget(`${base}/api/scan?tickers=${q}`, fetchFn) : Promise.resolve({ rows: [] }),
    eq.length ? jget(`${base}/api/news?tickers=${q}`, fetchFn) : Promise.resolve({ news: {} }),
    slow && eq.length ? jget(`${base}/api/intel?op=earnings&tickers=${q}`, fetchFn) : Promise.resolve(null),
    slow && eq.length ? jget(`${base}/api/intel?op=analyst&tickers=${q}`, fetchFn) : Promise.resolve(null),
    slow && eq.length ? jget(`${base}/api/intel?op=insider&tickers=${encodeURIComponent(eq.slice(0, 12).join(','))}&days=30`, fetchFn) : Promise.resolve(null),
    cr.length ? jget(`${base}/api/crypto?op=scan&coins=${qc}`, fetchFn) : Promise.resolve({ rows: [] }),
    cr.length ? jget(`${base}/api/news?crypto=${qc}`, fetchFn) : Promise.resolve({ news: {} }),
    // The market gate and next-report dates for buy signals — slow cycle only, they do not change by the minute
    slow && eq.length ? jget(`${base}/api/quotes?tickers=%5EVIX,SPY&range=3mo`, fetchFn) : Promise.resolve(null),
    slow && eq.length ? jget(`${base}/api/intel?op=macro&hours=96`, fetchFn) : Promise.resolve(null),
    slow && eq.length ? jget(`${base}/api/fundamentals?tickers=${q}`, fetchFn) : Promise.resolve(null),
  ]);
  const scan = {};
  if (scanR.status === 'fulfilled') for (const r of scanR.value.rows || []) scan[r.t] = { ...r, cls: 'stock' };
  if (cscanR.status === 'fulfilled') for (const r of cscanR.value.rows || []) scan[r.t] = { ...r, cls: 'crypto' };
  const news = { ...(newsR.status === 'fulfilled' ? (newsR.value.news || {}) : {}), ...(cnewsR.status === 'fulfilled' ? (cnewsR.value.news || {}) : {}) };
  const out = { scan, news, coins: cr, equities: eq, failed: [scanR, newsR, earnR, anaR, insR, cscanR, cnewsR].filter((x) => x.status === 'rejected').length };
  if (slow) {
    out.earnings = earnR.status === 'fulfilled' ? (earnR.value?.results || {}) : null;
    out.analyst = anaR.status === 'fulfilled' ? (anaR.value?.results || {}) : null;
    out.insider = insR.status === 'fulfilled' ? (insR.value?.results || {}) : null;
    const vix = vixR.status === 'fulfilled' ? vixR.value?.quotes?.['^VIX']?.price ?? null : null;
    const spy = vixR.status === 'fulfilled' ? vixR.value?.quotes?.SPY : null;
    const sc = (spy?.bars || []).map((b) => b.c).slice(-50);
    const spyAbove50 = sc.length === 50 && spy.price != null ? spy.price > sc.reduce((a, b) => a + b, 0) / 50 : null;   // null = not enough bars, gate untouched
    out.gate = vix != null ? { vix, spyAbove50, macroLevel: macroR.status === 'fulfilled' ? macroR.value?.macroRisk?.level || 'unknown' : 'unknown' } : null;
    // ticker -> { date, daysAway } | null. A ticker the feed answered without a date is present as null ("unknown").
    out.next = nextR.status === 'fulfilled' && nextR.value?.fundamentals ? Object.fromEntries(eq.map((t) => [t, nextR.value.fundamentals[t]?.earnings || null])) : null;
  }
  return out;
}

/** Per-position context (price, analysis, regime, earnings) for the exit rulebook. */
export async function fetchPositionContext(pf, { base = '', fetchFn = fetch } = {}) {
  const ctx = {};
  if (!pf.length) return ctx;
  const stocks = [...new Set(pf.filter((x) => ['stock', 'metal'].includes(classOf(x)) || x.isOption).map((x) => (x.isOption ? x.underlying : x.ticker)).filter(Boolean))];
  const coins = [...new Set(pf.filter((x) => classOf(x) === 'crypto').map((x) => x.ticker.toUpperCase()))];
  const occ = pf.filter((x) => x.isOption).map((x) => x.ticker);
  const stockOnly = [...new Set(pf.filter((x) => classOf(x) === 'stock').map((x) => x.ticker))];
  const [qR, cR, oR, eR] = await Promise.allSettled([
    stocks.length ? jget(`${base}/api/quotes?tickers=${encodeURIComponent([...stocks, '^VIX'].join(','))}&range=1y`, fetchFn) : Promise.resolve({ quotes: {} }),
    coins.length ? jget(`${base}/api/crypto?op=bars&coins=${encodeURIComponent([...new Set([...coins, 'BTC'])].join(','))}&days=400`, fetchFn) : Promise.resolve({ bars: {} }),
    occ.length ? jget(`${base}/api/option-quote?occ=${encodeURIComponent(occ.join(','))}`, fetchFn) : Promise.resolve({ quotes: {} }),
    stockOnly.length ? jget(`${base}/api/fundamentals?tickers=${encodeURIComponent(stockOnly.join(','))}`, fetchFn) : Promise.resolve({ fundamentals: {} }),
  ]);
  const quotes = qR.status === 'fulfilled' ? (qR.value.quotes || {}) : {};
  const cbars = cR.status === 'fulfilled' ? (cR.value.bars || {}) : {};
  const oq = oR.status === 'fulfilled' ? (oR.value.quotes || {}) : {};
  const fund = eR.status === 'fulfilled' ? (eR.value.fundamentals || {}) : {};
  const vix = quotes['^VIX']?.price;
  const eqRegime = vix != null ? Object.assign(regime(vix), { vix }) : null;
  const crRegime = cbars.BTC ? cryptoRegime(cbars.BTC) : null;
  for (const pos of pf) {
    const cls = classOf(pos);
    if (cls === 'option') { const q = oq[pos.ticker]; ctx[pos.id] = { price: q?.mid ?? null, underlying: quotes[pos.underlying]?.price ?? null, regime: eqRegime }; continue; }
    if (cls === 'crypto') { const b = cbars[pos.ticker.toUpperCase()]; if (!b?.length) continue; const an = b.length >= 60 ? analyze(b, { assetClass: 'crypto', benchBars: cbars.BTC }) : null; ctx[pos.id] = { price: b[b.length - 1].c, analysis: an && !an.insufficient ? an : null, regime: crRegime }; continue; }
    const q = quotes[pos.ticker]; if (!q?.price) continue;
    const an = q.bars?.length >= 60 ? analyze(q.bars, { assetClass: cls === 'metal' ? 'metal' : 'equity' }) : null;
    ctx[pos.id] = { price: q.price, analysis: an && !an.insufficient ? an : null, regime: eqRegime, earnings: fund[pos.ticker]?.earnings || null };
  }
  return ctx;
}

/** Show browser notifications for new alerts, via the service worker when present. */
export async function notify(alerts) {
  if (!alerts.length || typeof Notification === 'undefined' || Notification.permission !== 'granted') return 0;
  let shown = 0;
  const reg = typeof navigator !== 'undefined' && 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
  for (const a of alerts.slice(0, 5)) {              // never spam — the page has the rest
    const opts = { body: a.body, tag: a.id, icon: '/favicon.svg', data: { url: a.link || '/alerts' } };
    try {
      const icon = (TYPES[a.type] || TYPES.position).icon;
      if (reg?.showNotification) await reg.showNotification(`${icon} ${a.title}`, opts);
      else new Notification(`${icon} ${a.title}`, opts);
      shown++;
    } catch { /* unsupported in this context */ }
  }
  return shown;
}

export async function requestPermission() {
  if (typeof Notification === 'undefined') return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  if (Notification.permission === 'denied') return 'denied';
  return Notification.requestPermission();
}

export async function registerWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try { return await navigator.serviceWorker.register('/sw.js'); } catch { return null; }
}
