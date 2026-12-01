# Predict

A paper-only prediction-market scout. It reads Kalshi and Polymarket US, logs
calls with a probability, and scores them on paper against the market.
Research, not advice.

## Hard rules (enforced in code and tests)

- Paper only. There is no order code. `src/lib/http.ts` sends GET only, and
  `tests/rules.test.ts` fails if any order endpoint or write method appears.
- Keys come only from Vercel environment variables (see `.env.example`). They
  are never logged, shown, or committed.
- Logged records are append-only. A database trigger rejects UPDATE and DELETE
  on every record table (`tests/db.test.ts`).
- Times are shown in Eastern Time.

## Venues (checked against the official docs, 2026-12-01)

- Kalshi: `https://external-api.kalshi.com/trade-api/v2` (docs.kalshi.com)
- Polymarket US (CFTC-regulated US exchange): public data at
  `https://gateway.polymarket.us`, account data at `https://api.polymarket.us`
  (docs.polymarket.us)

## Jobs (Vercel Cron, see `vercel.json`)

| Job | Every | What |
| --- | --- | --- |
| `kalshi-catalogue` | 5 min | Walks all open Kalshi markets once an hour, resuming where it stopped; logs catalogue changes and list prices (on change). |
| `polyus-catalogue` | 10 min | The same for Polymarket US. |
| `books` | 5 min | Order books (top 5 levels) for watched markets. |
| `watchlist` | hourly | Picks the watched markets from Settings. Each venue's list is also re-picked as soon as its hourly pass finishes, and when the watch settings are saved. |
| `resolutions` | 30 min | Results as published by each venue. |

Each job has a 40-second budget, saves its place, and continues next run.
A job holds a lease while it runs, so two runs of the same job never overlap.
Every job reports to Source Health; failures and fallbacks are logged, and
each run writes a one-line summary to the Vercel logs (counts and errors only).

To run a job by hand, use the Vercel CLI while signed in as the owner:

```bash
vercel crons run /api/cron/watchlist
```

Database changes go in a new numbered migration in `src/db/migrations.ts`;
a migration that has shipped is never edited (`tests/migrations.test.ts`).

## Owner setup (Vercel)

1. Storage: add a Neon Postgres database to the project (sets `DATABASE_URL`).
2. Environment variables: `BASIC_AUTH_USER`, `BASIC_AUTH_PASSWORD`,
   `CRON_SECRET` (any long random string). Later steps add the venue and
   Anthropic keys listed in `.env.example`.
3. Redeploy. The schema is created automatically on first use.

## Develop

```bash
npm install
npm run check   # typecheck, tests (needs a local Postgres), build
```

Tests use `TEST_DATABASE_URL`, or `postgres://predict:predict@localhost:5432/predict_test`.
