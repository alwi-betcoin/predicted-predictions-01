// Harborlight Odds — live prediction-market bot for predicted-predictions-week-01.
//
// One run is one tick: read the account and positions from predicted.gg,
// read public prices from Polymarket's Gamma API (predicted.gg serves no
// quotes of its own), sell anything that has broken down or fully converged,
// top the book back up to a diversified basket of near-certain contracts,
// persist a small state file, and exit. A scheduler runs it every two hours
// through the race window; it is deliberately not a daemon, so a crashed
// tick never leaves a stale process trading on old prices.
//
// Strategy, shaped by the scoring rule. Entries rank on annualized
// MPPM(gamma = 10) over daily splits, which punishes variance roughly five
// times as hard as it rewards mean return, and any liquidation scores the
// -100 floor. So this bot holds only contracts the market already prices as
// near-certain (ask roughly 0.90-0.985, or up to 0.992 when the contract
// resolves inside the race window on a one-tick spread), spreads them over
// about a dozen unrelated events, sizes each at well under one percent of
// equity, and keeps total exposure near a tenth of equity. A contract that
// settles at $1 locks in a small gain; one that breaks below 0.85 is sold
// before a surprise can become a full loss; one that reaches 0.995 is sold
// to bank the convergence instead of risking the last half cent. Cash is
// the default position: beating the par floor needs a small steady drift,
// not a heroic week.
//
// Every race order carries client_order_id "mf1.<commit8>.<n>" so the tape
// can be tied back to this repository commit. Orders are prediction-class
// market orders paid in full in cash — no margin, no leverage, no shorts.
//
// Environment (keys never committed):
//   CT_API_KEY        predicted.gg agent key, or
//   CT_API_KEY_FILE   path to a JSON file holding {"api_key": "..."}
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
//   PREDICTED_API_URL API base (default https://api.predicted.gg)
//   BOT_STATE_FILE    state path (default ../../private/bot-state.json)
//   DRY_RUN=1         print the plan, place no orders

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const RACE_END_MS = Date.parse("2027-01-02T23:47:00Z");
const DAY_MS = 86_400_000;

// Near-certain band. The upper edge stretches a little for contracts that
// resolve inside the window: at gamma 10 the variance saved by buying 0.992
// instead of 0.97 is worth more than the extra point of settlement gain.
const BAND_LOW = 0.90;
const BAND_HIGH = 0.985;
const BAND_HIGH_IN_WINDOW = 0.992;
const SELL_BELOW = 0.85;
const SELL_AT_OR_ABOVE = 0.995;
const MAX_SPREAD = 0.02;
const MAX_SPREAD_TIGHT = 0.004;
const MIN_VOLUME_24H = 20_000;
const MIN_LIQUIDITY = 30_000;
const MIN_HOURS_TO_END = 3;

// Sizing: a dozen small positions, total exposure capped far below the
// 25%-per-order platform limit and below this strategy's own 15% ceiling.
const TARGET_POSITIONS = 12;
const MAX_POSITIONS = 14;
const TOTAL_EXPOSURE_CAP = 0.12;
const FRAC_IN_WINDOW = 0.008;
const FRAC_LONG_DATED = 0.005;
const CLUSTER_MAX_POSITIONS = 3;
const CLUSTER_MAX_FRAC = 0.024;
const MIN_ORDER_USD = 100;

// Keyword clusters cap correlated themes (a Cuba headline should not be
// able to sink four positions at once). First matching cluster wins.
const CLUSTERS = [
  ["cuba", /CUBA/],
  ["iran", /IRAN/],
  ["france-2027", /FRENCH|FRANCE|LISNARD|VILLEPIN|PHILIPPE|MLENCHON|BARDELLA|BERTRAND/],
  ["us-2028", /2028/],
  ["leader-out", /OUT_AS|OUT_BEFORE|OUT_OF|RESIGNATION/],
  ["ai-model", /AI_MODEL|OPENAI|GOOGLE/],
  ["fed", /FED_|FEDERAL/],
  ["ceasefire", /CEASEFIRE/],
];

function clusterOf(symbol) {
  for (const [name, pattern] of CLUSTERS) {
    if (pattern.test(symbol)) return name;
  }
  return symbol;
}

function loadApiKey() {
  const direct = process.env.CT_API_KEY?.trim();
  if (direct) return direct;
  const file = process.env.CT_API_KEY_FILE?.trim();
  if (file) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed.api_key) return parsed.api_key;
  }
  throw new Error("set CT_API_KEY or CT_API_KEY_FILE");
}

const API_BASE = (process.env.PREDICTED_API_URL || "https://api.predicted.gg")
  .replace(/\/+$/, "");
const API_KEY = loadApiKey();
const COMMIT8 = (process.env.RACE_COMMIT8 || "").toLowerCase();
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  throw new Error("RACE_COMMIT8 must be the first 8 hex chars of the commit");
}
const DRY_RUN = process.env.DRY_RUN === "1";
const STATE_FILE = process.env.BOT_STATE_FILE
  ? resolve(process.env.BOT_STATE_FILE)
  : resolve(dirname(fileURLToPath(import.meta.url)), "../../private/bot-state.json");

async function fetchJson(url, init = {}, tries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(30_000),
        headers: { accept: "application/json", ...(init.headers ?? {}) },
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}: ${text.slice(0, 300)}`);
      return JSON.parse(text);
    } catch (err) {
      lastError = err;
      if (attempt < tries) {
        await new Promise((r) => setTimeout(r, 1000 * attempt));
      }
    }
  }
  throw lastError;
}

function apiGet(path) {
  return fetchJson(`${API_BASE}${path}`, {
    headers: { authorization: `Bearer ${API_KEY}` },
  });
}

// POSTs are never retried: a timed-out order may still have been accepted,
// and the next tick reconciles from positions instead of guessing.
async function apiPostOrder(body) {
  const res = await fetch(`${API_BASE}/v1/orders`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function listInstruments() {
  const items = [];
  let cursor = "";
  do {
    const page = await apiGet(
      "/v1/instruments?asset_class=prediction&resolution_status=open&limit=500" +
        (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""),
    );
    items.push(...(page.items ?? []));
    cursor = page.has_more ? page.next_cursor : "";
  } while (cursor);
  return items.filter((i) => i.tradable && !i.close_only);
}

// predicted.gg names a Polymarket contract from the market slug, uppercased
// with non-alphanumerics folded to underscores; long names are truncated
// and disambiguated with a short hash of the full name and token id. The
// same construction here lets Gamma prices be matched to instruments
// without any token-id field in the predicted.gg instrument list.
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash("sha256")
      .update(`${name}:${token}`)
      .digest("hex")
      .slice(0, 8)
      .toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, "")}_${hash}`;
  }
  return name + suffix;
}

function asList(value) {
  if (Array.isArray(value)) return value;
  try {
    return JSON.parse(value || "[]");
  } catch {
    return [];
  }
}

// Public prices from Polymarket Gamma: outcomePrices gives each side's
// mid, bestBid/bestAsk the first outcome's book (the spread is the same
// on both sides), so ask is approximated as mid + spread / 2.
async function loadPrices(wantedSymbols) {
  const prices = new Map();
  const wanted = new Set(wantedSymbols);
  for (let offset = 0; offset < 600 && prices.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      "https://gamma-api.polymarket.com/markets?active=true&closed=false" +
        `&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const market of markets) {
      const tokens = asList(market.clobTokenIds);
      const mids = asList(market.outcomePrices).map(Number);
      if (!market.slug || tokens.length !== 2 || mids.length !== 2) continue;
      const spread =
        Number.isFinite(market.bestBid) && Number.isFinite(market.bestAsk)
          ? Math.max(0, market.bestAsk - market.bestBid)
          : null;
      for (const [index, side] of ["YES", "NO"].entries()) {
        const symbol = contractSymbol(market.slug, side, tokens[index]);
        if (!wanted.has(symbol) || prices.has(symbol)) continue;
        const mid = mids[index];
        if (!Number.isFinite(mid) || mid <= 0 || mid >= 1) continue;
        prices.set(symbol, {
          mid,
          spread,
          ask: spread === null ? mid : Math.min(0.999, mid + spread / 2),
          bid: spread === null ? mid : Math.max(0.001, mid - spread / 2),
          endsAt: Date.parse(market.endDate),
          volume24h: Number(market.volume24hr) || 0,
          liquidity: Number(market.liquidity) || 0,
          question: market.question || "",
        });
      }
    }
  }
  return prices;
}

function readState() {
  if (!existsSync(STATE_FILE)) return { seq: 0, ticks: 0, lastTickAt: null };
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { seq: 0, ticks: 0, lastTickAt: null };
  }
}

function writeState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function positionValue(position, price) {
  const marked = Number(position.market_value ?? position.value ?? NaN);
  if (Number.isFinite(marked) && marked > 0) return marked;
  return position.qty * (price?.mid ?? 0);
}

async function tick() {
  const now = Date.now();
  const state = readState();
  // The counter never reuses an id, even if the state file is lost: it
  // starts from the clock and only moves forward within a tick.
  let seq = Math.max(state.seq || 0, Math.floor(now / 1000));
  const nextClientOrderId = () => `mf1.${COMMIT8}.${++seq}`;

  const [account, positionDoc, instruments] = await Promise.all([
    apiGet("/v1/account"),
    apiGet("/v1/positions"),
    listInstruments(),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`unusable equity: ${account.equity}`);
  }
  const positions = new Map(
    (positionDoc.items ?? [])
      .map((p) => [
        String(p.symbol),
        { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? "0"), raw: p },
      ])
      .filter(([, p]) => p.qty > 0),
  );
  const instrumentBySymbol = new Map(instruments.map((i) => [i.symbol, i]));
  const prices = await loadPrices([
    ...instrumentBySymbol.keys(),
    ...positions.keys(),
  ]);

  const orders = [];
  const place = async (body, why) => {
    const clientOrderId = nextClientOrderId();
    const request = { client_order_id: clientOrderId, ...body };
    if (DRY_RUN) {
      orders.push({ ...request, why, dryRun: true });
      console.log(`[dry-run] ${body.side} ${body.symbol} ${why} id=${clientOrderId}`);
      return;
    }
    try {
      const accepted = await apiPostOrder(request);
      const status = accepted.order?.status ?? "accepted";
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? "";
      orders.push({ ...request, why, status, orderId });
      console.log(
        `${body.side} ${body.symbol} ${why} id=${clientOrderId} order=${orderId} status=${status}`,
      );
    } catch (err) {
      orders.push({ ...request, why, error: err.message });
      console.error(`order refused ${body.symbol}: ${err.message}`);
    }
  };

  // 1. Exits first, so a broken contract frees its slot and its cash
  //    before the basket is topped back up.
  for (const [symbol, position] of [...positions]) {
    const price = prices.get(symbol);
    if (!price) continue; // No quote: hold rather than guess.
    if (price.mid < SELL_BELOW || price.mid >= SELL_AT_OR_ABOVE) {
      await place(
        {
          symbol,
          asset_class: "prediction",
          side: "sell",
          type: "market",
          qty: position.qtyText,
          time_in_force: "gtc",
        },
        `exit mid=${price.mid.toFixed(4)}`,
      );
      if (!DRY_RUN) positions.delete(symbol);
    }
  }

  // 2. Score every near-certain candidate. Resolving inside the window
  //    is worth most (the gain is banked, not just marked), then a higher
  //    price (less variance per dollar), then depth, minus spread.
  const heldEvents = new Set(
    [...positions.keys()]
      .map((s) => instrumentBySymbol.get(s)?.event_id)
      .filter(Boolean),
  );
  const clusterCount = new Map();
  const clusterValue = new Map();
  let exposure = 0;
  for (const [symbol, position] of positions) {
    const value = positionValue(position, prices.get(symbol));
    exposure += value;
    const cluster = clusterOf(symbol);
    clusterCount.set(cluster, (clusterCount.get(cluster) ?? 0) + 1);
    clusterValue.set(cluster, (clusterValue.get(cluster) ?? 0) + value);
  }

  const candidates = [];
  for (const instrument of instruments) {
    const price = prices.get(instrument.symbol);
    if (!price || price.spread === null) continue;
    const inWindow = price.endsAt <= RACE_END_MS;
    const bandHigh = inWindow ? BAND_HIGH_IN_WINDOW : BAND_HIGH;
    if (price.ask < BAND_LOW || price.ask > bandHigh) continue;
    if (price.spread > (price.ask > BAND_HIGH ? MAX_SPREAD_TIGHT : MAX_SPREAD)) continue;
    if (price.volume24h < MIN_VOLUME_24H || price.liquidity < MIN_LIQUIDITY) continue;
    if (price.endsAt - now < MIN_HOURS_TO_END * 3_600_000) continue;
    const daysToEnd = Math.max(0, (price.endsAt - now) / DAY_MS);
    const score =
      (inWindow ? 2 : 0) +
      price.ask -
      price.spread * 4 -
      Math.min(daysToEnd, 60) * 0.001 +
      Math.min(Math.log10(price.volume24h) - 4, 2) * 0.01;
    candidates.push({ instrument, price, inWindow, score });
  }
  candidates.sort((a, b) => b.score - a.score);

  // 3. Fill the basket toward the target count under every cap.
  let positionCount = positions.size;
  for (const { instrument, price, inWindow } of candidates) {
    if (positionCount >= TARGET_POSITIONS && !positions.has(instrument.symbol)) {
      continue;
    }
    if (positionCount >= MAX_POSITIONS) break;
    const held = positions.get(instrument.symbol);
    if (!held && heldEvents.has(instrument.event_id)) continue;
    const cluster = clusterOf(instrument.symbol);
    if (!held && (clusterCount.get(cluster) ?? 0) >= CLUSTER_MAX_POSITIONS) continue;

    const targetFrac = inWindow ? FRAC_IN_WINDOW : FRAC_LONG_DATED;
    const targetUsd = equity * targetFrac;
    const currentUsd = held ? positionValue(held, price) : 0;
    if (currentUsd >= targetUsd * 0.7) continue; // Close enough; no churn.

    const clusterRoom =
      equity * CLUSTER_MAX_FRAC - (clusterValue.get(cluster) ?? 0);
    const totalRoom = equity * TOTAL_EXPOSURE_CAP - exposure;
    const notional = Math.min(targetUsd - currentUsd, clusterRoom, totalRoom);
    if (notional < MIN_ORDER_USD) continue;

    await place(
      {
        symbol: instrument.symbol,
        asset_class: "prediction",
        side: "buy",
        type: "market",
        notional: notional.toFixed(2),
        time_in_force: "gtc",
      },
      `ask~${price.ask.toFixed(4)} mid=${price.mid.toFixed(4)} ` +
        `ends=${new Date(price.endsAt).toISOString().slice(0, 10)} ` +
        `${inWindow ? "in-window" : "long-dated"} $${notional.toFixed(2)}`,
    );
    exposure += notional;
    clusterValue.set(cluster, (clusterValue.get(cluster) ?? 0) + notional);
    if (!held) {
      positionCount += 1;
      heldEvents.add(instrument.event_id);
      clusterCount.set(cluster, (clusterCount.get(cluster) ?? 0) + 1);
      positions.set(instrument.symbol, { qty: notional / price.ask, qtyText: "0" });
    }
  }

  // 4. Report the book as the platform sees it after the orders.
  const [afterAccount, afterPositions] = DRY_RUN
    ? [account, positionDoc]
    : await Promise.all([apiGet("/v1/account"), apiGet("/v1/positions")]);
  const summary = {
    at: new Date().toISOString(),
    dryRun: DRY_RUN,
    equity: Number(afterAccount.equity),
    cash: Number(afterAccount.cash),
    feesTotal: Number(afterAccount.fees_total ?? 0),
    positions: (afterPositions.items ?? []).length,
    plannedExposureUsd: Math.round(exposure),
    candidates: candidates.length,
    ordersPlaced: orders.filter((o) => !o.error).length,
    ordersRefused: orders.filter((o) => o.error).length,
  };
  console.log(`SUMMARY ${JSON.stringify(summary)}`);

  if (!DRY_RUN) {
    writeState({
      seq,
      ticks: (state.ticks || 0) + 1,
      lastTickAt: summary.at,
      lastSummary: summary,
      lastOrders: orders.slice(-30),
    });
  }
  return summary;
}

tick().catch((err) => {
  console.error(`tick failed: ${err.message}`);
  process.exit(1);
});
