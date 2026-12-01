export type Venue = "kalshi" | "polyus";

export const VENUE_LABEL: Record<Venue, string> = {
  kalshi: "Kalshi",
  polyus: "Polymarket US",
};

/** Fee model description stored with each catalogue version. */
export interface FeeSchedule {
  /** "quadratic" = coefficient x contracts x price x (1 - price). */
  model: "quadratic" | "flat" | "pending" | "unknown";
  /** Venue's fee type label, verbatim. */
  venueFeeType: string | null;
  /** Coefficient (Polymarket US) or multiplier (Kalshi series), as published. */
  coefficient: number | null;
  multiplier: number | null;
  source: string;
}

/** One market's catalogue fields, as read. Prices are not part of this. */
export interface CatalogueRecord {
  venue: Venue;
  marketId: string;
  eventId: string | null;
  seriesId: string | null;
  title: string;
  subtitle: string | null;
  rulesPrimary: string | null;
  rulesSecondary: string | null;
  settlementSources: { name: string; url: string | null }[] | null;
  contractTermsUrl: string | null;
  venueCategory: string | null;
  openTime: string | null;
  closeTime: string | null;
  expectedResolveTime: string | null;
  latestResolveTime: string | null;
  status: string | null;
  feeSchedule: FeeSchedule;
  url: string | null;
  raw: Record<string, unknown>;
}

export type Level = [price: number, qty: number];

/** A point-in-time price read. YES-side prices in dollars (0..1). */
export interface Snapshot {
  venue: Venue;
  marketId: string;
  readAt: Date;
  source: "book" | "list";
  yesBid: number | null;
  yesAsk: number | null;
  noBid: number | null;
  noAsk: number | null;
  lastPrice: number | null;
  yesBidSize: number | null;
  yesAskSize: number | null;
  /** Best first. */
  yesBids: Level[] | null;
  /** Best (lowest) first. */
  yesAsks: Level[] | null;
  volume: number | null;
  volume24h: number | null;
  openInterest: number | null;
  status: string | null;
}

export interface ResolutionRecord {
  venue: Venue;
  marketId: string;
  outcome: "yes" | "no" | "scalar" | "disputed" | "void";
  settlementValue: number | null;
  resolvedAt: string | null;
  source: string;
  venueStatus: string | null;
  raw: Record<string, unknown>;
}

export const DEPTH_LEVELS = 5;
