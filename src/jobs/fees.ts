import { runJob, type JobContext, type JobResult } from "@/jobs/runner";
import { KALSHI_FEE_RULES, kalshiOrderFee } from "@/rules/fees";
import { feeRows, kalshiTermsLogged } from "@/desks/gap/scan";
import { readKalshiFills, type AccountFill } from "@/venues/accounts";

// Once a day: do the fee rules match what the venue really charged? The
// owner's own Kalshi fills (read-only) are grouped by order, the fee model is
// run on each taker order with that market's fee terms, and any order where
// the two differ by more than a cent is shown on Source Health. Nothing read
// here is stored or used by the paper ledger.

export const FEE_CHECK = { tolerance: 0.01, everyHours: 24 } as const;

export interface OrderCheck {
  orderId: string;
  ticker: string;
  contracts: number;
  charged: number;
  model: number | null;
  why: string;
}

/** Taker fills with a price and a fee, grouped by order (Kalshi rounds fees per order). */
export function groupTakerOrders(fills: AccountFill[]): Map<string, AccountFill[]> {
  const out = new Map<string, AccountFill[]>();
  for (const f of fills) {
    if (f.taker !== true || !f.orderId || f.price === null || f.fee === null) continue;
    out.set(f.orderId, [...(out.get(f.orderId) ?? []), f]);
  }
  return out;
}

const money = (n: number) => `$${n.toFixed(4)}`;

export async function feesJob(ctx: JobContext): Promise<JobResult> {
  const last = typeof ctx.state.lastRunAt === "string" ? Date.parse(ctx.state.lastRunAt) : 0;
  if (Date.now() - last < FEE_CHECK.everyHours * 3600_000) return { outcome: "skipped", processed: 0, note: "checked in the last 24 hours" };
  const polyus = {
    source: "fees.polyus",
    ok: true,
    detail: {
      note: "Not checkable: Polymarket US trade records carry no fee, and its per-order fee sits under the order endpoints, which this tool never calls.",
    },
  };
  const fills = await readKalshiFills(200);
  await ctx.saveState({ lastRunAt: new Date().toISOString() });
  if (fills === null) {
    return {
      outcome: "done",
      processed: 0,
      note: "no Kalshi keys set",
      health: [{ source: "fees.kalshi", ok: true, detail: { note: "waiting for Kalshi keys" } }, polyus],
    };
  }
  const orders = groupTakerOrders(fills);
  const rows = await feeRows("kalshi", [...new Set([...orders.values()].map((o) => o[0]!.market))]);
  const checks: OrderCheck[] = [];
  for (const [orderId, fs] of orders) {
    const first = fs[0]!;
    const terms = await kalshiTermsLogged(rows.get(first.market), first.at ?? new Date());
    const charged = Math.round(fs.reduce((s, f) => s + (f.fee ?? 0), 0) * 1e6) / 1e6;
    const contracts = fs.reduce((s, f) => s + f.contracts, 0);
    if (!terms.usable || terms.theta === null) {
      checks.push({ orderId, ticker: first.market, contracts, charged, model: null, why: terms.why ?? "fee terms not known" });
      continue;
    }
    const model = kalshiOrderFee(fs.map((f) => ({ price: f.price!, qty: f.contracts })), terms.theta).total;
    checks.push({ orderId, ticker: first.market, contracts, charged, model: Math.round(model * 1e6) / 1e6, why: "" });
  }
  const off = checks.filter((c) => c.model !== null && Math.abs(c.model - c.charged) > FEE_CHECK.tolerance);
  const unknown = checks.filter((c) => c.model === null);
  const examples = off.slice(0, 5).map((c) => `${c.ticker}: charged ${money(c.charged)}, model ${money(c.model!)} on ${c.contracts} contracts`);
  const detail = {
    fills: fills.length,
    takerOrders: checks.length,
    matched: checks.length - off.length - unknown.length,
    offByMoreThanACent: off.length,
    noFeeTerms: unknown.length,
    rateInUse: KALSHI_FEE_RULES.takerRate,
    rateConfirmed: KALSHI_FEE_RULES.rateConfirmed,
    examples,
  };
  return {
    outcome: "done",
    processed: checks.length,
    note:
      `Kalshi: ${checks.length} taker order(s) in the last ${fills.length} fill(s); ${detail.matched} match the fee model, ` +
      `${off.length} differ by more than a cent, ${unknown.length} without fee terms`,
    health: [
      off.length > 0
        ? { source: "fees.kalshi", ok: false, error: `the fee model differs from what Kalshi charged on ${off.length} order(s): ${examples.join("; ")}`, detail }
        : { source: "fees.kalshi", ok: true, detail },
      polyus,
    ],
  };
}

export const runFees = () => runJob("fees.check", ["fees.kalshi", "fees.polyus"], feesJob);
