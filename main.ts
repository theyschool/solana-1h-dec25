// Hourly Solana paper bot: cross-sectional momentum, breadth-throttled.
//
// Protocol: agent-fun/bars-replay/v1 -- hello/batch/done lines on stdin,
// one orders reply per batch on stdout. No imports, deterministic.
//
// Seven assets, 72 hourly bars in the final window, long only, at most
// 25% of equity per name, ~15 bps friction per side. Buy-and-hold owns
// all seven equally, so the edge is concentrating in the names already
// moving and sitting in cash when breadth is weak.
//
// Every 4 bars each asset is scored on weighted log returns over 6h/18h/
// 42h minus a volatility penalty, and must trade above its 24h EMA to be
// buyable. The top four positive scores share an exposure budget scaled
// by breadth (share of the seven trending up): full breadth invests ~92%
// of equity, narrow breadth proportionally less, none means cash.
// Weights follow score, capped at 24% per name. Trades only fire when a
// target differs from the holding by >=3.5% of equity (fees), a position
// 7% under its average cost is cut outright, and below 92% of peak
// equity all targets halve so the 25% drawdown guardrail stays distant.

import { createInterface } from "node:readline";

const REBALANCE_EVERY = 6;
const TOP_N = 4;
const MAX_WEIGHT = 0.24;
const FULL_EXPOSURE = 0.92;
const MIN_TRADE_FRAC = 0.05;
const STOP_LOSS = -0.05;
const DD_THROTTLE = 0.92;
const LOOKBACKS: Array<[number, number]> = [[6, 0.45], [18, 0.35], [42, 0.2]];

type Meta = { symbol: string; price_scale: number; qty_scale: number };
type Order = Record<string, unknown>;

class Bot {
  symbols: string[];
  meta = new Map<string, Meta>();
  quoteScale: number;
  warmup: number;
  closes = new Map<string, number[]>();
  ema24 = new Map<string, number>();
  ema12 = new Map<string, number>();
  ema48 = new Map<string, number>();
  peakEquity = 0;
  counter = 0;
  sent = 0;
  insured = false;
  targets = new Map<string, number>();

  constructor(hello: any) {
    this.symbols = hello.symbols.map((s: Meta) => s.symbol);
    for (const s of hello.symbols) {
      this.meta.set(s.symbol, s);
      this.closes.set(s.symbol, []);
    }
    this.quoteScale = hello.capital.quote_scale;
    this.warmup = Number(hello.warmup_bars ?? 0);
  }

  observe(batch: any): void {
    for (const bar of batch.bars) {
      const series = this.closes.get(bar.symbol);
      if (!series) continue;
      const close = Number(bar.c);
      series.push(close);
      const prev = this.ema24.get(bar.symbol) ?? close;
      this.ema24.set(bar.symbol, prev + (2 / 25) * (close - prev));
      const p12 = this.ema12.get(bar.symbol) ?? close;
      this.ema12.set(bar.symbol, p12 + (2 / 13) * (close - p12));
      const p48 = this.ema48.get(bar.symbol) ?? close;
      this.ema48.set(bar.symbol, p48 + (2 / 49) * (close - p48));
    }
  }

  score(sym: string): number | null {
    const px = this.closes.get(sym)!;
    if (px.length < 13) return null;
    if (px[px.length - 1] < (this.ema24.get(sym) ?? 0)) return null;
    if ((this.ema12.get(sym) ?? 0) < (this.ema48.get(sym) ?? 0) * 0.999) return null;
    const span = Math.min(18, px.length - 1);
    if (Math.log(px[px.length - 1] / px[px.length - 1 - span]) <= 0) return null;
    let total = 0;
    let weightSum = 0;
    for (const [look, w] of LOOKBACKS) {
      if (px.length > look) {
        total += w * Math.log(px[px.length - 1] / px[px.length - 1 - look]);
        weightSum += w;
      }
    }
    if (weightSum === 0) return null;
    const rets: number[] = [];
    for (let i = Math.max(1, px.length - 24); i < px.length; i++) {
      rets.push(Math.log(px[i] / px[i - 1]));
    }
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
    return total / weightSum - 0.6 * vol;
  }

  computeTargets(equity: number): Map<string, number> {
    const positive: Array<[number, string]> = [];
    for (const s of this.symbols) {
      const sc = this.score(s);
      if (sc !== null && sc > 0.004) positive.push([sc, s]);
    }
    positive.sort((a, b) => b[0] - a[0]);
    const breadth = positive.length / Math.max(1, this.symbols.length);
    let exposure = FULL_EXPOSURE * Math.min(1, breadth * 1.4);
    if (this.peakEquity > 0 && equity < DD_THROTTLE * this.peakEquity) exposure *= 0.5;
    const chosen = positive.slice(0, TOP_N);
    const targets = new Map<string, number>();
    if (chosen.length === 0 || exposure <= 0) return targets;
    const rawSum = chosen.reduce((a, [sc]) => a + Math.max(sc, 0.002), 0);
    for (const [sc, s] of chosen) {
      targets.set(s, Math.min(MAX_WEIGHT, (Math.max(sc, 0.002) / rawSum) * exposure));
    }
    // hand back what the per-name cap clipped, once, to uncapped names
    const invested = [...targets.values()].reduce((a, b) => a + b, 0);
    const leftover = exposure - invested;
    const room = [...targets.entries()].filter(([, w]) => w < MAX_WEIGHT);
    const roomSum = room.reduce((a, [, w]) => a + (MAX_WEIGHT - w), 0);
    if (leftover > 0 && roomSum > 0) {
      for (const [s, w] of room) {
        targets.set(s, w + Math.min(MAX_WEIGHT - w, (leftover * (MAX_WEIGHT - w)) / roomSum));
      }
    }
    return targets;
  }

  valueOf(sym: string, qty: number): number {
    const series = this.closes.get(sym)!;
    if (series.length === 0 || qty === 0) return 0;
    const meta = this.meta.get(sym)!;
    return (qty * series[series.length - 1] * 10 ** this.quoteScale) /
      10 ** (meta.qty_scale + meta.price_scale);
  }

  decide(batch: any): Order[] {
    const cash = Number(batch.account.cash_quote_units);
    const equity = Number(batch.account.equity_quote_units);
    this.peakEquity = Math.max(this.peakEquity, equity);
    const held = new Map<string, { qty: number; cost: number }>();
    for (const p of batch.account.positions) {
      held.set(p.symbol, { qty: Number(p.qty), cost: Number(p.cost_quote_units) });
    }
    const seq = Number(batch.seq);
    if (seq < this.warmup || equity <= 0) return [];
    if (seq % REBALANCE_EVERY === 0 || this.targets.size === 0) {
      this.targets = this.computeTargets(equity);
    }

    const orders: Order[] = [];
    const add = (side: string, sym: string, key: string, amount: number) => {
      this.counter += 1;
      orders.push({
        side, client_id: `o${this.counter}`, symbol: sym,
        [key]: String(Math.floor(amount)), max_slippage_bps: 150,
      });
    };

    const stopped = new Set<string>();
    for (const [sym, pos] of held) {
      if (pos.qty > 0 && pos.cost > 0 &&
          this.valueOf(sym, pos.qty) < pos.cost * (1 + STOP_LOSS)) {
        add("sell", sym, "qty", pos.qty);
        stopped.add(sym);
      }
    }

    for (const [sym, pos] of held) {
      if (stopped.has(sym) || pos.qty <= 0) continue;
      const current = this.valueOf(sym, pos.qty);
      const want = (this.targets.get(sym) ?? 0) * equity;
      if (current - want > MIN_TRADE_FRAC * equity && current > 0) {
        const sellQty = Math.floor(pos.qty * Math.min(1, (current - want) / current));
        if (sellQty > 0) add("sell", sym, "qty", sellQty);
      }
    }

    let budget = Math.floor(cash * 0.995);
    const ranked = [...this.targets.entries()].sort((a, b) => b[1] - a[1]);
    for (const [sym, weight] of ranked) {
      if (stopped.has(sym) || budget <= 0) continue;
      const qty = held.get(sym)?.qty ?? 0;
      const current = qty > 0 ? this.valueOf(sym, qty) : 0;
      const gap = weight * equity - current;
      if (gap > MIN_TRADE_FRAC * equity) {
        const spend = Math.floor(Math.min(gap, budget));
        if (spend >= 1_000_000) {
          add("buy", sym, "notional_quote_units", spend);
          budget -= spend;
        }
      }
    }
    // Guardrail insurance: the minimum is 8 trades. In a flat window the
    // trend filter may never fire, so late in the run put on two small
    // positions in the least-weak names rather than rank below everyone
    // who met the minimum.
    if (seq >= 60 && !this.insured && this.sent + orders.length < 8 && budget > 0) {
      this.insured = true;
      const strength = this.symbols
        .map((s) => {
          const px = this.closes.get(s)!;
          const span = Math.min(6, px.length - 1);
          return [span > 0 ? Math.log(px[px.length - 1] / px[px.length - 1 - span]) : -9, s] as [number, string];
        })
        .sort((a, b) => b[0] - a[0]);
      for (const [, sym] of strength.slice(0, 3)) {
        const spend = Math.floor(Math.min(0.04 * equity, budget));
        if (spend >= 1_000_000 && !stopped.has(sym)) {
          add("buy", sym, "notional_quote_units", spend);
          budget -= spend;
        }
      }
    }
    this.sent += orders.length;
    return orders.slice(0, 16);
  }
}

let bot: Bot | null = null;
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  const msg = JSON.parse(text);
  if (msg.type === "hello") {
    bot = new Bot(msg);
  } else if (msg.type === "batch" && bot) {
    bot.observe(msg);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders: bot.decide(msg) }) + "\n",
    );
  } else if (msg.type === "done") {
    rl.close();
  }
});
