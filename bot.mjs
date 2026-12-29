// Meridian Drift: live US equities paper-trading bot for predicted-stocks-week-01.
// Node 22+ standard library only. Runs on the owner's machine against the predicted.gg HTTP API.
//
// Strategy: two sleeves of low-volatility US equity ETFs.
//   1. Core sleeve: small equal positions (SPY, QQQ, IWM) entered at 09:40 ET, held to the close.
//   2. Momentum sleeve: a symbol is held only while its price is above the session VWAP and its
//      20-minute return is positive. Size is fixed at 6% of equity per symbol.
// Everything is flattened at 15:50 ET, so the book never carries overnight gap risk.
// Every order carries client_order_id "mf1.<commit8>.<n>" with n strictly increasing.
//
// Required environment:
//   CT_API_KEY        predicted.gg agent API key (never commit it)
//   RACE_COMMIT8      first 8 hex characters of the submitted commit
// Optional environment:
//   PREDICTED_API_URL default https://api.predicted.gg
//   BOT_STATE_FILE    default ~/.meridian-drift-state.json (order counter, outside the repo)
//   BOT_LOG_FILE      default ~/.meridian-drift-bot.log
//   DRY_RUN=1         compute and log orders, place none
//   ONCE=1            run one tick and exit
//   POLL_INTERVAL_SEC default 120

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const COMMIT8_RE = /^[0-9a-f]{8}$/;
export const ASSET_CLASS = 'stock';
export const DEFAULT_SYMBOLS = ['SPY', 'QQQ', 'IWM', 'DIA', 'XLK'];
export const CORE_SYMBOLS = ['SPY', 'QQQ', 'IWM'];

export const DEFAULTS = {
  coreFrac: 0.015, // 1.5% of equity per core symbol
  momFrac: 0.06, // 6% of equity per momentum symbol
  entryBand: 0.0004, // price must sit 0.04% above session VWAP to enter
  exitBand: -0.0002, // and below VWAP by 0.02% to leave
  retWindow: 20, // minutes in the short momentum lookback
  entryRet: 0.0002, // 20-minute return needed to enter
  exitRet: -0.001, // 20-minute return that forces an exit
  rebalanceBand: 0.004, // skip rebalances smaller than 0.4% of equity
  startMin: 9 * 60 + 40, // 09:40 ET: first entry
  lastEntryMin: 15 * 60 + 40, // 15:40 ET: no new momentum entries
  flattenMin: 15 * 60 + 50, // 15:50 ET: flatten everything
  closeMin: 16 * 60, // 16:00 ET: the regular session is over, the bot sleeps
};

/** Return the New York wall clock parts of an instant. */
export function etParts(now) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const p = {};
  for (const { type, value } of fmt.formatToParts(now)) p[type] = value;
  const hour = p.hour === '24' ? 0 : Number(p.hour);
  const minute = Number(p.minute);
  return {
    dayKey: `${p.year}-${p.month}-${p.day}`,
    weekday: p.weekday,
    minutes: hour * 60 + minute,
    hour,
    minute,
  };
}

/** Decide which phase the bot is in at an instant: closed, entry, hold or flatten. */
export function sessionPhase(now, cfg = DEFAULTS) {
  const t = etParts(now);
  if (t.weekday === 'Sat' || t.weekday === 'Sun') return { phase: 'closed', ...t };
  if (t.minutes < cfg.startMin || t.minutes >= cfg.closeMin) return { phase: 'closed', ...t };
  if (t.minutes >= cfg.flattenMin) return { phase: 'flatten', ...t };
  if (t.minutes > cfg.lastEntryMin) return { phase: 'hold', ...t };
  return { phase: 'entry', ...t };
}

/** Volume-weighted average price over the supplied bars (cents of error are fine). */
export function computeVwap(bars) {
  let pv = 0;
  let vol = 0;
  for (const b of bars) {
    const v = Number(b.volume) || 0;
    if (!(b.close > 0)) continue;
    pv += b.close * v;
    vol += v;
  }
  if (vol > 0) return pv / vol;
  if (!bars.length) return null;
  return bars.reduce((a, b) => a + b.close, 0) / bars.length;
}

/** Turn one symbol's recent 1-minute regular-session bars into the numbers the rules need. */
export function symbolFeatures(bars, cfg = DEFAULTS) {
  if (!Array.isArray(bars) || bars.length < 3) return null;
  const clean = bars.filter((b) => b && Number.isFinite(b.close) && b.close > 0);
  if (clean.length < 3) return null;
  const last = clean[clean.length - 1];
  const price = last.close;
  const vwap = computeVwap(clean);
  const back = clean[Math.max(0, clean.length - 1 - cfg.retWindow)];
  const ret = back && back.close > 0 ? price / back.close - 1 : 0;
  return {
    price,
    vwap,
    ret,
    aboveVwap: vwap > 0 ? price / vwap - 1 : 0,
    lastTs: last.ts,
    bars: clean.length,
  };
}

/** Target notional for each symbol, given its features and the account equity. */
export function computeTargets(featuresBySymbol, equity, cfg = DEFAULTS, phase = 'entry') {
  const targets = {};
  for (const [symbol, f] of Object.entries(featuresBySymbol)) {
    let frac = 0;
    if (phase !== 'flatten' && phase !== 'closed') {
      if (CORE_SYMBOLS.includes(symbol)) frac += cfg.coreFrac;
      if (f) {
        const entered = f.aboveVwap > cfg.entryBand && f.ret > cfg.entryRet;
        const holding = f.aboveVwap > cfg.exitBand && f.ret > cfg.exitRet;
        if (phase === 'entry' ? entered : holding) frac += cfg.momFrac;
      }
    }
    targets[symbol] = Number((equity * frac).toFixed(2));
  }
  return targets;
}

/** The client order id for the n-th race order (1-based), tagged for repo-to-tape attribution. */
export function orderId(commit8, n) {
  return `mf1.${commit8}.${n}`;
}

/** Build a market buy for a dollar amount. */
export function buildBuy(symbol, notional, clientOrderId) {
  return {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side: 'buy',
    type: 'market',
    notional: Number(notional).toFixed(2),
    time_in_force: 'day',
  };
}

/** Build a market sell for a share quantity (a string, as the venue gives it). */
export function buildSell(symbol, qty, clientOrderId) {
  return {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side: 'sell',
    type: 'market',
    qty: typeof qty === 'string' ? qty : Number(qty).toFixed(6),
    time_in_force: 'day',
  };
}

/** Decide the orders for one tick. Pure: no network, no files. */
export function planOrders({ positions, featuresBySymbol, equity, phase, commit8, seq, cfg = DEFAULTS }) {
  const targets = computeTargets(featuresBySymbol, equity, cfg, phase);
  const orders = [];
  let n = seq;
  for (const [symbol, target] of Object.entries(targets)) {
    const pos = positions[symbol] ?? { qty: 0, rawQty: '0', mark: null };
    const price = featuresBySymbol[symbol]?.price ?? pos.mark ?? null;
    const current = price ? pos.qty * price : 0;
    const delta = target - current;
    if (Math.abs(delta) < equity * cfg.rebalanceBand) continue;
    if (delta > 0) {
      n += 1;
      orders.push({ symbol, seq: n, request: buildBuy(symbol, delta, orderId(commit8, n)) });
    } else if (pos.qty > 0 && price) {
      n += 1;
      const full = target === 0 || -delta >= current - 1e-9;
      const rawQty = full ? pos.rawQty : Math.min(pos.qty, -delta / price).toFixed(6);
      orders.push({ symbol, seq: n, request: buildSell(symbol, rawQty, orderId(commit8, n)) });
    }
  }
  return { targets, orders, seq: n };
}

// ---------- live runtime ----------

function makeLogger(file) {
  return (msg) => {
    const line = `[${new Date().toISOString()}] ${msg}`;
    console.log(line);
    try {
      if (file) appendFileSync(file, line + '\n');
    } catch {
      /* a log write must never stop trading */
    }
  };
}

function loadState(file) {
  try {
    if (file && existsSync(file)) {
      const s = JSON.parse(readFileSync(file, 'utf8'));
      if (Number.isInteger(s.seq) && s.seq >= 0) return { seq: s.seq, flatDay: s.flatDay ?? null };
    }
  } catch {
    /* fall through to a fresh state */
  }
  return { seq: 0, flatDay: null };
}

function saveState(file, state) {
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch {
    /* best effort */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      ...init,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    });
    if (res.status === 429 || res.status === 503) {
      const wait = Math.min(30, Math.max(1, Number(res.headers.get('retry-after')) || 2));
      await sleep(wait * 1000);
      continue;
    }
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
    return JSON.parse(body);
  }
  throw new Error(`HTTP retries exhausted on ${path}`);
}

/** Fetch today's 1-minute regular-session bars for one symbol from Yahoo Finance. */
async function fetchBars(symbol, log) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1m&range=1d&includePrePost=false`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0 (MeridianDriftBot)' } });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const r = doc?.chart?.result?.[0];
  if (!r) throw new Error(`Yahoo returned no chart for ${symbol}`);
  const reg = r.meta?.currentTradingPeriod?.regular;
  const ts = r.timestamp ?? [];
  const closes = r.indicators?.quote?.[0]?.close ?? [];
  const vols = r.indicators?.quote?.[0]?.volume ?? [];
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const t = Number(ts[i]);
    const c = Number(closes[i]);
    if (!Number.isFinite(c) || c <= 0) continue;
    if (reg && (t < reg.start || t > reg.end)) continue;
    bars.push({ ts: t, close: c, volume: Number(vols[i]) || 0 });
  }
  return bars;
}

async function runTick(ctx) {
  const now = new Date();
  const s = sessionPhase(now, ctx.cfg);
  if (s.phase === 'closed') return;

  const [account, posList] = await Promise.all([
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/account'),
    apiJson(ctx.baseUrl, ctx.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('account equity unavailable');

  const positions = {};
  for (const p of posList.items ?? []) {
    const qty = Number(p.qty ?? 0);
    if (qty === 0) continue;
    positions[String(p.symbol)] = {
      qty,
      rawQty: String(p.qty),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
    };
  }

  // Flatten only once per day: after the first successful pass, the positions are empty.
  if (s.phase === 'flatten' && ctx.state.flatDay === s.dayKey && Object.keys(positions).length === 0) return;

  const features = {};
  for (const symbol of ctx.symbols) {
    try {
      const bars = await fetchBars(symbol, ctx.log);
      const f = symbolFeatures(bars, ctx.cfg);
      if (f) features[symbol] = f;
    } catch (err) {
      ctx.log(`${symbol}: price feed error: ${err.message}`);
    }
  }
  if (Object.keys(features).length === 0) {
    ctx.log('no fresh price features; skipping this tick');
    return;
  }

  const plan = planOrders({
    positions,
    featuresBySymbol: features,
    equity,
    phase: s.phase,
    commit8: ctx.commit8,
    seq: ctx.state.seq,
    cfg: ctx.cfg,
  });

  for (const o of plan.orders) {
    const r = o.request;
    const what = r.side === 'buy' ? `buy $${r.notional}` : `sell ${r.qty}`;
    if (ctx.dryRun) {
      ctx.log(`DRY ${what} ${r.symbol} id=${r.client_order_id} (phase ${s.phase})`);
      continue;
    }
    try {
      const accepted = await apiJson(ctx.baseUrl, ctx.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(r),
      });
      const st = accepted.order?.status ?? 'unknown';
      const filled = accepted.order?.filled_qty ?? '0';
      ctx.log(`${what} ${r.symbol} id=${r.client_order_id} order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${st} filled=${filled}`);
    } catch (err) {
      ctx.log(`${what} ${r.symbol} id=${r.client_order_id} FAILED: ${err.message}`);
    }
    ctx.state.seq = o.seq;
    saveState(ctx.stateFile, ctx.state);
    await sleep(1200);
  }

  if (s.phase === 'flatten' && Object.keys(positions).length > 0) {
    ctx.state.flatDay = s.dayKey;
    saveState(ctx.stateFile, ctx.state);
  }
  if (plan.orders.length === 0) {
    ctx.log(`tick ${s.dayKey} ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')} ET: no order (${s.phase})`);
  }
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY is required');
  if (!COMMIT8_RE.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex characters');
  const symbols = (process.env.TRADE_SYMBOLS ?? DEFAULT_SYMBOLS.join(',')).split(',').map((x) => x.trim()).filter(Boolean);
  // Core sleeve symbols must be present when the list includes them.
  for (const c of CORE_SYMBOLS) if (!symbols.includes(c)) symbols.push(c);
  const stateFile = process.env.BOT_STATE_FILE?.trim() || resolve(homedir(), '.meridian-drift-state.json');
  const logFile = process.env.BOT_LOG_FILE?.trim() || resolve(homedir(), '.meridian-drift-bot.log');
  const log = makeLogger(logFile);
  const ctx = {
    baseUrl,
    apiKey,
    commit8,
    symbols,
    stateFile,
    log,
    dryRun: process.env.DRY_RUN === '1',
    cfg: DEFAULTS,
    state: loadState(stateFile),
  };
  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC ?? '120'));
  const once = process.env.ONCE === '1';
  log(`Meridian Drift bot start: symbols=${symbols.join(',')} commit8=${commit8} seq=${ctx.state.seq} dryRun=${ctx.dryRun} poll=${pollSec}s`);
  while (true) {
    try {
      await runTick(ctx);
    } catch (err) {
      log(`tick error: ${err.message}`);
    }
    if (once) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
