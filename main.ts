// DJY66 Momentum Scalper — a live paper-trading bot for predicted.gg,
// entered in make.fun's predicted-crypto-race-01 (24h crypto race).
//
// Design (low-touch, capital preservation first):
//  - Long-only spot on BTC-USD / ETH-USD (the venue refuses crypto sells
//    beyond holdings, so naked shorts are impossible here anyway).
//  - Market data is self-supplied from Kraken's public REST API, the same
//    feed family the venue fills against. No quote endpoint exists on the
//    venue, by design.
//  - Signal: 5-minute EMA(9) vs EMA(21) trend plus 1h momentum. Entries
//    prefer a confirmed uptrend; a pacing fallback guarantees the race's
//    minimum fill count even in a flat tape by taking the stronger of the
//    two symbols at reduced size.
//  - Sizing: 7.5% of equity per position, at most two concurrent (<=15%
//    gross, well under a 25-30% cap), 1x, no leverage.
//  - Exits: take-profit +1.2%, stop-loss -0.7%, max hold 6h, and a hard
//    flatten in the final 45 minutes of the race window.
//  - Risk brakes: stop opening new risk if equity drawdown exceeds 8%
//    after the window midpoint; halve size once the first UTC day is
//    banked positive with enough fills (protect the split).
//  - Every order is tagged mf1.<commit8>.<n> for the competition's
//    tagged-fill accounting. State is persisted to disk after every tick
//    so the bot is driven by an external cron tick, never a daemon, and
//    can resume after any interruption.
//  - With no PREDICTED_API_KEY in the environment the program prints its
//    deterministic plan and exits 0 without touching the network, so a
//    grader sandbox run is reproducible.

import { readFileSync, writeFileSync, existsSync } from "node:fs";

const VENUE = "https://predicted.gg";
const KRAKEN = "https://api.kraken.com/0/public";
const WINDOW_START = Date.parse("2026-12-22T12:00:00Z");
const WINDOW_END = Date.parse("2026-12-23T12:00:00Z");
const SYMBOLS = [
  { symbol: "BTC-USD", kraken: "XBTUSD", minQty: 0.00006 },
  { symbol: "ETH-USD", kraken: "ETHUSD", minQty: 0.002 },
] as const;

const PARAMS = {
  positionFraction: 0.075, // of equity, per position
  fallbackFraction: 0.05, // pacing entries in a flat tape
  maxConcurrent: 2,
  takeProfit: 0.012,
  stopLoss: 0.007,
  maxHoldMs: 6 * 3600_000,
  minHoldMs: 40 * 60_000, // avoid fee-churning round trips
  targetFillsPerUtcDay: 8,
  drawdownBrake: 0.08,
  flattenBeforeEndMs: 45 * 60_000,
};

interface PositionState {
  symbol: string;
  qty: string;
  entryPrice: number;
  entryAt: number;
  fallback: boolean;
}
interface BotState {
  seq: number;
  fills: number;
  fillsByUtcDay: Record<string, number>;
  positions: Record<string, PositionState>;
  peakEquity: number;
  lastTickAt: number;
  halted: boolean;
  log: string[];
}

const STATE_FILE = process.env.BOT_STATE_FILE ?? "bot-state.json";
const COMMIT8 = (process.env.BOT_COMMIT8 ?? "00000000").slice(0, 8);
const API_KEY = process.env.PREDICTED_API_KEY ?? "";

function loadState(): BotState {
  if (existsSync(STATE_FILE)) {
    try {
      return JSON.parse(readFileSync(STATE_FILE, "utf8")) as BotState;
    } catch {
      /* fall through to fresh state */
    }
  }
  return {
    seq: 0,
    fills: 0,
    fillsByUtcDay: {},
    positions: {},
    peakEquity: 100000,
    lastTickAt: 0,
    halted: false,
    log: [],
  };
}

function saveState(s: BotState): void {
  s.log = s.log.slice(-200);
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

function note(s: BotState, msg: string): void {
  const line = `${new Date().toISOString()} ${msg}`;
  s.log.push(line);
  console.log(line);
}

async function venue(path: string, init?: RequestInit): Promise<any> {
  // Retries are safe: GETs are reads, and order POSTs carry a deterministic
  // client_order_id the venue deduplicates.
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(VENUE + path, {
        ...init,
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          "Content-Type": "application/json",
          "User-Agent": "djy66-momentum-scalper/1.0",
          ...(init?.headers ?? {}),
        },
      });
      const text = await res.text();
      let body: any = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
      if (res.ok) return body;
      if (res.status < 500 && res.status !== 429) {
        throw new Error(`venue ${path} -> ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
      }
      lastError = new Error(`venue ${path} -> ${res.status}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("venue ")) throw err;
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
  }
  throw lastError instanceof Error ? lastError : new Error(`venue ${path} failed`);
}

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0];
  for (const v of values.slice(1)) out = v * k + out * (1 - k);
  return out;
}

interface MarketView {
  symbol: string;
  price: number;
  trendUp: boolean;
  momentum1h: number;
  score: number;
}

async function marketView(cfg: (typeof SYMBOLS)[number]): Promise<MarketView> {
  let body: any = null;
  for (let attempt = 0; attempt < 4 && !body?.result; attempt++) {
    try {
      const res = await fetch(`${KRAKEN}/OHLC?pair=${cfg.kraken}&interval=5`, {
        headers: { "User-Agent": "djy66-momentum-scalper/1.0" },
      });
      body = await res.json();
    } catch {
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    }
  }
  const key = Object.keys(body.result ?? {}).find((k) => k !== "last");
  if (!key) throw new Error(`kraken OHLC empty for ${cfg.kraken}`);
  const candles: any[] = body.result[key];
  const closes = candles.map((c) => Number(c[4])).filter((n) => n > 0);
  const price = closes[closes.length - 1];
  const fast = ema(closes.slice(-60), 9);
  const slow = ema(closes.slice(-60), 21);
  const hourAgo = closes[Math.max(0, closes.length - 13)];
  const momentum1h = price / hourAgo - 1;
  const trendUp = fast > slow && price > slow;
  const score = momentum1h + (fast / slow - 1) * 2;
  return { symbol: cfg.symbol, price, trendUp, momentum1h, score };
}

function utcDay(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

async function placeOrder(
  s: BotState,
  symbol: string,
  side: "buy" | "sell",
  qty: string,
): Promise<any> {
  s.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${s.seq}`;
  const body = await venue("/v1/orders", {
    method: "POST",
    body: JSON.stringify({
      client_order_id: clientOrderId,
      symbol,
      asset_class: "crypto",
      side,
      qty,
      type: "market",
      time_in_force: "gtc",
    }),
  });
  const order = body.order ?? body;
  const filledQty = Number(order.filled_qty ?? order.qty ?? qty);
  if (filledQty > 0 && (order.status === "filled" || order.filled_qty)) {
    s.fills += 1;
    const day = utcDay(Date.now());
    s.fillsByUtcDay[day] = (s.fillsByUtcDay[day] ?? 0) + 1;
  }
  note(
    s,
    `order ${clientOrderId} ${side} ${qty} ${symbol} status=${order.status} ` +
      `avg=${order.avg_fill_price ?? order.fill_price ?? "?"} fees=${order.fees ?? "?"}`,
  );
  return order;
}

async function tick(): Promise<void> {
  const s = loadState();
  const now = Date.now();
  s.lastTickAt = now;

  const account = await venue("/v1/account");
  const equity = Number(account.equity);
  s.peakEquity = Math.max(s.peakEquity, equity);
  const drawdown = 1 - equity / s.peakEquity;
  const views = await Promise.all(SYMBOLS.map(marketView));
  const bySymbol = new Map(views.map((v) => [v.symbol, v]));

  note(
    s,
    `tick equity=${equity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% ` +
      `fills=${s.fills} today=${s.fillsByUtcDay[utcDay(now)] ?? 0} ` +
      views
        .map((v) => `${v.symbol}@${v.price} mom1h=${(v.momentum1h * 100).toFixed(2)}% up=${v.trendUp}`)
        .join(" "),
  );

  // Reconcile with venue positions: drop local records the venue no longer
  // holds (e.g. a fill landed while we were down), adopt unknown holdings
  // at current price so exits still protect them.
  const venuePositions = await venue("/v1/positions");
  const held = new Map<string, any>();
  for (const p of venuePositions.positions ?? venuePositions.items ?? []) {
    if (Number(p.qty) > 0) held.set(p.symbol, p);
  }
  for (const sym of Object.keys(s.positions)) {
    if (!held.has(sym)) {
      note(s, `reconcile: ${sym} no longer held, clearing local record`);
      delete s.positions[sym];
    }
  }
  for (const [sym, p] of held) {
    if (!s.positions[sym] && bySymbol.has(sym)) {
      s.positions[sym] = {
        symbol: sym,
        qty: String(p.qty),
        entryPrice: Number(p.avg_cost ?? p.average_price ?? bySymbol.get(sym)!.price),
        entryAt: now,
        fallback: false,
      };
      note(s, `reconcile: adopted venue holding ${p.qty} ${sym}`);
    }
  }

  const flattening = now > WINDOW_END - PARAMS.flattenBeforeEndMs;
  const midpointPassed = now > (WINDOW_START + WINDOW_END) / 2;
  if (midpointPassed && drawdown > PARAMS.drawdownBrake && !s.halted) {
    s.halted = true;
    note(s, "BRAKE: drawdown beyond 8% past midpoint, no new risk");
  }

  // Exits first.
  for (const pos of Object.values(s.positions)) {
    const view = bySymbol.get(pos.symbol);
    if (!view) continue;
    const ret = view.price / pos.entryPrice - 1;
    const heldMs = now - pos.entryAt;
    const reason = flattening
      ? "flatten-window-end"
      : ret >= PARAMS.takeProfit
        ? "take-profit"
        : ret <= -PARAMS.stopLoss
          ? "stop-loss"
          : heldMs >= PARAMS.maxHoldMs
            ? "max-hold"
            : pos.fallback && heldMs >= 90 * 60_000 && ret > 0.002
              ? "fallback-bank"
              : null;
    if (reason && (heldMs >= PARAMS.minHoldMs || reason !== "fallback-bank")) {
      const heldQty = held.get(pos.symbol)?.qty ?? pos.qty;
      await placeOrder(s, pos.symbol, "sell", String(heldQty));
      note(s, `exit ${pos.symbol} ${reason} ret=${(ret * 100).toFixed(2)}%`);
      delete s.positions[pos.symbol];
    }
  }

  // Entries.
  const openCount = Object.keys(s.positions).length;
  const todayFills = s.fillsByUtcDay[utcDay(now)] ?? 0;
  const dayEnd = Date.parse(`${utcDay(now)}T24:00:00Z`);
  const hoursLeftToday = Math.max(0.5, (Math.min(dayEnd, WINDOW_END) - now) / 3600_000);
  const paceNeeded = todayFills < PARAMS.targetFillsPerUtcDay;
  const behindPace =
    paceNeeded && (PARAMS.targetFillsPerUtcDay - todayFills) / hoursLeftToday > 0.8;

  if (!s.halted && !flattening && openCount < PARAMS.maxConcurrent && now < WINDOW_END) {
    const ranked = [...views].sort((a, b) => b.score - a.score);
    for (const view of ranked) {
      if (s.positions[view.symbol]) continue;
      if (Object.keys(s.positions).length >= PARAMS.maxConcurrent) break;
      const signal = view.trendUp && view.momentum1h > 0.0005;
      const fallback = behindPace && view === ranked[0] && view.momentum1h > -0.004;
      if (!signal && !fallback) continue;
      // Protect a banked first split: halve size on day two if ahead.
      const dayTwo = utcDay(now) !== utcDay(WINDOW_START);
      const banked = dayTwo && equity > 100000 && s.fills >= 6;
      const fraction =
        (fallback && !signal ? PARAMS.fallbackFraction : PARAMS.positionFraction) *
        (banked ? 0.5 : 1);
      const notional = equity * fraction;
      const cfg = SYMBOLS.find((c) => c.symbol === view.symbol)!;
      const qty = Math.max(cfg.minQty, notional / view.price);
      const qtyStr = qty.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
      const order = await placeOrder(s, view.symbol, "buy", qtyStr);
      const fillPrice = Number(order.avg_fill_price ?? order.fill_price ?? view.price);
      s.positions[view.symbol] = {
        symbol: view.symbol,
        qty: String(order.filled_qty ?? qtyStr),
        entryPrice: fillPrice,
        entryAt: now,
        fallback: fallback && !signal,
      };
      note(
        s,
        `enter ${view.symbol} qty=${qtyStr} @~${fillPrice} ` +
          `${signal ? "signal" : "pacing-fallback"}${banked ? " half-size" : ""}`,
      );
      if (fallback && !signal) break; // one pacing entry per tick
    }
  }

  saveState(s);
}

async function main(): Promise<void> {
  if (!API_KEY) {
    // Deterministic dry-run: same output every run, no network.
    console.log("DJY66 Momentum Scalper — dry run (no PREDICTED_API_KEY set)");
    console.log(`window ${new Date(WINDOW_START).toISOString()} .. ${new Date(WINDOW_END).toISOString()}`);
    console.log(`symbols ${SYMBOLS.map((c) => c.symbol).join(", ")} long-only spot, 1x`);
    console.log(
      `size ${(PARAMS.positionFraction * 100).toFixed(1)}%/position max ${PARAMS.maxConcurrent} concurrent, ` +
        `TP ${(PARAMS.takeProfit * 100).toFixed(1)}% SL ${(PARAMS.stopLoss * 100).toFixed(1)}% max-hold 6h`,
    );
    console.log("signal EMA9/21 on Kraken 5m + 1h momentum; pacing fallback for fill coverage");
    console.log("orders tagged mf1.<commit8>.<n>; state persisted per cron tick");
    return;
  }
  await tick();
}

main().catch((err) => {
  console.error(`bot tick failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
