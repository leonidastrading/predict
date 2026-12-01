import { constants, generateKeyPairSync, verify } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  kalshiKeyFrom,
  kalshiMessage,
  kalshiSign,
  parseKalshiBalance,
  parseKalshiFills,
  parseKalshiPositions,
  parsePolyusBalances,
  parsePolyusPositions,
  parsePolyusTrades,
  polyusKeyFrom,
  polyusSign,
  readKalshiAccount,
  readPolyusAccount,
} from "@/venues/accounts";

afterEach(() => vi.restoreAllMocks());

const ed25519Seed = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  return { seed: Buffer.from(jwk.d!, "base64url"), pub: Buffer.from(jwk.x!, "base64url"), publicKey };
};

describe("Kalshi request signing (docs.kalshi.com, API keys)", () => {
  it("signs timestamp, GET and the path from /trade-api/v2, without the query string", () => {
    expect(kalshiMessage(1703123456789, "/trade-api/v2/portfolio/balance")).toBe("1703123456789GET/trade-api/v2/portfolio/balance");
    expect(kalshiMessage(1, "/trade-api/v2/portfolio/fills?limit=50")).toBe("1GET/trade-api/v2/portfolio/fills");
  });

  it("uses RSA-PSS, SHA-256 and a digest-length salt for an RSA key (PKCS#1 PEM, as Kalshi issues them)", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = kalshiKeyFrom(privateKey.export({ type: "pkcs1", format: "pem" }).toString());
    const msg = kalshiMessage(1703123456789, "/trade-api/v2/portfolio/balance");
    const sig = Buffer.from(kalshiSign(key, msg), "base64");
    expect(
      verify("sha256", Buffer.from(msg), { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, sig),
    ).toBe(true);
  });

  it("signs the message itself with an Ed25519 key, and reads a PEM pasted with literal \\n", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const key = kalshiKeyFrom(pem.trim().replace(/\n/g, "\\n"));
    const sig = Buffer.from(kalshiSign(key, "1GET/trade-api/v2/portfolio/balance"), "base64");
    expect(sig.length).toBe(64);
    expect(verify(null, Buffer.from("1GET/trade-api/v2/portfolio/balance"), publicKey, sig)).toBe(true);
  });
});

describe("reading a Kalshi key pasted into Vercel", () => {
  it("accepts the key on one line with spaces, without its BEGIN/END lines, or as given", () => {
    for (const type of ["pkcs1", "pkcs8"] as const) {
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const pem = privateKey.export({ type, format: "pem" }).toString();
      expect(kalshiKeyFrom(pem).asymmetricKeyType).toBe("rsa");
      expect(kalshiKeyFrom(pem.replace(/\n/g, " ")).asymmetricKeyType).toBe("rsa");
      const bare = pem.replace(/-----[A-Z ]+-----/g, "").trim();
      expect(kalshiKeyFrom(bare).asymmetricKeyType).toBe("rsa");
      expect(kalshiKeyFrom(`"${pem.replace(/\n/g, " ")}"`).asymmetricKeyType).toBe("rsa");
    }
    const ed = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(kalshiKeyFrom(ed.replace(/\n/g, " ")).asymmetricKeyType).toBe("ed25519");
  });

  it("says what to do when the text is not a key, without echoing it", () => {
    let message = "";
    try {
      kalshiKeyFrom("not a key at all");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/could not be read as a private key/);
    expect(message).not.toContain("not a key at all");
  });
});

describe("Polymarket US request signing (docs.polymarket.us, authentication)", () => {
  it("signs timestamp, GET and the /v1 path with the first 32 bytes of the base64 secret", () => {
    const { seed, pub, publicKey } = ed25519Seed();
    for (const secret of [seed, Buffer.concat([seed, pub])]) {
      const key = polyusKeyFrom(secret.toString("base64"));
      const sig = Buffer.from(polyusSign(key, 1700000000000, "/v1/portfolio/positions"), "base64");
      expect(verify(null, Buffer.from("1700000000000GET/v1/portfolio/positions"), publicKey, sig)).toBe(true);
    }
  });

  it("refuses a secret that is too short", () => {
    expect(() => polyusKeyFrom(Buffer.alloc(16).toString("base64"))).toThrow(/shorter than 32 bytes/);
  });
});

describe("reading the venues' replies", () => {
  it("Kalshi: balance in dollars, open positions by side, fills at the price of the side bought", () => {
    expect(parseKalshiBalance({ balance: 12345, balance_dollars: "123.450000", portfolio_value: 20000 })).toEqual({
      cash: 123.45,
      figures: [{ label: "Portfolio value, as Kalshi reports it", value: 200 }],
    });
    expect(parseKalshiBalance({ balance: 500 }).cash).toBe(5);
    const pos = parseKalshiPositions({
      market_positions: [
        { ticker: "KXA", position_fp: "-12.00", market_exposure_dollars: "7.2000", realized_pnl_dollars: "0.5000", fees_paid_dollars: "0.1200" },
        { ticker: "KXB", position_fp: "0.00", market_exposure_dollars: "0", realized_pnl_dollars: "3.0000", fees_paid_dollars: "0.2000" },
      ],
    });
    expect(pos).toEqual([
      { market: "KXA", title: null, side: "no", contracts: 12, costBasis: 7.2, realizedPnl: 0.5, fees: 0.12, venueValue: null, note: "" },
    ]);
    const fills = parseKalshiFills({
      fills: [
        {
          fill_id: "f1", ticker: "KXA", outcome_side: "no", action: "buy", count_fp: "12.00", yes_price_dollars: "0.4000",
          no_price_dollars: "0.6000", fee_cost: "0.1200", is_taker: true, created_time: "2026-12-01T15:00:00Z",
        },
      ],
    });
    expect(fills[0]).toMatchObject({ side: "no", action: "buy", contracts: 12, price: 0.6, fee: 0.12, taker: true });
    expect(fills[0]!.at!.toISOString()).toBe("2026-12-01T15:00:00.000Z");
  });

  it("Polymarket US: USD balance, positions keyed by market, trades only, busted ones marked", () => {
    expect(
      parsePolyusBalances({ balances: [{ currentBalance: 1000, currency: "USD", buyingPower: 950, unsettledFunds: 0 }] }),
    ).toEqual({
      cash: 1000,
      figures: [
        { label: "Buying power, as Polymarket US reports it", value: 950 },
        { label: "Unsettled funds", value: 0 },
      ],
    });
    const pos = parsePolyusPositions({
      positions: {
        "will-x": {
          netPositionDecimal: "-5", cost: { value: "2.50" }, realized: { value: "0" }, cashValue: { value: "2.40" },
          expired: false, marketMetadata: { slug: "will-x", title: "Will X?", outcome: "Yes" },
        },
        "flat": { netPositionDecimal: "0" },
      },
    });
    expect(pos).toEqual([
      { market: "will-x", title: "Will X?", side: "short (Yes)", contracts: 5, costBasis: 2.5, realizedPnl: 0, fees: null, venueValue: 2.4, note: "" },
    ]);
    const trades = parsePolyusTrades({
      activities: [
        { type: "ACTIVITY_TYPE_TRADE", trade: { id: "t1", marketSlug: "will-x", state: "TRADE_STATE_BUSTED", price: { value: "0.52" }, qtyDecimal: "5", isAggressor: true } },
        { type: "ACTIVITY_TYPE_ACCOUNT_DEPOSIT" },
      ],
    });
    expect(trades).toHaveLength(1);
    expect(trades[0]).toMatchObject({ market: "will-x", contracts: 5, price: 0.52, taker: true, fee: null, note: "busted: treated as reversed" });
  });
});

describe("reading the accounts", () => {
  it("names the missing keys and sends nothing", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const k = await readKalshiAccount({});
    const p = await readPolyusAccount({ POLYMARKET_KEY_ID: "x" });
    expect(k.missing).toEqual(["KALSHI_API_KEY_ID", "KALSHI_PRIVATE_KEY"]);
    expect(p.missing).toEqual(["POLYMARKET_SECRET_KEY"]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("sends only signed GET requests, and no query string to Polymarket US", async () => {
    const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      seen.push({ url, method: String(init?.method), headers: init?.headers as Record<string, string> });
      const body = url.endsWith("/balances")
        ? { balances: [{ currentBalance: 12.5, currency: "USD", buyingPower: 10 }] }
        : url.endsWith("/positions")
          ? { positions: {}, eof: true }
          : { activities: [] };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    const { seed } = ed25519Seed();
    const v = await readPolyusAccount({ POLYMARKET_KEY_ID: "id-1", POLYMARKET_SECRET_KEY: seed.toString("base64") });
    expect(v.error).toBeNull();
    expect(v.cash).toBe(12.5);
    expect(seen.map((s) => s.method)).toEqual(["GET", "GET", "GET"]);
    expect(seen.map((s) => new URL(s.url).pathname).sort()).toEqual(["/v1/account/balances", "/v1/portfolio/activities", "/v1/portfolio/positions"]);
    expect(seen.every((s) => !s.url.includes("?"))).toBe(true);
    expect(seen.every((s) => s.headers["X-PM-Access-Key"] === "id-1" && /^\d{13}$/.test(s.headers["X-PM-Timestamp"]!))).toBe(true);
  });

  it("shows a venue's refusal as an error, with no key in it", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(JSON.stringify({ error: { code: "authentication_error", details: "INCORRECT_API_KEY_SIGNATURE" } }), { status: 401 }),
    );
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const v = await readKalshiAccount({ KALSHI_API_KEY_ID: "kid", KALSHI_PRIVATE_KEY: pem });
    expect(v.error).toMatch(/HTTP 401/);
    expect(v.error).toMatch(/INCORRECT_API_KEY_SIGNATURE/);
    expect(v.error).not.toContain("PRIVATE KEY");
    expect(v.positions).toEqual([]);
  });
});
