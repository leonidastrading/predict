// Plain names for the desks. The short id (for example "data.inflation") is
// what is stored on each call and used in the exports.

export const DESK_LABELS: Record<string, string> = {
  gap: "Cross-venue spreads",
  "data.inflation": "Data and forecasts: inflation",
  "data.jobs": "Data and forecasts: unemployment",
  "data.gdp": "Data and forecasts: GDP",
  "data.weather": "Data and forecasts: weather",
  news: "News reaction",
  "base.market": "Baseline: always the market",
  "base.longshot": "Baseline: long-shot fade",
  "base.random": "Baseline: random pick",
};

export function deskLabel(desk: string): string {
  return DESK_LABELS[desk] ?? desk;
}
