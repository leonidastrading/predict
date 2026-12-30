import { q, tx } from "@/lib/db";

// Settings are not rules. Changing one is logged (settings_log) and never
// starts a freeze. Rules that shape a call live in code and get fingerprinted.

export interface MiPolicy {
  /** Normalised categories blocked for Michigan residents. */
  blockedCategories: string[];
  /** When the owner last confirmed this list (YYYY-MM-DD, ET). */
  reviewedOn: string;
  note: string;
}

export interface WatchSettings {
  /** Most markets to snapshot from the order book every 30 minutes. */
  maxWatched: number;
  /** Only auto-watch markets that trade at least this many contracts a day. */
  minVolume24h: number;
  /** Only auto-watch markets closing within this many days. */
  maxDaysToClose: number;
  /** Skip markets closing sooner than this (no time to act; they churn the list). */
  minHoursToClose: number;
  /** Sports are a paper study only; off the main board unless switched on. */
  includeSports: boolean;
}

export interface CatalogueSettings {
  /**
   * Store sports markets (Michigan blocks them; paper study only). Off by default:
   * they are over half of both catalogues and would fill a small database fast.
   */
  includeSports: boolean;
}

export interface AiSettings {
  dailyCapUsd: number;
  /** Share of the daily cap kept for the news desk (0 to 1); cross-venue matching has what these two leave. */
  newsShare: number;
  /** Share of the daily cap kept for the AI odds log (0 to 1). 0 stops it. */
  oddsShare: number;
  triageModel: string;
  finalModel: string;
}

/** The paper book. These are settings, not rules: changing them re-runs the book. */
export interface BookSettings {
  /** Dollars put into each new position, fees included. */
  positionDollars: number;
  /** Most new positions opened in one day (Eastern Time). */
  maxNewPerDay: number;
  /** Desks the book takes calls from. Empty means every desk. */
  desks: string[];
  /** Categories the book takes. Empty means every category. */
  categories: string[];
  /** Take markets that are not tradable in Michigan (sports study). Off by default. */
  includeNotTradableInMi: boolean;
  /** Paper money the book starts with. A position it cannot pay for is skipped; money comes back when a position settles. */
  startingCash: number;
  /** Take only calls whose edge after fees is at least this, dollars per contract. 0 takes every call. */
  minEdge: number;
  /** Most positions open at the same time. 0 means no limit. */
  maxOpen: number;
  /**
   * Most dollars (fees included) in open positions on one release or event,
   * counting calls linked through either. Calls on one release rise and fall
   * together. 0 means no limit.
   */
  maxPerRelease: number;
}

export interface SettingsShape {
  mi_policy: MiPolicy;
  watch: WatchSettings;
  catalogue: CatalogueSettings;
  ai: AiSettings;
  book: BookSettings;
}

export const DEFAULT_SETTINGS: SettingsShape = {
  mi_policy: {
    blockedCategories: ["sports"],
    reviewedOn: "2026-11-30",
    note:
      "Michigan currently blocks sports event contracts on Kalshi, Polymarket US, Robinhood and Coinbase. " +
      "Non-sports markets are available. Re-check this list from time to time.",
  },
  watch: { maxWatched: 300, minVolume24h: 50, maxDaysToClose: 120, minHoursToClose: 6, includeSports: false },
  catalogue: { includeSports: false },
  ai: { dailyCapUsd: 5, newsShare: 0.2, oddsShare: 0.2, triageModel: "claude-haiku-5-5", finalModel: "claude-opus-5-5" },
  book: {
    positionDollars: 100,
    maxNewPerDay: 10,
    desks: [],
    categories: [],
    includeNotTradableInMi: false,
    startingCash: 10_000,
    minEdge: 0,
    maxOpen: 0,
    maxPerRelease: 500,
  },
};

export async function getSettings(): Promise<SettingsShape> {
  const rows = await q<{ key: string; value: unknown }>("SELECT key, value FROM settings");
  const out = structuredClone(DEFAULT_SETTINGS) as unknown as Record<string, unknown>;
  for (const r of rows) {
    const base = out[r.key];
    if (base && typeof base === "object" && r.value && typeof r.value === "object") {
      out[r.key] = { ...(base as object), ...(r.value as object) };
    } else if (r.key in out) {
      out[r.key] = r.value;
    }
  }
  return out as unknown as SettingsShape;
}

export async function setSetting<K extends keyof SettingsShape>(
  key: K,
  value: SettingsShape[K],
  note?: string,
): Promise<void> {
  if (!(key in DEFAULT_SETTINGS)) throw new Error(`unknown setting ${String(key)}`);
  await tx(async (c) => {
    await c.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
    await c.query("INSERT INTO settings_log (key, value, note) VALUES ($1, $2, $3)", [
      key,
      JSON.stringify(value),
      note ?? null,
    ]);
  });
}
