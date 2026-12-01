// Database migrations, applied in order and recorded in schema_migrations.
// A migration that has shipped is never edited (tests pin each one by hash);
// changes go in a new, higher-numbered migration.
// Append-only tables are guarded by a trigger that rejects UPDATE and DELETE,
// so a logged record can never be edited or removed, even by a bug.

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: "foundation",
    sql: `
CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only table %: % is not allowed', TG_TABLE_NAME, TG_OP;
END $$;

-- Settings: current values (mutable) plus an append-only history of every change.
CREATE TABLE settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE settings_log (
  id bigserial PRIMARY KEY,
  key text NOT NULL,
  value jsonb NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now(),
  note text
);
CREATE TRIGGER settings_log_append_only BEFORE UPDATE OR DELETE ON settings_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Source health: one current row per reader/job, plus an append-only event log
-- (every error and every fallback path, with the reason).
CREATE TABLE source_health (
  source text PRIMARY KEY,
  status text NOT NULL CHECK (status IN ('ok','failing','unknown')),
  last_run_at timestamptz,
  last_ok_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  detail jsonb
);
CREATE TABLE source_events (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('error','fallback','info')),
  message text NOT NULL,
  detail jsonb
);
CREATE INDEX source_events_source_at ON source_events (source, at DESC);
CREATE TRIGGER source_events_append_only BEFORE UPDATE OR DELETE ON source_events
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Job bookkeeping: a resumable cursor per job (mutable), and an append-only run log.
CREATE TABLE job_state (
  job text PRIMARY KEY,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE job_runs (
  id bigserial PRIMARY KEY,
  job text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('done','partial','failed','skipped')),
  processed integer NOT NULL DEFAULT 0,
  note text
);
CREATE INDEX job_runs_job_at ON job_runs (job, started_at DESC);
CREATE TRIGGER job_runs_append_only BEFORE UPDATE OR DELETE ON job_runs
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Market catalogue: append-only versions. A new row is written only when a
-- catalogue field (title, rules, times, fees, status...) actually changes.
CREATE TABLE market_versions (
  id bigserial PRIMARY KEY,
  venue text NOT NULL CHECK (venue IN ('kalshi','polyus')),
  market_id text NOT NULL,
  event_id text,
  series_id text,
  title text NOT NULL,
  subtitle text,
  rules_primary text,
  rules_secondary text,
  settlement_sources jsonb,
  contract_terms_url text,
  category text NOT NULL,
  venue_category text,
  is_sports boolean NOT NULL,
  tradable_in_mi boolean NOT NULL,
  mi_policy text NOT NULL,
  open_time timestamptz,
  close_time timestamptz,
  expected_resolve_time timestamptz,
  latest_resolve_time timestamptz,
  status text,
  fee_schedule jsonb NOT NULL,
  url text,
  raw jsonb NOT NULL,
  content_hash text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX market_versions_market ON market_versions (venue, market_id, id DESC);
CREATE TRIGGER market_versions_append_only BEFORE UPDATE OR DELETE ON market_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Current-market index (operational, mutable): points at the latest version and
-- holds the watch flag. It is derived data; the record is market_versions.
CREATE TABLE markets (
  venue text NOT NULL,
  market_id text NOT NULL,
  latest_version_id bigint NOT NULL REFERENCES market_versions(id),
  content_hash text NOT NULL,
  title text NOT NULL,
  category text NOT NULL,
  is_sports boolean NOT NULL,
  tradable_in_mi boolean NOT NULL,
  status text,
  close_time timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  watched boolean NOT NULL DEFAULT false,
  watch_reason text,
  last_volume_24h numeric,
  last_snapshot_at timestamptz,
  resolved boolean NOT NULL DEFAULT false,
  result_checked_at timestamptz,
  list_sig text,
  list_sig_at timestamptz,
  book_sig text,
  book_sig_at timestamptz,
  PRIMARY KEY (venue, market_id)
);
CREATE INDEX markets_watch ON markets (watched, last_snapshot_at);

-- Price snapshots: append-only, point-in-time. The only source for paper fills
-- and scoring. Prices are YES-side dollars; NO side is stored too when the venue
-- gives it directly. Depth is the top levels as [[price, qty], ...], best first.
CREATE TABLE price_snapshots (
  id bigserial PRIMARY KEY,
  venue text NOT NULL,
  market_id text NOT NULL,
  read_at timestamptz NOT NULL,
  source text NOT NULL CHECK (source IN ('book','list')),
  yes_bid numeric(10,4),
  yes_ask numeric(10,4),
  no_bid numeric(10,4),
  no_ask numeric(10,4),
  last_price numeric(10,4),
  yes_bid_size numeric,
  yes_ask_size numeric,
  yes_bids jsonb,
  yes_asks jsonb,
  volume numeric,
  volume_24h numeric,
  open_interest numeric,
  status text
);
CREATE INDEX price_snapshots_market_time ON price_snapshots (venue, market_id, read_at DESC);
CREATE TRIGGER price_snapshots_append_only BEFORE UPDATE OR DELETE ON price_snapshots
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Each finished hourly pass over a venue's whole list. Together with the
-- write-on-change snapshots this proves when every market's price was read:
-- a market with no new snapshot in a pass was read and had not changed.
CREATE TABLE snapshot_passes (
  id bigserial PRIMARY KEY,
  venue text NOT NULL,
  source text NOT NULL,
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL,
  markets_read integer NOT NULL,
  snapshots_written integer NOT NULL
);
CREATE TRIGGER snapshot_passes_append_only BEFORE UPDATE OR DELETE ON snapshot_passes
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Resolutions as published by the venue. Append-only; a later different
-- publication (e.g. after a dispute) is a new row, never an edit.
CREATE TABLE resolutions (
  id bigserial PRIMARY KEY,
  venue text NOT NULL,
  market_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('yes','no','scalar','disputed','void')),
  settlement_value numeric(10,4),
  resolved_at timestamptz,
  source text NOT NULL,
  venue_status text,
  raw jsonb NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX resolutions_market ON resolutions (venue, market_id, seen_at DESC);
CREATE TRIGGER resolutions_append_only BEFORE UPDATE OR DELETE ON resolutions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Venue reference data (Kalshi series: category, fee type, settlement sources).
CREATE TABLE series_versions (
  id bigserial PRIMARY KEY,
  venue text NOT NULL,
  series_id text NOT NULL,
  raw jsonb NOT NULL,
  content_hash text NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX series_versions_series ON series_versions (venue, series_id, id DESC);
CREATE TRIGGER series_versions_append_only BEFORE UPDATE OR DELETE ON series_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
`,
  },
  {
    version: 2,
    name: "job-lease",
    sql: `
-- A lease so two runs of the same job can never overlap (a schedule delivered
-- twice, or a manual run on top of a scheduled one). Cleared when a run ends;
-- it expires on its own if a run dies.
ALTER TABLE job_state ADD COLUMN lease_until timestamptz;
`,
  },
];
