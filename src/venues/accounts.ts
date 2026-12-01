// The owner's own accounts, READ-ONLY. Every request is a GET sent through
// lib/http.ts (which cannot send anything else), signed with keys that live only
// in Vercel environment variables. Nothing read here is stored, and nothing here
// feeds the paper ledger: the Accounts page shows it apart from paper results.
//
// Checked against the official docs on 2026-12-01:
// - Kalshi (docs.kalshi.com, OpenAPI 3.38.0): headers KALSHI-ACCESS-KEY,
//   KALSHI-ACCESS-TIMESTAMP (ms) and KALSHI-ACCESS-SIGNATURE, the base64
//   signature of timestamp + method + path, where the path starts at
//   /trade-api/v2 and leaves out the query string. RSA keys sign with RSA-PSS,
//   SHA-256, salt length equal to the digest; Ed25519 keys sign the message
//   itself. The PEM header does not say which, so the parsed key decides.
// - Polymarket US (docs.polymarket.us, retail API at api.polymarket.us): headers
//   X-PM-Access-Key, X-PM-Timestamp (ms) and X-PM-Signature, the base64 Ed25519
//   signature of timestamp + method + path (the path includes /v1). The secret
//   key is base64; its first 32 bytes are the Ed25519 private key. The docs do
//   not say whether a query string is signed, so this module sends no query
//   string to Polymarket US at all.

import { constants, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { getJson, HttpError } from "@/lib/http";
import { logLine } from "@/lib/log";
import { num } from "@/lib/num";
import { KALSHI_BASE } from "@/venues/kalshi";

export const POLYUS_API = "https://api.polymarket.us";

// ---------- keys and signatures ----------

/** A PEM pasted into an environment variable may carry literal "\n" instead of line breaks. */
export function readPem(text: string): string {
  // Quote marks around the whole value are a common side effect of copying.
  const t = text.trim().replace(/^["']+|["']+$/g, "").trim();
  return t.includes("\\n") ? t.replace(/\\n/g, "\n") : t;
}

/**
 * A private key pasted into an environment variable often loses its line
 * breaks (one line with spaces) or its BEGIN/END lines. Rebuild a proper PEM
 * in those cases; a key that still cannot be read gives a plain error that
 * never contains the key.
 */
export function kalshiKeyFrom(pem: string): KeyObject {
  const text = readPem(pem);
  const m = /-----BEGIN ([A-Z ]+)-----([\s\S]*?)-----END \1-----/.exec(text);
  if (m) {
    const body = m[2]!.replace(/\s+/g, "");
    const wrapped = body.match(/.{1,64}/g)?.join("\n") ?? body;
    return createPrivateKey(`-----BEGIN ${m[1]}-----\n${wrapped}\n-----END ${m[1]}-----\n`);
  }
  const bare = text.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/]+=*$/.test(bare)) {
    const der = Buffer.from(bare, "base64");
    for (const type of ["pkcs8", "pkcs1"] as const) {
      try {
        return createPrivateKey({ key: der, format: "der", type });
      } catch {
        // try the next form
      }
    }
  }
  throw new Error(
    "KALSHI_PRIVATE_KEY could not be read as a private key. Paste the whole key file, including its BEGIN and END lines, into the Vercel variable.",
  );
}

/** What Kalshi signs: timestamp, method and path from /trade-api/v2, without the query string. */
export function kalshiMessage(timestampMs: number, path: string): string {
  return `${timestampMs}GET${path.split("?")[0]}`;
}

export function kalshiSign(key: KeyObject, message: string): string {
  const data = Buffer.from(message, "utf8");
  if (key.asymmetricKeyType === "ed25519") return sign(null, data, key).toString("base64");
  if (key.asymmetricKeyType === "rsa") {
    return sign("sha256", data, {
      key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    }).toString("base64");
  }
  throw new Error(`Kalshi key type "${key.asymmetricKeyType}" is not one Kalshi accepts (RSA or Ed25519)`);
}

/** PKCS#8 wrapper for a raw 32-byte Ed25519 private key. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export function polyusKeyFrom(secretBase64: string): KeyObject {
  const raw = Buffer.from(secretBase64.trim(), "base64");
  if (raw.length < 32) throw new Error("the Polymarket US secret key is shorter than 32 bytes once decoded");
  return createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, raw.subarray(0, 32)]), format: "der", type: "pkcs8" });
}

export function polyusSign(key: KeyObject, timestampMs: number, path: string): string {
  return sign(null, Buffer.from(`${timestampMs}GET${path}`, "utf8"), key).toString("base64");
}

// ---------- what the page shows ----------

export interface AccountPosition {
  market: string;
  title: string | null;
  /** "yes"/"no" on Kalshi; "long"/"short" on Polymarket US, with the outcome it refers to. */
  side: string;
  contracts: number;
  /** Cost of what is still held, as the venue reports it, before fees (dollars). */
  costBasis: number | null;
  realizedPnl: number | null;
  fees: number | null;
  /** Polymarket US only: the venue's "cashValue" for the position. */
  venueValue: number | null;
  note: string;
}

export interface AccountFill {
  id: string;
  /** Kalshi only: the order the fill belongs to (fees round per order). */
  orderId: string | null;
  at: Date | null;
  market: string;
  side: string;
  action: string;
  contracts: number;
  price: number | null;
  fee: number | null;
  taker: boolean | null;
  note: string;
}

export interface AccountView {
  venue: "kalshi" | "polyus";
  /** Names of environment variables still to set; empty when the keys are there. */
  missing: string[];
  error: string | null;
  readAt: Date;
  cash: number | null;
  figures: { label: string; value: number | null }[];
  positions: AccountPosition[];
  fills: AccountFill[];
  notes: string[];
}

const dollars = (v: unknown): number | null => num(v);
const contractsOf = (v: unknown): number => Math.abs(num(v) ?? 0);
const amount = (a: unknown): number | null =>
  a && typeof a === "object" && "value" in a ? num((a as { value: unknown }).value) : null;
const dateOf = (v: unknown): Date | null => {
  if (typeof v !== "string" || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

// ---------- Kalshi ----------

interface KalshiBalance {
  balance?: number;
  balance_dollars?: string;
  portfolio_value?: number;
}

export function parseKalshiBalance(b: KalshiBalance): { cash: number | null; figures: AccountView["figures"] } {
  const cash = dollars(b.balance_dollars) ?? (typeof b.balance === "number" ? b.balance / 100 : null);
  return {
    cash,
    figures: [{ label: "Portfolio value, as Kalshi reports it", value: typeof b.portfolio_value === "number" ? b.portfolio_value / 100 : null }],
  };
}

interface KalshiMarketPosition {
  ticker: string;
  position_fp?: string;
  market_exposure_dollars?: string;
  realized_pnl_dollars?: string;
  fees_paid_dollars?: string;
  total_traded_dollars?: string;
}

export function parseKalshiPositions(r: { market_positions?: KalshiMarketPosition[] }): AccountPosition[] {
  return (r.market_positions ?? [])
    .map((p) => {
      const net = num(p.position_fp) ?? 0;
      return {
        market: p.ticker,
        title: null,
        side: net > 0 ? "yes" : net < 0 ? "no" : "none",
        contracts: Math.abs(net),
        costBasis: dollars(p.market_exposure_dollars),
        realizedPnl: dollars(p.realized_pnl_dollars),
        fees: dollars(p.fees_paid_dollars),
        venueValue: null,
        note: "",
      };
    })
    .filter((p) => p.contracts > 0);
}

interface KalshiFill {
  fill_id: string;
  order_id?: string;
  ticker: string;
  outcome_side?: "yes" | "no";
  side?: "yes" | "no";
  action?: "buy" | "sell";
  count_fp?: string;
  yes_price_dollars?: string;
  no_price_dollars?: string;
  fee_cost?: string;
  is_taker?: boolean;
  created_time?: string;
}

export function parseKalshiFills(r: { fills?: KalshiFill[] }): AccountFill[] {
  return (r.fills ?? []).map((f) => {
    const outcome = f.outcome_side ?? f.side ?? "";
    return {
      id: f.fill_id,
      orderId: f.order_id ?? null,
      at: dateOf(f.created_time),
      market: f.ticker,
      side: outcome,
      action: f.action ?? "",
      contracts: contractsOf(f.count_fp),
      price: dollars(outcome === "no" ? f.no_price_dollars : f.yes_price_dollars),
      fee: dollars(f.fee_cost),
      taker: typeof f.is_taker === "boolean" ? f.is_taker : null,
      note: "",
    };
  });
}

// ---------- Polymarket US ----------

interface PolyusBalance {
  currentBalance?: number;
  currency?: string;
  buyingPower?: number;
  unsettledFunds?: number;
  openOrders?: number;
}

export function parsePolyusBalances(r: { balances?: PolyusBalance[] }): { cash: number | null; figures: AccountView["figures"] } {
  const usd = (r.balances ?? []).find((b) => (b.currency ?? "USD").toUpperCase() === "USD") ?? null;
  return {
    cash: usd ? num(usd.currentBalance) : null,
    figures: [
      { label: "Buying power, as Polymarket US reports it", value: usd ? num(usd.buyingPower) : null },
      { label: "Unsettled funds", value: usd ? num(usd.unsettledFunds) : null },
    ],
  };
}

interface PolyusPosition {
  netPositionDecimal?: string;
  netPosition?: string;
  cost?: { value: string };
  realized?: { value: string };
  cashValue?: { value: string };
  expired?: boolean;
  marketMetadata?: { slug?: string; title?: string; outcome?: string };
}

export function parsePolyusPositions(r: { positions?: Record<string, PolyusPosition> }): AccountPosition[] {
  return Object.entries(r.positions ?? {})
    .map(([slug, p]) => {
      const net = num(p.netPositionDecimal ?? p.netPosition) ?? 0;
      const outcome = p.marketMetadata?.outcome;
      return {
        market: p.marketMetadata?.slug ?? slug,
        title: p.marketMetadata?.title ?? null,
        side: `${net > 0 ? "long" : net < 0 ? "short" : "none"}${outcome ? ` (${outcome})` : ""}`,
        contracts: Math.abs(net),
        costBasis: amount(p.cost),
        realizedPnl: amount(p.realized),
        fees: null,
        venueValue: amount(p.cashValue),
        note: p.expired ? "expired" : "",
      };
    })
    .filter((p) => p.contracts > 0);
}

interface PolyusActivity {
  type?: string;
  trade?: {
    id?: string;
    marketSlug?: string;
    state?: string;
    createTime?: string;
    price?: { value: string };
    qtyDecimal?: string;
    qty?: string;
    isAggressor?: boolean;
  };
}

export function parsePolyusTrades(r: { activities?: PolyusActivity[] }): AccountFill[] {
  return (r.activities ?? [])
    .filter((a) => a.trade)
    .map((a) => {
      const t = a.trade!;
      const state = (t.state ?? "").replace(/^TRADE_STATE_/, "").toLowerCase();
      return {
        id: t.id ?? "",
        orderId: null,
        at: dateOf(t.createTime),
        market: t.marketSlug ?? "",
        side: "not given",
        action: "",
        contracts: contractsOf(t.qtyDecimal ?? t.qty),
        price: amount(t.price),
        fee: null,
        taker: typeof t.isAggressor === "boolean" ? t.isAggressor : null,
        note: state === "busted" ? "busted: treated as reversed" : state && state !== "cleared" ? state.replace(/_/g, " ") : "",
      };
    });
}

// ---------- reading ----------

type Env = Record<string, string | undefined>;

function describeError(e: unknown): string {
  if (e instanceof HttpError) return e.message;
  return e instanceof Error ? e.message : String(e);
}

async function kalshiGet<T>(path: string, query: string, keyId: string, key: KeyObject): Promise<T> {
  const signedPath = `${new URL(KALSHI_BASE).pathname}${path}`;
  const ts = Date.now();
  return getJson<T>(`${KALSHI_BASE}${path}${query ? `?${query}` : ""}`, {
    headers: {
      "KALSHI-ACCESS-KEY": keyId,
      "KALSHI-ACCESS-TIMESTAMP": String(ts),
      "KALSHI-ACCESS-SIGNATURE": kalshiSign(key, kalshiMessage(ts, signedPath)),
    },
    retries: 1,
    timeoutMs: 10_000,
  });
}

async function polyusGet<T>(path: string, keyId: string, key: KeyObject): Promise<T> {
  const ts = Date.now();
  return getJson<T>(`${POLYUS_API}${path}`, {
    headers: {
      "X-PM-Access-Key": keyId,
      "X-PM-Timestamp": String(ts),
      "X-PM-Signature": polyusSign(key, ts, path),
    },
    retries: 1,
    timeoutMs: 10_000,
  });
}

const empty = (venue: AccountView["venue"], missing: string[], error: string | null): AccountView => ({
  venue,
  missing,
  error,
  readAt: new Date(),
  cash: null,
  figures: [],
  positions: [],
  fills: [],
  notes: [],
});

/** The latest Kalshi fills, for the fee check. Null when the keys are not set. */
export async function readKalshiFills(limit = 200, env: Env = process.env): Promise<AccountFill[] | null> {
  const keyId = env.KALSHI_API_KEY_ID?.trim();
  const pem = env.KALSHI_PRIVATE_KEY?.trim();
  if (!keyId || !pem) return null;
  const r = await kalshiGet<{ fills?: KalshiFill[] }>("/portfolio/fills", "limit=" + String(limit), keyId, kalshiKeyFrom(pem));
  return parseKalshiFills(r);
}

export async function readKalshiAccount(env: Env = process.env): Promise<AccountView> {
  const missing = ["KALSHI_API_KEY_ID", "KALSHI_PRIVATE_KEY"].filter((k) => !env[k]?.trim());
  if (missing.length) return empty("kalshi", missing, null);
  try {
    const keyId = env.KALSHI_API_KEY_ID!.trim();
    const key = kalshiKeyFrom(env.KALSHI_PRIVATE_KEY!);
    const [bal, pos, fills] = await Promise.all([
      kalshiGet<KalshiBalance>("/portfolio/balance", "", keyId, key),
      kalshiGet<{ market_positions?: KalshiMarketPosition[] }>("/portfolio/positions", "count_filter=position&limit=200", keyId, key),
      kalshiGet<{ fills?: KalshiFill[] }>("/portfolio/fills", "limit=50", keyId, key),
    ]);
    const b = parseKalshiBalance(bal);
    return {
      venue: "kalshi",
      missing: [],
      error: null,
      readAt: new Date(),
      cash: b.cash,
      figures: b.figures,
      positions: parseKalshiPositions(pos),
      fills: parseKalshiFills(fills),
      notes: ["Open positions (up to 200) and the 50 latest fills."],
    };
  } catch (e) {
    const error = describeError(e);
    logLine({ account: { venue: "kalshi", ok: false, error } });
    return empty("kalshi", [], error);
  }
}

export async function readPolyusAccount(env: Env = process.env): Promise<AccountView> {
  const missing = ["POLYMARKET_KEY_ID", "POLYMARKET_SECRET_KEY"].filter((k) => !env[k]?.trim());
  if (missing.length) return empty("polyus", missing, null);
  try {
    const keyId = env.POLYMARKET_KEY_ID!.trim();
    const key = polyusKeyFrom(env.POLYMARKET_SECRET_KEY!);
    const [bal, pos, acts] = await Promise.all([
      polyusGet<{ balances?: PolyusBalance[] }>("/v1/account/balances", keyId, key),
      polyusGet<{ positions?: Record<string, PolyusPosition>; eof?: boolean }>("/v1/portfolio/positions", keyId, key),
      polyusGet<{ activities?: PolyusActivity[] }>("/v1/portfolio/activities", keyId, key),
    ]);
    const b = parsePolyusBalances(bal);
    const notes = ["Trades among the 100 latest account activities. Polymarket US reports no fee or buy/sell on a trade."];
    if (pos.eof === false) notes.push("More positions exist than the first page shows.");
    return {
      venue: "polyus",
      missing: [],
      error: null,
      readAt: new Date(),
      cash: b.cash,
      figures: b.figures,
      positions: parsePolyusPositions(pos),
      fills: parsePolyusTrades(acts),
      notes,
    };
  } catch (e) {
    const error = describeError(e);
    logLine({ account: { venue: "polyus", ok: false, error } });
    return empty("polyus", [], error);
  }
}
