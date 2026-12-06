import { deskLabel } from "@/lib/desks";
import type { LedgerCall } from "@/lib/ledger";
import { pct, usd } from "@/lib/num";
import { fmtET } from "@/lib/time";
import { isBaselineDesk } from "@/desks/base/rules";
import { VENUE_LABEL } from "@/venues/types";

// An RSS 2.0 feed of the calls, for a feed reader. It reads the one ledger,
// so it says what the Calls page says. Two kinds of item: a new call, and a
// call's result once the venue publishes it. Research, not advice.

export interface FeedOptions {
  /** Include the comparison strategies (baselines). Off by default: they write dozens of calls a day. */
  baselines: boolean;
  /** Only this desk, when given. */
  desk: string | null;
  /** Include an item for each published result. */
  results: boolean;
  /** Most items in the feed. */
  limit: number;
}

export const FEED_DEFAULTS: FeedOptions = { baselines: false, desk: null, results: true, limit: 100 };

export interface FeedItem {
  guid: string;
  title: string;
  link: string;
  at: Date;
  category: string;
  /** Plain text paragraphs; escaped when written. */
  body: string[];
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const cents = (p: number | null) => (p === null ? "not known" : `${(p * 100).toFixed(1)}¢`);
const signedUsd = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${usd(Math.abs(n))}`;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** Which calls the feed carries: first calls only (no repeats), filtered by the options. */
export function feedCalls(calls: LedgerCall[], o: FeedOptions): LedgerCall[] {
  return calls.filter((c) => c.repeatOf === null && (o.baselines || !isBaselineDesk(c.desk)) && (!o.desk || c.desk === o.desk));
}

export function callItem(c: LedgerCall, origin: string): FeedItem {
  const sideProb = c.side === "yes" ? c.ourProbYes : 1 - c.ourProbYes;
  const body = [
    `${deskLabel(c.desk)} bought ${c.side.toUpperCase()} on ${VENUE_LABEL[c.venue]}, ${fmtET(c.madeAt)}.`,
    `Our chance of YES: ${pct(c.ourProbYes, 1)} (so ${pct(sideProb, 1)} for ${c.side.toUpperCase()}). The market's midpoint then: ${c.yesMid === null ? "no two-sided price" : pct(c.yesMid, 1)}. Edge after fees: ${c.edgeAfterFees === null ? "none" : `${(c.edgeAfterFees * 100).toFixed(1)}¢ a contract`}.`,
    c.fillPossible
      ? `Paper fill: ${c.fillContracts.toLocaleString()} contracts at an average of ${cents(c.fillAvgPrice)}, ${usd(c.fillCost)} plus a ${usd(c.fillFee)} fee.`
      : `No paper fill was possible: ${c.fillLimitedBy || "no reason recorded"}.`,
    c.currentCloseTime ? `Market closes ${fmtET(c.currentCloseTime)}.` : "Close time not known.",
    `Why: ${clip(c.reasons, 800)}`,
    "Paper only. Research, not advice.",
  ];
  return {
    guid: `call-${c.id}`,
    title: `${deskLabel(c.desk)}: ${c.side.toUpperCase()} at ${cents(c.entryPrice)} on "${clip(c.title, 140)}"`,
    link: `${origin}/calls/${c.id}`,
    at: c.madeAt,
    category: deskLabel(c.desk),
    body,
  };
}

/** An item for a call's published result, or null while there is none. */
export function resultItem(c: LedgerCall, origin: string): FeedItem | null {
  const r = c.resolution;
  if (!r) return null;
  const won = c.hit;
  const outcome = r.outcome === "yes" || r.outcome === "no" ? r.outcome.toUpperCase() : r.outcome;
  const verdict = won === null ? `settled ${outcome}` : won ? `won (settled ${outcome})` : `lost (settled ${outcome})`;
  const pnl = c.referencePnl === null ? "" : `, ${signedUsd(c.referencePnl)} after fees on the paper fill`;
  const body = [
    `Call ${c.id}, ${deskLabel(c.desk)}: ${c.side.toUpperCase()} at ${cents(c.entryPrice)}, made ${fmtET(c.madeAt)}.`,
    `Result first seen ${fmtET(r.seenAt)}: ${verdict}${pnl}.`,
    c.score.scored
      ? c.score.beatMarket
        ? "Our probability scored better than the market's price at the call."
        : "Our probability did not score better than the market's price at the call."
      : `Not scored: ${c.score.reason}.`,
    "Paper only. Research, not advice.",
  ];
  return {
    guid: `result-${c.id}`,
    title: `Result: ${deskLabel(c.desk)} ${c.side.toUpperCase()} on "${clip(c.title, 120)}" ${won === null ? `settled ${outcome}` : won ? "won" : "lost"}${pnl ? ` ${signedUsd(c.referencePnl!)}` : ""}`,
    link: `${origin}/calls/${c.id}`,
    at: r.seenAt,
    category: deskLabel(c.desk),
    body,
  };
}

/** The feed's items, newest first. */
export function feedItems(calls: LedgerCall[], o: FeedOptions, origin: string): FeedItem[] {
  const picked = feedCalls(calls, o);
  const items: FeedItem[] = picked.map((c) => callItem(c, origin));
  if (o.results) for (const c of picked) {
    const r = resultItem(c, origin);
    if (r) items.push(r);
  }
  return items.sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, o.limit);
}

export function renderRss(items: FeedItem[], origin: string, title: string, now: Date = new Date()): string {
  const out = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "<channel>",
    `<title>${esc(title)}</title>`,
    `<link>${esc(`${origin}/calls`)}</link>`,
    `<atom:link href="${esc(`${origin}/feed.xml`)}" rel="self" type="application/rss+xml"/>`,
    "<description>Paper-only calls and their results from Predict. Research, not advice.</description>",
    "<language>en-us</language>",
    `<lastBuildDate>${now.toUTCString()}</lastBuildDate>`,
    "<ttl>15</ttl>",
  ];
  for (const it of items) {
    out.push(
      "<item>",
      `<title>${esc(it.title)}</title>`,
      `<link>${esc(it.link)}</link>`,
      `<guid isPermaLink="false">${esc(it.guid)}</guid>`,
      `<pubDate>${it.at.toUTCString()}</pubDate>`,
      `<category>${esc(it.category)}</category>`,
      `<description>${esc(it.body.map((p) => `<p>${esc(p)}</p>`).join(""))}</description>`,
      "</item>",
    );
  }
  out.push("</channel>", "</rss>");
  return out.join("\n");
}
