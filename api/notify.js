// Vercel serverless: /api/notify?op=sync|run|test|status|pushkey|subscribe|unsubscribe|broker|broker-set
//
// Phone delivery for the Alerts engine. Until now every alert was computed in
// the browser and could only reach a phone while a tab was open. This runs
// the SAME engine (alerts.js + exits.js, unchanged) on the server, on a
// schedule, and sends what fires to WhatsApp / ntfy / Telegram.
//
//   sync    POST  the browser's watchlist, positions, alert settings and
//                 channel details. Stored server-side. First sync mints a
//                 syncKey the browser keeps; later syncs must present it.
//   run     GET   ?key=RUN_KEY — the scheduler's entry point. Loads state,
//                 fetches data from this deployment's own API, evaluates, sends,
//                 persists dedup state. Idempotent: nothing is sent twice.
//   test    POST  { syncKey } — sends a test message to every configured channel.
//   status  GET   ?syncKey= — what is configured, when it last ran, what it sent.
//   pushkey GET   this server's public push key, for a browser to subscribe with.
//   subscribe / unsubscribe  POST { syncKey, subscription | endpoint } — add or remove a device for Web Push.
//   broker / broker-set      POST { syncKey[, enabled] } — the Alpaca PAPER account: status, and the on/off switch
//                            for turning buy alerts into paper orders (see _alpaca.js; paper only).
//
// STORAGE: Vercel Blob (private). One JSON document holds everything. If the
// store is not connected yet (no BLOB_READ_WRITE_TOKEN), every op says so
// plainly instead of pretending.
//
// CHANNELS — whichever has details set:
//   WhatsApp via CallMeBot   phone + apikey (free, unofficial gateway; the user
//                            activates it by messaging the bot once)
//   ntfy.sh                  topic name (free, no account; install the ntfy app)
//   Telegram                 bot token + chat id (free, official)
//   Web Push                 the installed app itself (see _push.js); nothing to type, works with the app closed
//
// SECRETS the user types (CallMeBot key, Telegram token) live only in the
// private blob; they are never echoed back by status.

import { put, get } from '@vercel/blob';
import { cleanSubscription, addDevice, removeDevice, vapidKeys, pushAll } from './_push.js';
import { runBroker, brokerStatus, keyProblem } from './_alpaca.js';
import { evaluate, evaluatePositions, fetchAlertData, fetchPositionContext, entryAlert, useStore, memoryStore, TYPES, DEFAULT_SETTINGS } from '../alerts.js';

import { orderTicket, cleanAccount, pickCall, DEFAULT_ACCOUNT } from '../ticket.js';
import { eveningDue, morningDue, isTradingDay, nyClock, splitInstant, queueDigest, digestLines, summaryLines, morningText } from '../daily.js';
import { addCalls, markCall, callReturn, scoreSummary, scoreLine } from '../scorecard.js';
import { occSymbol } from '../record.js';
import { regime } from '../analyze.js';
import { signalFor, applySpyTrend, nearBuys } from '../strategies.js';
import { positionVerdict } from '../exits.js';
import { gated, authOp, ownFetch } from './_gate.js';
const BLOB_PATH = 'signal-desk/alerts-state.json';
const MAX_PER_RUN = 6;                 // per channel per run; the rest are summarised
const SLOW_MS = 30 * 60 * 1000;        // filings sources every 30 min, like the page

export const config = { maxDuration: 60 };

// ── storage ────────────────────────────────────────────────────────────────
// Two ways Vercel Blob authenticates: the classic BLOB_READ_WRITE_TOKEN, or
// (newer store connections) BLOB_STORE_ID plus the runtime OIDC token the SDK
// exchanges itself. The first deployed version gated on the token alone and
// reported "not connected" against a store that was connected — caught in
// the user's first run.
const hasBlob = () => !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
async function loadState() {
  try {
    const r = await get(BLOB_PATH, { access: 'private' });
    if (!r || r.statusCode === 404 || !r.stream) return {};
    const text = await new Response(r.stream).text();
    return JSON.parse(text || '{}');
  } catch (e) {
    if (String(e?.message || '').includes('not found') || e?.status === 404) return {};
    return {};
  }
}
async function saveState(state) {
  await put(BLOB_PATH, JSON.stringify(state), { access: 'private', addRandomSuffix: false, allowOverwrite: true, contentType: 'application/json' });
}

// ── senders ────────────────────────────────────────────────────────────────
const UA = 'Mozilla/5.0 (compatible; SignalDesk/1.0)';
async function sendCallMeBot(ch, text) {
  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(ch.phone)}&apikey=${encodeURIComponent(ch.apikey)}&text=${encodeURIComponent(text)}`;
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  const body = await r.text();
  // CallMeBot answers 200 with an HTML page; "queued" is success, anything
  // mentioning the apikey or phone is a configuration error worth surfacing.
  const ok = r.ok && /queued|sent/i.test(body);
  return { ok, detail: ok ? 'queued' : body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) };
}
async function sendNtfy(ch, title, text, priority = 'default') {
  const r = await fetch(`https://ntfy.sh/${encodeURIComponent(ch.topic)}`, { method: 'POST', headers: { 'User-Agent': UA, Title: title, Priority: priority, Tags: 'chart_with_upwards_trend' }, body: text });
  return { ok: r.ok, detail: r.ok ? 'published' : `http ${r.status}` };
}
async function sendTelegram(ch, text) {
  const r = await fetch(`https://api.telegram.org/bot${ch.token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: ch.chatId, text, disable_web_page_preview: true }) });
  const d = await r.json().catch(() => ({}));
  return { ok: !!d.ok, detail: d.ok ? 'sent' : (d.description || `http ${r.status}`) };
}
function channelsOf(state, dead = null) {
  const c = state.channels || {};
  const out = [];
  if (state.push?.length && state.vapid?.privateKey) out.push({ name: 'push', send: async (title, text, prio, alert) => {
    const r = await pushAll(state.push, state.vapid, APP_URL, { title, body: alert ? alert.body : text, url: alert?.link, urgent: prio === 'high' });
    if (dead) for (const e of r.dead) dead.add(e);
    return { ok: r.ok, detail: r.ok ? `sent to ${r.sent} device${r.sent === 1 ? '' : 's'}` : 'no device accepted it' };
  } });
  if (c.callmebot?.phone && c.callmebot?.apikey) out.push({ name: 'whatsapp', send: (title, text, prio) => sendCallMeBot(c.callmebot, `${title}\n${text}`) });
  if (c.ntfy?.topic) out.push({ name: 'ntfy', send: (title, text, prio) => sendNtfy(c.ntfy, title, text, prio) });
  if (c.telegram?.token && c.telegram?.chatId) out.push({ name: 'telegram', send: (title, text) => sendTelegram(c.telegram, `${title}\n${text}`) });
  return out;
}
// A buy or exit alert also carries its order ticket (ticket.js): what to type into the broker,
// tagged so the tickets can be found in the chat. Web Push shows the short body only.
export const fmtAlert = (a, account = DEFAULT_ACCOUNT, ticket = orderTicket(a, account, { base: 'https://signal-desk-virid.vercel.app' })) => ({
  title: `${TYPES[a.type]?.icon || '•'} ${a.title}`,
  text: `${a.body}${ticket ? `\n\n${ticket}` : ''}${a.link ? `\n${a.link.startsWith('/') ? 'https://signal-desk-virid.vercel.app' + a.link : a.link}` : ''}\n— Signal Desk`,
  prio: a.severity === 'high' ? 'high' : 'default',
});

/** One free-form message to every channel (the evening message). Push gets the short line. */
async function broadcast(state, title, text, short, link = '/alerts', dead = null) {
  const report = {};
  for (const ch of channelsOf(state, dead)) {
    try { const r = await ch.send(title, text, 'default', { body: short, link }); report[ch.name] = r.ok ? { sent: 1, failed: 0 } : { sent: 0, failed: 1, lastDetail: redact(r.detail) }; }
    catch (e) { report[ch.name] = { sent: 0, failed: 1, lastDetail: redact(e.message) }; }
  }
  return report;
}

async function deliver(state, alerts, dead = null) {
  const chans = channelsOf(state, dead);
  const report = {};
  if (!chans.length || !alerts.length) return report;
  // Highest severity first; cap per run so an unusually busy minute does not flood a phone
  const order = { high: 0, medium: 1, low: 2 };
  const sorted = [...alerts].sort((x, y) => (order[x.severity] ?? 3) - (order[y.severity] ?? 3));
  const head = sorted.slice(0, MAX_PER_RUN), rest = sorted.length - head.length;
  for (const ch of chans) {
    let sent = 0, failed = 0, lastDetail = '';
    for (const a of head) {
      const m = fmtAlert(a, state.account);
      try { const r = await ch.send(m.title, m.text, m.prio, a); if (r.ok) sent++; else { failed++; lastDetail = redact(r.detail); } }
      catch (e) { failed++; lastDetail = redact(e.message); }
      await new Promise((r) => setTimeout(r, ch.name === 'whatsapp' ? 1500 : 200));   // CallMeBot is rate-limited
    }
    if (rest > 0) { try { await ch.send(`+${rest} more alert${rest > 1 ? 's' : ''}`, 'See the Alerts tab for the rest.\nhttps://signal-desk-virid.vercel.app/alerts'); } catch {} }
    report[ch.name] = { sent, failed, ...(lastDetail ? { lastDetail } : {}) };
  }
  return report;
}

/**
 * Each stock buy alert may mention a call: the one the Options tab ranks highest for that stock
 * right now among those at least 21 days out and struck near the price (ticket.js). Best effort: if the chain cannot be read in time the alert goes out
 * with the share ticket alone.
 */
export async function attachCalls(fired, { base, fetchFn = fetch, max = 6, timeoutMs = 12000 } = {}) {
  const entries = (fired || []).filter((a) => a.type === 'entry' && a.plan && a.ticker).slice(0, max);
  if (!entries.length) return 0;
  const tickers = [...new Set(entries.map((a) => a.ticker))];
  let recs = [];
  try {
    const r = await fetchFn(`${base}/api/options?tickers=${encodeURIComponent(tickers.join(','))}&directions=${encodeURIComponent(tickers.map((t) => `${t}:CALL`).join(','))}&perTicker=10&limit=${Math.min(200, tickers.length * 20)}`, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) recs = (await r.json()).recommendations || [];
  } catch { return 0; }
  let n = 0;
  for (const a of entries) { const c = pickCall(recs, a.ticker); if (c) { a.call = c; n++; } }
  return n;
}

/**
 * The evening look at every open suggested call (scorecard.js): today's quote for each, then the
 * ticket's own sell rules. If the quote service cannot be reached at all, nothing is changed, so a
 * bad night is not written into the record as missing prices.
 */
export async function markCalls(records, date, { base, fetchFn = fetch } = {}) {
  const open = (records || []).filter((r) => r.open);
  if (!open.length) return records || [];
  const occ = (r) => occSymbol(r.t, r.exp, 'CALL', r.strike);
  const quotes = {}; let answered = false;
  const symbols = [...new Set(open.map(occ))];
  for (let i = 0; i < symbols.length; i += 25) {
    try {
      const r = await fetchFn(`${base}/api/option-quote?occ=${encodeURIComponent(symbols.slice(i, i + 25).join(','))}`, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
      if (r.ok) { Object.assign(quotes, (await r.json()).quotes || {}); answered = true; }
    } catch { /* this batch stays unanswered */ }
  }
  if (!answered) return records;
  return records.map((r) => (r.open ? markCall(r, quotes[occ(r)] || null, date) : r));
}

/**
 * What the evening summary reports, gathered from the app's own endpoints. Each part is fetched on
 * its own: one that fails leaves its field null and the summary says so, the rest still goes out.
 */
export async function eveningFacts(state, clock, { base = APP_URL, fetchFn = ownFetch } = {}) {
  const facts = { buys: state.dayBuys?.date === clock.date ? state.dayBuys.list || [] : [], rg: null, spy: null, vix: null, near: null, indexBuys: null, positions: null, score: scoreLine(state.calls) };
  const jf = getter(base, fetchFn);
  let spyAbove50 = null, rows = null;
  try {
    const idx = (await jf('/api/scan?tickers=SPY,%5EVIX')).rows || [];
    const spy = idx.find((r) => r.t === 'SPY'), vix = idx.find((r) => r.t === '^VIX');
    if (spy) { facts.spy = { p: spy.p, c: spy.c }; spyAbove50 = spy.a50; }
    if (vix?.p > 0) facts.vix = vix.p;
  } catch { /* the gate line will say it could not be read */ }
  try { rows = await scanIndex(jf); } catch { /* "could not be scanned tonight" */ }
  if (facts.vix != null) facts.rg = applySpyTrend(regime(facts.vix, rows ? { pctAbove50: (rows.filter((r) => r.a50).length / rows.length) * 100 } : null), spyAbove50);
  if (rows && facts.rg) {
    const ctx = { regime: facts.rg, macroLevel: state.slow?.gate?.macroLevel || null };
    facts.near = nearBuys(rows, () => ctx, { strategies: ['breakout', 'pullback'], limit: 10 });
    facts.indexBuys = rows.filter((r) => signalFor(r, ctx).action === 'BUY').map((r) => r.t);
  }
  const pf = state.portfolio || [];
  facts.held = pf.length;
  if (!pf.length) facts.positions = [];
  else try {
    const pc = await fetchPositionContext(pf, { base, fetchFn });
    facts.positions = pf.map((pos) => { const c = pc[pos.id]; if (!c || c.price == null) return null; const v = positionVerdict(pos, c);
      return { name: posName(pos), action: v.action, gainPct: v.gainPct }; }).filter(Boolean);
  } catch { /* the positions line is left out */ }
  return facts;
}

const getter = (base, fetchFn) => async (path, ms = 25000) => { const r = await fetchFn(`${base}${path}`, { cache: 'no-store', signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
/** Every index member, scored. Null unless at least four in five came back: a thin scan would understate what is near. */
async function scanIndex(jf) {
  const uni = (await jf('/api/universe')).constituents || [];
  const batches = []; for (let i = 0; i < uni.length; i += 50) batches.push(uni.slice(i, i + 50));
  const got = await Promise.all(batches.map((b) => jf(`/api/scan?tickers=${encodeURIComponent(b.map((c) => c.symbol).join(','))}&sectors=${encodeURIComponent(b.filter((c) => c.sectorEtf).map((c) => `${c.symbol}:${c.sectorEtf}`).join(','))}`).then((x) => x.rows || []).catch(() => [])));
  const all = got.flat().filter((r) => r.cls !== 'crypto');
  return all.length >= uni.length * 0.8 && all.length > 100 ? all : null;
}
const posName = (pos) => pos.label || (pos.isOption ? `${pos.underlying} $${pos.strike} ${pos.optionType || ''}`.trim() : pos.ticker);

/**
 * What the morning brief reports (daily.js → morningText). Same principle as the evening: each
 * part is gathered on its own, and a part that fails is reported as missing, never guessed.
 * Before the open the last daily bar is yesterday's, so "met a buy rule" means at the last close.
 */
export async function morningFacts(state, clock, { base = APP_URL, fetchFn = ownFetch, now = Date.now() } = {}) {
  const jf = getter(base, fetchFn);
  const pf = state.portfolio || [], watch = (state.watch || []).slice(0, 30);
  const heldT = [...new Set(pf.map((p) => p.underlying || p.ticker))], isHeld = (t) => heldT.includes(t);
  const mine = [...new Set([...heldT, ...watch])].slice(0, 40);
  const facts = { rg: null, spy: null, vix: null, buys: [], indexBuys: null, sells: [], held: pf.length, unpriced: 0, earnings: [], macroNote: null, overnight: null, near: null };
  const beforeToday = (bars) => (bars || []).filter((b) => nyClock(b.t).date < clock.date);
  const tick = encodeURIComponent(mine.join(','));

  const [gateR, macroR, indexR, watchR, earnR, newsR, quoteR, posR] = await Promise.allSettled([
    jf('/api/quotes?tickers=SPY,%5EVIX&range=3mo'),
    jf('/api/intel?op=macro'),
    scanIndex(jf),
    watch.length ? jf(`/api/scan?tickers=${encodeURIComponent(watch.join(','))}`) : Promise.resolve({ rows: [] }),
    mine.length ? jf(`/api/fundamentals?tickers=${tick}`) : Promise.resolve({ fundamentals: {} }),
    mine.length ? jf(`/api/news?tickers=${tick}`) : Promise.resolve({ news: {} }),
    mine.length ? jf(`/api/quotes?tickers=${tick}&range=5d`) : Promise.resolve({ quotes: {} }),
    pf.length ? fetchPositionContext(pf, { base, fetchFn }) : Promise.resolve({}),
  ]);
  const ok = (r) => (r.status === 'fulfilled' ? r.value : null);

  // the gate: last close against the 50-day average, and the VIX
  let spyAbove50 = null;
  const gq = ok(gateR)?.quotes;
  if (gq?.SPY) { const bars = beforeToday(gq.SPY.bars); if (bars.length >= 50) { const close = bars.at(-1).c, ma50 = bars.slice(-50).reduce((a, b) => a + b.c, 0) / 50; facts.spy = { close, ma50 }; spyAbove50 = close > ma50; } }
  if (gq?.['^VIX']?.price > 0) facts.vix = gq['^VIX'].price;
  const macro = ok(macroR)?.macroRisk || null;
  if (macro && macro.level && macro.level !== 'clear' && macro.note) facts.macroNote = macro.note;
  const rows = ok(indexR);
  if (facts.vix != null) facts.rg = applySpyTrend(regime(facts.vix, rows ? { pctAbove50: (rows.filter((r) => r.a50).length / rows.length) * 100 } : null), spyAbove50);

  // earnings inside five days, for what is held or watched
  const fund = ok(earnR)?.fundamentals || null, nextOf = (t) => (fund ? fund[t]?.earnings || null : undefined);
  if (fund) facts.earnings = mine.map((t) => { const e = fund[t]?.earnings; if (!e?.date) return null; const d = Math.round((Date.parse(e.date + 'T00:00:00Z') - Date.parse(clock.date + 'T00:00:00Z')) / 864e5); return d >= 0 && d <= 5 ? { t, date: e.date, daysAway: d, held: isHeld(t), estimated: !!e.estimated } : null; }).filter(Boolean).sort((a, b) => a.daysAway - b.daysAway || a.t.localeCompare(b.t));

  // buys: watched stocks that met a rule at the last close, best score first, each with its ticket (and a call where there is one)
  const ctxFor = (t) => ({ regime: facts.rg, macroLevel: macro?.level || null, nextEarnings: nextOf(t) });
  if (facts.rg) {
    const alerts = (ok(watchR)?.rows || []).filter((r) => r.cls !== 'crypto').map((r) => ({ r, sig: signalFor(r, ctxFor(r.t)) })).filter((x) => x.sig.action === 'BUY')
      .sort((a, b) => (b.r.sc ?? 0) - (a.r.sc ?? 0)).map(({ r, sig }) => ({ ...entryAlert(r.t, sig, clock.date), score: r.sc ?? 0 }));
    await attachCalls(alerts.slice(0, 3), { base, fetchFn });
    facts.buys = alerts.map((a) => ({ t: a.ticker, strategy: a.strategy, score: a.score, ticket: orderTicket(a, state.account, { base: 'https://signal-desk-virid.vercel.app' }), alert: a }));
    if (rows) { const ctx = { regime: facts.rg, macroLevel: macro?.level || null }; facts.near = nearBuys(rows, () => ctx, { strategies: ['breakout', 'pullback'], limit: 10 }); facts.indexBuys = rows.filter((r) => signalFor(r, ctx).action === 'BUY').map((r) => r.t); }
  }

  // positions the exit rules want acted on
  const pc = ok(posR);
  if (pf.length && pc) for (const pos of pf) {
    const c = pc[pos.id]; if (!c || c.price == null) { facts.unpriced++; continue; }
    const v = positionVerdict(pos, c), moveStop = v.rule === 'trail_1r' || v.rule === 'trail_be';
    if (v.action !== 'SELL' && v.action !== 'TRIM' && !moveStop) continue;
    const a = { type: 'position', ticker: pos.ticker, action: v.action, rule: v.rule, order: { qty: pos.qty, price: v.price, buy: v.buy, R: v.R, ...(pos.isOption ? { option: { underlying: pos.underlying || pos.ticker, strike: pos.strike, type: pos.optionType, expiration: pos.expiration } } : {}) } };
    facts.sells.push({ name: posName(pos), head: v.action === 'SELL' ? 'SELL' : v.action === 'TRIM' ? 'Take profit' : 'Move your stop', reason: v.reason, ticket: orderTicket(a, state.account) });
  } else if (pf.length) facts.unpriced = pf.length;

  // overnight: a move of 2% or more before the open, and the headline behind it; any headline on a stock you hold
  const news = ok(newsR)?.news || null, quotes = ok(quoteR)?.quotes || null;
  if (news || quotes) {
    let back = 17.5; for (let k = 1; k <= 6 && !isTradingDay(nyClock(now - k * 864e5)); k++) back += 24;      // over a weekend or a holiday, since the last close
    const since = now - back * 3600e3;
    facts.overnight = mine.map((t) => {
      const q = quotes?.[t], prior = beforeToday(q?.bars).at(-1)?.c;
      const fresh = q?.asOf && nyClock(q.asOf).date === clock.date && q.price > 0 && prior > 0;
      const move = fresh ? (q.price / prior - 1) * 100 : null, big = move != null && Math.abs(move) >= 2;
      const item = (news?.[t]?.items || []).filter((n) => n.primary !== false && n.ts >= since && n.title && (!Array.isArray(n.relatedTickers) || !n.relatedTickers.length || n.relatedTickers[0] === t))   // a story that leads with another company is not this stock's news
       .sort((a, b) => Math.abs(b.sentiment || 0) - Math.abs(a.sentiment || 0) || b.ts - a.ts)[0] || null;
      const loud = item && Math.abs(item.sentiment || 0) >= 2;
      if (!big && !(isHeld(t) && item) && !loud) return null;
      return { t, held: isHeld(t), movePct: big ? move : null, headline: item ? String(item.title).slice(0, 110) : null, w: (isHeld(t) ? 100 : 0) + (big ? Math.abs(move) * 5 : 0) + (item ? Math.abs(item.sentiment || 0) : 0) };
    }).filter(Boolean).sort((a, b) => b.w - a.w).slice(0, 6).map(({ w, ...o }) => o);
  }
  return facts;
}

// ── helpers ────────────────────────────────────────────────────────────────
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  const chunks = []; for await (const c of req) chunks.push(c);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
}
const rnd = () => [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, '0')).join('');
// The runner fetches the app's own API; the base is fixed, never taken from request headers.
// With the app lock on it signs those calls with the owner key (ownFetch), which is why the base must be fixed.
const APP_URL = (process.env.APP_URL || 'https://signal-desk-virid.vercel.app').replace(/\/$/, '');
const mask = (s) => (s ? `…${String(s).slice(-4)}` : null);
/**
 * Who may sync. 'ok' this device holds the link · 'join' another device of the owner, proven by the
 * owner key · 'need-owner-key' a device that holds neither · 'claim' the store is empty (the caller
 * then checks the owner key as before).
 */
export async function syncAccess({ stateKey, bodyKey, setupKey, runKey }, eq = same) {
  if (!stateKey) return 'claim';
  if (await eq(bodyKey, stateKey)) return 'ok';
  if (runKey && (await eq(setupKey, runKey))) return 'join';
  return 'need-owner-key';
}
/** Constant-time string equality (both sides hashed so lengths never leak). */
async function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const h = async (x) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
const bearer = (req) => { const m = /^Bearer\s+(\S+)$/i.exec(req.headers?.authorization || ''); return m ? m[1] : null; };
/** Channel configs are validated server-side: shape, not just presence. */
const CHANNEL_SHAPES = {
  telegram: (c) => c && /^\d{6,12}:[A-Za-z0-9_-]{30,60}$/.test(String(c.token || '')) && /^-?\d{4,16}$/.test(String(c.chatId || '')) ? { token: String(c.token), chatId: String(c.chatId) } : null,
  callmebot: (c) => c && /^\+?\d{8,15}$/.test(String(c.phone || '')) && /^\d{4,12}$/.test(String(c.apikey || '')) ? { phone: String(c.phone), apikey: String(c.apikey) } : null,
  ntfy: (c) => c && /^[A-Za-z0-9_-]{3,64}$/.test(String(c.topic || '')) ? { topic: String(c.topic) } : null,
};
const TICKER_RE = /^[A-Z][A-Z0-9.\-^=]{0,11}$/;
/** Positions as the runner needs them — no free-text fields travel to the server. */
const cleanPosition = (p) => {
  if (!p || typeof p !== 'object' || !TICKER_RE.test(String(p.ticker || '').toUpperCase())) return null;
  const n = (x) => (typeof x === 'number' && isFinite(x) ? x : (x != null && isFinite(+x) ? +x : undefined));
  const d = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : undefined);
  const out = { id: String(p.id || '').slice(0, 64), ticker: String(p.ticker).toUpperCase(), qty: n(p.qty), buyPrice: n(p.buyPrice), buyDate: d(p.buyDate), stop: n(p.stop), planStop: n(p.planStop), initialStop: n(p.initialStop), target: n(p.target), planTarget: n(p.planTarget), timeStopDays: n(p.timeStopDays), multiplier: n(p.multiplier), strike: n(p.strike), expiration: d(p.expiration) };
  if (['stock', 'metal', 'crypto', 'option'].includes(p.assetClass)) out.assetClass = p.assetClass;
  if (p.isOption) out.isOption = true;
  if (p.underlying && TICKER_RE.test(String(p.underlying).toUpperCase())) out.underlying = String(p.underlying).toUpperCase();
  if (p.optionType === 'CALL' || p.optionType === 'PUT') out.optionType = p.optionType;
  if (typeof p.label === 'string') out.label = p.label.slice(0, 60);
  // Swing-tab paper positions: the strategy selects their exit rules, the book routes the alert link
  if (['breakout', 'pullback', 'meanrev', 'pead'].includes(p.strategy)) out.strategy = p.strategy;
  if (p.book === 'swing') out.book = 'swing';
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key];
  return out.qty > 0 && out.buyPrice > 0 ? out : null;
};
/** Provider error bodies can echo keys or phone numbers; keep a status word, not the body. */
const redact = (detail) => { const t = String(detail || ''); return /unauthor|401|403/i.test(t) ? 'rejected (check token / key)' : /404/.test(t) ? 'not found (check chat id / topic)' : /429|rate/i.test(t) ? 'rate limited' : /timeout|ETIMEDOUT|ECONN/i.test(t) ? 'network' : t ? 'provider error' : ''; };

// ── ops ────────────────────────────────────────────────────────────────────
async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const op = String((req.query && req.query.op) || '').toLowerCase();
  // Signing in and out of the app lock (session | login | logout) — needs no storage to answer.
  if (await authOp(op, req, res)) return;
  if (!hasBlob()) {
    res.status(200).json({ ok: false, storage: 'not-connected', error: 'Server storage is not connected yet. In Vercel: Storage → Create → Blob → Connect Project → signal-desk, then redeploy.' });
    return;
  }

  if (op === 'sync' && req.method === 'POST') {
    const body = await readBody(req);
    const state = await loadState();
    const access = await syncAccess({ stateKey: state.syncKey, bodyKey: body.syncKey, setupKey: body.setupKey, runKey: process.env.RUN_KEY });
    if (access === 'join') {
      // The owner's second device (a phone, the home-screen app): it presents the owner key and is
      // handed the existing link. Nothing it sent is applied, so it cannot overwrite the first device's
      // watchlist or channels by joining.
      res.status(200).json({ ok: true, joined: true, syncKey: state.syncKey, watch: (state.watch || []).length, positions: (state.portfolio || []).length, channels: Object.keys(state.channels || {}).filter((k) => state.channels[k]) });
      return;
    }
    if (access === 'need-owner-key') { res.status(403).json({ ok: false, linked: true, needsSetupKey: true, error: 'This server is already linked to your first device. To link this one as well, enter the owner key, or turn on "Sync across devices" on both (Dashboard) and it links itself.' }); return; }
    if (state.syncKey) {
      /* access === 'ok': this device already holds the link */
    } else {
      // Claiming an empty store is the one privileged step: it needs the owner's RUN_KEY
      // (from Vercel), typed once into the Alerts tab. Otherwise anyone who found the URL
      // first could own the store and use it as a message relay.
      if (!process.env.RUN_KEY) { res.status(200).json({ ok: false, error: 'RUN_KEY is not set on the server; set it in Vercel before the first sync.' }); return; }
      if (!(await same(body.setupKey, process.env.RUN_KEY))) { res.status(403).json({ ok: false, error: 'first sync needs the owner key', needsSetupKey: true }); return; }
    }
    const syncKey = state.syncKey || rnd();
    const next = { ...state, syncKey, syncedAt: Date.now() };
    if (Array.isArray(body.watch)) next.watch = body.watch.map((t) => String(t || '').toUpperCase().trim()).filter((t) => TICKER_RE.test(t)).slice(0, 30);
    if (Array.isArray(body.portfolio)) next.portfolio = body.portfolio.map(cleanPosition).filter(Boolean).slice(0, 100);
    if (body.account) { const acct = cleanAccount(body.account); if (acct) next.account = acct; }     // the Swing tab's size and risk, for order tickets
    if (body.settings && typeof body.settings === 'object') {
      const en = {}; for (const key of Object.keys(DEFAULT_SETTINGS.enabled)) en[key] = key in (body.settings.enabled || {}) ? !!body.settings.enabled[key] : DEFAULT_SETTINGS.enabled[key];
      next.settings = { ...DEFAULT_SETTINGS, enabled: en, digest: body.settings.digest !== false, ...(typeof body.settings.minSeverity === 'string' ? { minSeverity: body.settings.minSeverity.slice(0, 10) } : {}) };
    }
    if (body.channels && typeof body.channels === 'object') {
      next.channels = next.channels || {};
      for (const k of ['callmebot', 'ntfy', 'telegram']) if (k in body.channels) {
        const v = body.channels[k];
        if (!v) { next.channels[k] = null; continue; }
        const clean = CHANNEL_SHAPES[k](v);
        if (!clean) { res.status(400).json({ ok: false, error: `${k} details do not look right — check the format` }); return; }
        next.channels[k] = clean;
      }
    }
    await saveState(next);
    res.status(200).json({ ok: true, syncKey, watch: (next.watch || []).length, positions: (next.portfolio || []).length, channels: Object.keys(next.channels || {}).filter((k) => next.channels[k]) });
    return;
  }

  if (op === 'pushkey') {
    const state = await loadState();
    const [vapid, created] = vapidKeys(state);
    if (created) await saveState({ ...(await loadState()), vapid });
    res.status(200).json({ ok: true, publicKey: vapid.publicKey });
    return;
  }

  if ((op === 'subscribe' || op === 'unsubscribe') && req.method === 'POST') {
    const body = await readBody(req);
    const state = await loadState();
    if (!state.syncKey || !(await same(body.syncKey, state.syncKey))) { res.status(403).json({ ok: false, error: 'sync first' }); return; }
    if (op === 'subscribe') {
      const sub = cleanSubscription(body.subscription);
      if (!sub) { res.status(400).json({ ok: false, error: 'that does not look like a push subscription from a supported browser' }); return; }
      const [vapid] = vapidKeys(state);
      await saveState({ ...state, vapid, push: addDevice(state.push, sub) });
      res.status(200).json({ ok: true, devices: addDevice(state.push, sub).length });
    } else {
      const next = removeDevice(state.push, String(body.endpoint || ''));
      await saveState({ ...state, push: next });
      res.status(200).json({ ok: true, devices: next.length });
    }
    return;
  }

  if ((op === 'broker' || op === 'broker-set') && req.method === 'POST') {
    const body = await readBody(req);
    const state = await loadState();
    if (!state.syncKey || !(await same(body.syncKey, state.syncKey))) { res.status(403).json({ ok: false, error: 'sync first' }); return; }
    if (op === 'broker-set') {
      const enabled = body.enabled === true;
      const problem = keyProblem(process.env);
      if (enabled && problem) { res.status(200).json({ ok: false, error: problem }); return; }
      await saveState({ ...state, broker: { ...(state.broker || {}), enabled } });
      res.status(200).json({ ok: true, enabled });
      return;
    }
    res.status(200).json({ ok: true, ...(await brokerStatus({ env: process.env, broker: state.broker || {} })) });
    return;
  }

  // The record of the calls the buy alerts suggested (scorecard.js). No key: it holds no account data,
  // and the app lock, when on, covers it like every other page.
  if (op === 'scorecard') {
    const calls = (await loadState()).calls || [];
    res.status(200).json({ ok: true, summary: scoreSummary(calls), line: scoreLine(calls),
      calls: calls.slice(-100).reverse().map((r) => ({ t: r.t, strategy: r.strategy, date: r.date, strike: r.strike, exp: r.exp, paid: r.paid, last: r.last, open: r.open, halved: r.halved, why: r.why || null, closedOn: r.closedOn || null, retPct: +(callReturn(r) * 100).toFixed(1) })) });
    return;
  }

  if (op === 'status') {
    const state = await loadState();
    if (state.syncKey && !(await same(req.query.syncKey, state.syncKey))) { res.status(403).json({ ok: false, error: 'syncKey mismatch' }); return; }
    const c = state.channels || {};
    res.status(200).json({ ok: true, storage: 'connected', synced: !!state.syncKey, syncedAt: state.syncedAt || null, watch: (state.watch || []).length, positions: (state.portfolio || []).length,
      channels: { whatsapp: c.callmebot?.phone ? { phone: mask(c.callmebot.phone), apikey: !!c.callmebot.apikey } : null, ntfy: c.ntfy?.topic ? { topic: c.ntfy.topic } : null, telegram: c.telegram?.chatId ? { chatId: mask(c.telegram.chatId), token: !!c.telegram.token } : null },
      push: (state.push || []).length,
      lastRun: state.lastRun || null, runnerConfigured: !!process.env.RUN_KEY });
    return;
  }

  if (op === 'test' && req.method === 'POST') {
    const body = await readBody(req);
    const state = await loadState();
    if (!state.syncKey || !(await same(body.syncKey, state.syncKey))) { res.status(403).json({ ok: false, error: 'sync first' }); return; }
    const chans = channelsOf(state);
    if (!chans.length) { res.status(200).json({ ok: false, error: 'no channel configured' }); return; }
    const out = {};
    // The test also shows what an order ticket looks like, so its layout and tag can be checked before a real one arrives.
    const sample = orderTicket({ type: 'entry', ticker: 'XYZ', plan: { entry: 50, stop: 47.5, target: 56.25, sizeMult: 1 }, call: { strike: 52.5, expiration: '2027-01-15', dte: 30, mid: 1.2, bid: 1.15, ask: 1.25, stopPremium: 0.6, target1: 1.8, target2: 2.4 } }, state.account);   // no record links in the example: XYZ is not a stock
    const testText = `If you can read this on your phone, alerts will arrive here.\n\nBuy and sell alerts end with an order ticket like this one (an example, not a signal):\n\n${sample}\n— Signal Desk`;
    for (const ch of chans) { try { const r = await ch.send('✅ Signal Desk test', ch.name === 'push' ? 'If you can read this on your phone, alerts will arrive here.' : testText, 'high'); out[ch.name] = { ok: !!r.ok, ...(r.ok ? {} : { detail: redact(r.detail) }) }; } catch (e) { out[ch.name] = { ok: false, detail: redact(e.message) }; } }
    res.status(200).json({ ok: Object.values(out).some((r) => r.ok), results: out });
    return;
  }

  if (op === 'run') {
    // Runner auth: Authorization: Bearer <RUN_KEY>. Never in the URL — query strings land in access logs.
    if (!process.env.RUN_KEY || !(await same(bearer(req), process.env.RUN_KEY))) { res.status(403).json({ ok: false, error: 'bad key' }); return; }
    const t0 = Date.now();
    const state = await loadState();
    const watch = state.watch || [];
    const pf = state.portfolio || [];
    if (!state.syncKey) { res.status(200).json({ ok: false, error: 'nothing synced yet' }); return; }
    // Run the engine against the server-side copy of the same keys the browser uses
    const mem = memoryStore(state.engine || {});
    useStore(mem);
    const settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}), enabled: { ...DEFAULT_SETTINGS.enabled, ...(state.settings?.enabled || {}) } };
    const base = APP_URL;
    const slow = Date.now() - (state.slowAt || 0) > SLOW_MS;
    const fired = [];
    let data = null;
    if (watch.length) {
      data = await fetchAlertData(watch, { base, slow, fetchFn: ownFetch });
      if (slow) { state.slow = { earnings: data.earnings || {}, analyst: data.analyst || {}, insider: data.insider || {}, gate: data.gate || null, next: data.next || null }; state.slowAt = Date.now(); }
      const s = state.slow || {};
      fired.push(...evaluate(watch, { scan: data.scan, news: data.news, earnings: s.earnings || {}, analyst: s.analyst || {}, insider: s.insider || {}, gate: s.gate || null, next: s.next || null }, settings));
    }
    if (pf.length) {
      const ctx = await fetchPositionContext(pf, { base, fetchFn: ownFetch });
      fired.push(...evaluatePositions(pf, ctx, settings));
    }
    await attachCalls(fired, { base, fetchFn: ownFetch });   // a call beside each stock buy ticket, when the chain answers
    // Paper broker: each buy alert becomes a paper order; positions it opened follow the exit rules.
    let brokerRun = null;
    if (state.broker?.enabled) {
      try {
        brokerRun = await runBroker({ env: process.env, broker: state.broker, entries: fired.filter((a) => a.type === 'entry' && a.plan), contextFor: (positions) => fetchPositionContext(positions, { base, fetchFn: ownFetch }) });
        for (const a of brokerRun.actions.filter((x) => ['buy', 'sell', 'stop'].includes(x.kind)))
          fired.push({ id: `broker:${a.kind}:${a.symbol}:${a.at}`, type: 'position', severity: a.kind === 'stop' ? 'medium' : 'high', title: `Paper account: ${a.kind === 'buy' ? 'bought' : a.kind === 'sell' ? 'sold' : 'stop moved'} ${a.symbol}`, body: a.text, link: '/swing' });
      } catch (e) { brokerRun = { broker: { ...state.broker, lastRun: { at: Date.now(), ok: false, note: redact(e.message) } }, summary: 'error' }; }
    }
    // Orders go out now; the rest waits for the evening message (daily.js), unless the digest is off.
    const { now: instant, later } = splitInstant(fired, pf.map((p) => p.underlying || p.ticker), settings.digest !== false);
    const dead = new Set();
    const report = await deliver(state, instant, dead);
    // A sync may have landed while this run was fetching (up to 60 s). Re-read and write
    // only the runner's own fields so the user's watchlist / channels are never reverted.
    const fresh = await loadState();
    fresh.engine = mem.data;
    if (later.length) fresh.digest = queueDigest(fresh.digest, later);
    const boughtNow = fired.filter((a) => a.type === 'entry' && a.ticker).map((a) => ({ t: a.ticker, strategy: a.strategy || null }));
    if (boughtNow.length) { const today = nyClock().date, prev = fresh.dayBuys?.date === today ? fresh.dayBuys.list || [] : []; fresh.dayBuys = { date: today, list: [...prev, ...boughtNow.filter((b) => !prev.some((p) => p.t === b.t && p.strategy === b.strategy))].slice(0, 40) }; }
    if (fired.some((a) => a.type === 'entry' && a.call)) fresh.calls = addCalls(fresh.calls, fired, nyClock().date);   // the forward test of the suggested calls
    if (brokerRun) fresh.broker = { ...brokerRun.broker, enabled: fresh.broker?.enabled ?? true };     // keep a switch flipped mid-run
    if (dead.size) fresh.push = (fresh.push || []).filter((d) => !dead.has(d.endpoint));       // devices the push service says are gone
    if (slow) { fresh.slow = state.slow; fresh.slowAt = state.slowAt; }
    fresh.lastRun = { at: Date.now(), ms: Date.now() - t0, watch: watch.length, positions: pf.length, fired: fired.length, queued: later.length, delivered: report, sourcesDown: data?.failed || 0, ...(brokerRun ? { broker: brokerRun.summary } : {}) };
    await saveState(fresh);
    // Alert text stays out of the response by default: the scheduler's log is public.
    res.status(200).json({ ok: true, ...fresh.lastRun, ...(req.query.verbose === '1' ? { alerts: fired.map((a) => `${a.type}:${a.ticker}`) } : {}) });
    return;
  }

  // The evening message. Called on every tick by the same timer as `run`; it does nothing until ten
  // past four New York time, and then once: on a weekday the day's summary (gate, buys, next in line,
  // positions, the call record) followed by everything that waited; at a weekend only what waited.
  if (op === 'daily') {
    if (!process.env.RUN_KEY || !(await same(bearer(req), process.env.RUN_KEY))) { res.status(403).json({ ok: false, error: 'bad key' }); return; }
    const state = await loadState();
    if (!state.syncKey) { res.status(200).json({ ok: false, error: 'nothing synced yet' }); return; }
    // Before the open on trading days: what there is to do today (daily.js → morningText).
    if (morningDue(state)) {
      const clock = nyClock();
      const facts = await morningFacts(state, clock);
      let body = morningText(facts);
      if (body.length > 3700) body = morningText(facts, { maxTickets: 1 });
      if (body.length > 3700) body = `${body.slice(0, 3650)}\n… the rest is on the Today tab.`;
      const dead = new Set();
      const report = await broadcast(state, `☀️ Signal Desk, before the open · ${clock.date}`, `${body}\n${APP_URL}/today\n— Signal Desk`, body.split('\n').slice(1, 3).join(' '), '/today', dead);
      const fresh = await loadState();
      fresh.morningSentFor = clock.date;
      fresh.lastMorning = { at: Date.now(), buys: facts.buys.length, sells: facts.sells.length, delivered: report };
      const withCalls = facts.buys.map((b) => b.alert).filter((a) => a?.call);
      if (withCalls.length) fresh.calls = addCalls(fresh.calls, withCalls, clock.date);                    // a call named in the brief joins the record too
      if (dead.size) fresh.push = (fresh.push || []).filter((x) => !dead.has(x.endpoint));
      await saveState(fresh);
      res.status(200).json({ ok: true, sent: true, kind: 'morning', buys: facts.buys.length, sells: facts.sells.length, delivered: report });
      return;
    }
    if (!eveningDue(state)) { res.status(200).json({ ok: true, sent: false }); return; }
    const clock = nyClock(), weekday = isTradingDay(clock);
    const taken = (state.digest || []).length;
    const d = digestLines(state.digest, Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [k, v.icon])));
    const marked = weekday ? await markCalls(state.calls, clock.date, { base: APP_URL, fetchFn: ownFetch }) : state.calls;
    const dead = new Set();
    let report = {}, sent = false;
    if (weekday) {
      const facts = await eveningFacts({ ...state, calls: marked }, clock);
      const lines = summaryLines(facts);
      const text = `${lines.join('\n')}${d.count ? `\n\nOther alerts today (${d.count}):\n${d.lines.join('\n')}` : ''}\n${APP_URL}/today\n— Signal Desk`;
      report = await broadcast(state, `📋 Signal Desk, after the close · ${clock.date}`, text, lines[0], '/today', dead); sent = true;
    } else if (d.count) {
      report = await broadcast(state, `🗞 Other alerts: ${d.count}`, `${d.lines.join('\n')}\n${APP_URL}/alerts\n— Signal Desk`, `${d.count} news, rating and other items. Open Alerts to read them.`, '/alerts', dead); sent = true;
    }
    const fresh = await loadState();                         // a run may have landed meanwhile: touch only our own fields
    if (marked && marked.length) { const byId = new Map(marked.map((r) => [r.id, r])); fresh.calls = (fresh.calls || []).map((r) => byId.get(r.id) || r); }
    fresh.digest = (fresh.digest || []).slice(taken);
    fresh.eveningSentFor = clock.date;
    if (dead.size) fresh.push = (fresh.push || []).filter((x) => !dead.has(x.endpoint));
    fresh.lastEvening = { at: Date.now(), items: d.count, summary: weekday, delivered: report };
    await saveState(fresh);
    res.status(200).json({ ok: true, sent, items: d.count, delivered: report });
    return;
  }

  res.status(400).json({ error: 'Pass ?op=sync (POST) | run (GET, bearer RUN_KEY) | daily (GET, bearer RUN_KEY) | test (POST) | status (GET)' });
}

// Behind the app lock when one is set (see ../gate.js).
export default gated(handler);
