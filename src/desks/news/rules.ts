// RULES (constants) for the news reaction desk. Constants and pure
// arithmetic only, so the rules version can include them without import cycles.

/** Public feeds the desk reads. Each was fetched and its items checked on 2026-12-01. */
export const NEWS_FEEDS = [
  { key: "fed.press", name: "Federal Reserve press releases", url: "https://www.federalreserve.gov/feeds/press_all.xml" },
  { key: "whitehouse", name: "The White House", url: "https://www.whitehouse.gov/news/feed/" },
  { key: "bbc.top", name: "BBC News", url: "https://feeds.bbci.co.uk/news/rss.xml" },
  { key: "bbc.business", name: "BBC News, business", url: "https://feeds.bbci.co.uk/news/business/rss.xml" },
  { key: "npr.news", name: "NPR News", url: "https://feeds.npr.org/1001/rss.xml" },
  { key: "npr.politics", name: "NPR Politics", url: "https://feeds.npr.org/1014/rss.xml" },
  { key: "guardian.us", name: "The Guardian, US news", url: "https://www.theguardian.com/us-news/rss" },
  { key: "nyt.home", name: "The New York Times", url: "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml" },
  { key: "nyt.politics", name: "The New York Times, politics", url: "https://rss.nytimes.com/services/xml/rss/nyt/Politics.xml" },
  { key: "politico", name: "Politico", url: "https://rss.politico.com/politics-news.xml" },
  // Added 2026-12-01 for sources that refuse automated reads (AP, CNBC): Google News
  // aggregates them, with the publisher's own time on each item.
  { key: "google.top", name: "Google News, top stories", url: "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en" },
  {
    key: "google.economy",
    name: "Google News, economy and Fed",
    url: "https://news.google.com/rss/search?q=%22Federal+Reserve%22+OR+inflation+OR+%22jobs+report%22+OR+GDP+OR+tariffs&hl=en-US&gl=US&ceid=US:en",
  },
  // CNBC refuses the build container but answers from Vercel (probe, 2026-12-01).
  { key: "cnbc.top", name: "CNBC", url: "https://www.cnbc.com/id/100003114/device/rss/rss.html" },
  // Executive orders, proclamations and memoranda, from the Federal Register's own API (RSS form).
  {
    key: "fedreg.presdocs",
    name: "Federal Register, presidential documents",
    url: "https://www.federalregister.gov/api/v1/documents.rss?conditions%5Btype%5D%5B%5D=PRESDOCU&order=newest",
  },
  { key: "prnewswire", name: "PR Newswire press releases", url: "https://www.prnewswire.com/rss/news-releases-list.rss" },
  { key: "bls.latest", name: "Bureau of Labor Statistics releases", url: "https://www.bls.gov/feed/bls_latest.rss" },
] as const;

export const NEWS_RULES = {
  desk: "news",
  /** How often the feeds are read (minutes). */
  readEveryMinutes: 5,
  /**
   * A headline is treated as fresh news only if the feed's own time for it is
   * within this many minutes of when this tool first saw it. Older items (a
   * feed read for the first time, say) are logged but never acted on.
   */
  freshWithinMinutes: 45,
  /** Markets a headline can be matched to: watched, open, tradable in Michigan. */
  universe: "watched markets",
  /** Text matching, before any AI: candidates per headline, and what a candidate needs. */
  topK: 2,
  /** Share of the market title's (rarity-weighted) words the headline must cover. */
  minCover: 0.4,
  /** Fewest rare words the headline and the market must share. */
  minShared: 3,
  /** Words that appear in more than this share of watched markets carry no signal (and at least this many markets). */
  maxDocShare: 0.08,
  minCommonDocs: 30,
  /** Headlines and candidates sent to the cheap first pass in one request. */
  triageBatch: 20,
  /** Headlines for one market read together by the careful check, newest first. */
  headlinesPerCheck: 5,
  /** The same market is given a careful check at most this often (minutes); later headlines wait and are read together. */
  checkMarketEveryMinutes: 30,
  /** A call is made only within this many minutes of the newest headline being first seen. A later check is logged with no call. */
  maxMinutesToCall: 90,
  /**
   * How a reading becomes a probability. The desk does not guess a number
   * from the headline. It starts from the market's own price when the
   * headline came out and moves it by a fixed step: in log-odds for "leans"
   * and "strongly points", and to near-certainty when the headline reports
   * the very thing the market settles on.
   */
  shiftLogOdds: { lean: 0.6, strong: 1.5 },
  settled: { yes: 0.97, no: 0.03 },
  probFloor: 0.02,
  probCeil: 0.98,
  minEdgePerContract: 0.05,
  referenceStake: 100,
  callAgainWhenEstimateMovesBy: 0.05,
  repeatEveryMinutes: 60,
  /** A queued check that fails is retried at most this often (minutes). */
  retryAfterMinutes: 20,
} as const;

export type Effect = "settles_yes" | "strong_yes" | "lean_yes" | "none" | "lean_no" | "strong_no" | "settles_no";

const logit = (p: number) => Math.log(p / (1 - p));
const expit = (x: number) => 1 / (1 + Math.exp(-x));

/** Our probability after the news: the price when the headline came out, moved by the rule above. */
export function shiftedProb(priceThen: number, effect: Effect): number {
  const clip = (p: number) => Math.min(NEWS_RULES.probCeil, Math.max(NEWS_RULES.probFloor, p));
  if (effect === "settles_yes") return NEWS_RULES.settled.yes;
  if (effect === "settles_no") return NEWS_RULES.settled.no;
  if (effect === "none") return clip(priceThen);
  const size = effect.startsWith("strong") ? NEWS_RULES.shiftLogOdds.strong : NEWS_RULES.shiftLogOdds.lean;
  const sign = effect.endsWith("yes") ? 1 : -1;
  return clip(expit(logit(clip(priceThen)) + sign * size));
}
