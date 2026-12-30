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
  {
    version: 3,
    name: "calls",
    sql: `
-- Every version of the rules that has made a call, with what it contained.
CREATE TABLE rule_versions (
  version text PRIMARY KEY,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  manifest jsonb NOT NULL
);
CREATE TRIGGER rule_versions_append_only BEFORE UPDATE OR DELETE ON rule_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Calls. One row per call on one market. Append-only: a logged call is never
-- edited or deleted; corrections go in call_notes.
CREATE TABLE calls (
  id bigserial PRIMARY KEY,
  made_at timestamptz NOT NULL,
  desk text NOT NULL,
  venue text NOT NULL CHECK (venue IN ('kalshi','polyus')),
  market_id text NOT NULL,
  market_version_id bigint NOT NULL REFERENCES market_versions(id),
  category text NOT NULL,
  tradable_in_mi boolean NOT NULL,
  side text NOT NULL CHECK (side IN ('yes','no')),
  our_prob_yes numeric(8,6) NOT NULL CHECK (our_prob_yes >= 0 AND our_prob_yes <= 1),

  -- The market's price at that moment, from one logged order-book snapshot.
  snapshot_id bigint NOT NULL REFERENCES price_snapshots(id),
  snapshot_read_at timestamptz NOT NULL,
  yes_bid numeric(10,4),
  yes_ask numeric(10,4),
  yes_mid numeric(10,4),
  last_price numeric(10,4),
  yes_bids jsonb NOT NULL,
  yes_asks jsonb NOT NULL,

  -- The venue fee terms used, and the paper fill at the reference stake.
  fee_terms jsonb NOT NULL,
  limit_price numeric(10,4),
  fill_possible boolean NOT NULL,
  fill_limited_by text NOT NULL DEFAULT '',
  fill_contracts numeric NOT NULL DEFAULT 0,
  fill_avg_price numeric(10,4),
  fill_cost numeric(14,6) NOT NULL DEFAULT 0,
  fill_fee numeric(14,6) NOT NULL DEFAULT 0,
  fill_parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  edge_after_fees numeric(10,4),

  reasons text NOT NULL,
  sources jsonb NOT NULL DEFAULT '[]'::jsonb,
  ai_model text,
  prompt_version text,
  rules_version text NOT NULL REFERENCES rule_versions(version),
  exit_rule text NOT NULL DEFAULT 'hold to resolution',

  -- The same desk calling the same market the same way within the window.
  repeat_of bigint REFERENCES calls(id),
  -- Links the calls that make up one idea (the two legs of a cross-venue gap).
  group_id text,
  extra jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- No hindsight: the price a call is judged against was read before the call.
  CONSTRAINT calls_no_hindsight CHECK (snapshot_read_at <= made_at)
);
CREATE INDEX calls_desk_time ON calls (desk, made_at DESC);
CREATE INDEX calls_market_time ON calls (venue, market_id, made_at DESC);
CREATE INDEX calls_group ON calls (group_id);
CREATE TRIGGER calls_append_only BEFORE UPDATE OR DELETE ON calls
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Corrections and notes on a call: separate, timestamped, append-only.
CREATE TABLE call_notes (
  id bigserial PRIMARY KEY,
  call_id bigint NOT NULL REFERENCES calls(id),
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('correction','note')),
  body text NOT NULL,
  author text NOT NULL
);
CREATE INDEX call_notes_call ON call_notes (call_id, at);
CREATE TRIGGER call_notes_append_only BEFORE UPDATE OR DELETE ON call_notes
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
`,
  },
  {
    version: 4,
    name: "pairs-and-ai",
    sql: `
-- Every call to an AI model, with what it cost. The daily spend cap is checked
-- against this table. Append-only.
CREATE TABLE ai_usage (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  et_day date NOT NULL,
  purpose text NOT NULL,
  model_requested text NOT NULL,
  model_served text,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cache_read_tokens integer NOT NULL DEFAULT 0,
  cache_write_tokens integer NOT NULL DEFAULT 0,
  cost_usd numeric(12,6) NOT NULL DEFAULT 0,
  outcome text NOT NULL,
  detail text
);
CREATE INDEX ai_usage_day ON ai_usage (et_day);
CREATE TRIGGER ai_usage_append_only BEFORE UPDATE OR DELETE ON ai_usage
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Cross-venue pair decisions: matches with the reason for each check, and the
-- near-misses that were rejected and why. Append-only: a re-check after either
-- market's text changes is a new row.
CREATE TABLE pair_decisions (
  id bigserial PRIMARY KEY,
  decided_at timestamptz NOT NULL DEFAULT now(),
  kalshi_market_id text NOT NULL,
  polyus_market_id text NOT NULL,
  kalshi_version_id bigint NOT NULL REFERENCES market_versions(id),
  polyus_version_id bigint NOT NULL REFERENCES market_versions(id),
  kalshi_text_hash text NOT NULL,
  polyus_text_hash text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('triage','final')),
  verdict text NOT NULL CHECK (verdict IN ('match','near_miss','different')),
  polarity text CHECK (polarity IN ('same','inverted')),
  same_outcome boolean,
  same_outcome_why text,
  same_rules boolean,
  same_rules_why text,
  same_deadline boolean,
  same_deadline_why text,
  residual_risk text,
  summary text NOT NULL,
  candidate_score numeric(6,3),
  shared_terms jsonb,
  ai_model text NOT NULL,
  prompt_version text NOT NULL,
  rules_version text NOT NULL,
  -- A match must pass all three checks and have a clear polarity.
  CONSTRAINT pair_match_needs_all_checks CHECK (
    verdict <> 'match'
    OR (stage = 'final' AND same_outcome AND same_rules AND same_deadline AND polarity IS NOT NULL)
  )
);
CREATE INDEX pair_decisions_pair ON pair_decisions (kalshi_market_id, polyus_market_id, id DESC);
CREATE INDEX pair_decisions_verdict ON pair_decisions (verdict, decided_at DESC);
CREATE TRIGGER pair_decisions_append_only BEFORE UPDATE OR DELETE ON pair_decisions
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Candidate pairs waiting for the AI check. Operational: a row leaves when its
-- decision is logged in pair_decisions. Work that meets the spend cap waits here.
CREATE TABLE pair_queue (
  kalshi_market_id text NOT NULL,
  polyus_market_id text NOT NULL,
  kalshi_text_hash text NOT NULL,
  polyus_text_hash text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('triage','final')),
  score numeric(6,3) NOT NULL,
  shared_terms jsonb,
  triage_note text,
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  last_attempt_at timestamptz,
  PRIMARY KEY (kalshi_market_id, polyus_market_id)
);
CREATE INDEX pair_queue_stage ON pair_queue (stage, score DESC);

-- Event-level fee overrides as published by the venue (Kalshi). Append-only.
CREATE TABLE event_fee_changes (
  venue text NOT NULL,
  change_id text NOT NULL,
  event_id text NOT NULL,
  series_id text,
  fee_type_override text,
  fee_multiplier_override numeric,
  scheduled_at timestamptz NOT NULL,
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (venue, change_id)
);
CREATE INDEX event_fee_changes_event ON event_fee_changes (venue, event_id, scheduled_at DESC);
CREATE TRIGGER event_fee_changes_append_only BEFORE UPDATE OR DELETE ON event_fee_changes
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
`,
  },
  {
    version: 5,
    name: "pair-families",
    sql: `
-- A pair decision copied from another pair of the same two events whose rules
-- read word for word the same apart from the outcome named (one rung of a
-- price ladder, one candidate of a list). Points at the decision the AI made.
ALTER TABLE pair_decisions ADD COLUMN inherited_from bigint REFERENCES pair_decisions(id);
`,
  },
  {
    version: 6,
    name: "forecasts",
    sql: `
-- Public forecasts as read (inflation nowcasts, unemployment forecasts, GDP
-- nowcasts, weather forecasts). Append-only and point in time: a new row is
-- written only when the forecast's content changes, and first_seen_at is when
-- this tool first read that content. A call may only use a forecast it had
-- already seen at the moment of the call.
CREATE TABLE forecasts (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  subject text NOT NULL,
  value numeric,
  unit text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  url text,
  source_time timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  content_hash text NOT NULL
);
CREATE INDEX forecasts_subject ON forecasts (source, subject, id DESC);
CREATE INDEX forecasts_seen ON forecasts (first_seen_at DESC);
CREATE TRIGGER forecasts_append_only BEFORE UPDATE OR DELETE ON forecasts
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Published outcomes of the things forecast (the released figure, the reported
-- temperature), as read. Used to measure how far a forecast has been off.
-- Same subject names as forecasts. Append-only.
CREATE TABLE actuals (
  id bigserial PRIMARY KEY,
  source text NOT NULL,
  subject text NOT NULL,
  value numeric NOT NULL,
  unit text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  url text,
  source_time timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  content_hash text NOT NULL
);
CREATE INDEX actuals_subject ON actuals (subject, id DESC);
CREATE TRIGGER actuals_append_only BEFORE UPDATE OR DELETE ON actuals
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
`,
  },
  {
    version: 7,
    name: "news",
    sql: `
-- Headlines as read from public news feeds. Append-only. first_seen_at is
-- when this tool first saw the item; the feed's own time is kept beside it.
CREATE TABLE news_items (
  id bigserial PRIMARY KEY,
  feed text NOT NULL,
  item_key text NOT NULL,
  title text NOT NULL,
  summary text,
  url text,
  published_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (feed, item_key)
);
CREATE INDEX news_items_seen ON news_items (first_seen_at DESC);
CREATE TRIGGER news_items_append_only BEFORE UPDATE OR DELETE ON news_items
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- What the news desk made of one headline for one market: the market's price
-- when the headline came out, how the AI read the headline, our estimate and
-- the gap. Kept whether or not a call followed. Append-only.
CREATE TABLE news_checks (
  id bigserial PRIMARY KEY,
  checked_at timestamptz NOT NULL DEFAULT now(),
  news_id bigint NOT NULL REFERENCES news_items(id),
  venue text NOT NULL,
  market_id text NOT NULL,
  market_version_id bigint NOT NULL REFERENCES market_versions(id),
  stage text NOT NULL CHECK (stage IN ('triage','final')),
  candidate_score numeric(6,3),
  bears_on text NOT NULL CHECK (bears_on IN ('direct','related','unrelated')),
  is_new boolean,
  effect text CHECK (effect IN ('settles_yes','strong_yes','lean_yes','none','lean_no','strong_no','settles_no')),
  reason text NOT NULL,
  price_then_snapshot_id bigint REFERENCES price_snapshots(id),
  price_then numeric(10,4),
  price_then_at timestamptz,
  price_at_check numeric(10,4),
  our_prob_yes numeric(8,6),
  gap numeric(10,4),
  outcome text NOT NULL,
  call_id bigint REFERENCES calls(id),
  ai_model text NOT NULL,
  prompt_version text NOT NULL,
  rules_version text NOT NULL
);
CREATE INDEX news_checks_news ON news_checks (news_id);
CREATE INDEX news_checks_market ON news_checks (venue, market_id, id DESC);
CREATE INDEX news_checks_time ON news_checks (checked_at DESC);
CREATE TRIGGER news_checks_append_only BEFORE UPDATE OR DELETE ON news_checks
  FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Headline and market pairs waiting for the AI. Operational: a row leaves
-- when its check is logged in news_checks. Work that meets the spend cap
-- waits here; it is never dropped.
CREATE TABLE news_queue (
  news_id bigint NOT NULL REFERENCES news_items(id),
  venue text NOT NULL,
  market_id text NOT NULL,
  stage text NOT NULL CHECK (stage IN ('triage','final')),
  score numeric(6,3) NOT NULL,
  triage_note text,
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  last_attempt_at timestamptz,
  PRIMARY KEY (news_id, venue, market_id)
);
CREATE INDEX news_queue_stage ON news_queue (stage, queued_at);
`,
  },
  {
    version: 8,
    name: "exit-cache",
    sql: `
-- Display cache for "if sold early" on the Calls page: each first call's best,
-- worst and take-profit selling moments, read from price_snapshots. Kept only
-- once the call's window has ended (the market closed or a result was seen),
-- when those moments can no longer change. Never used to make or score a
-- call; deleting a row only means it is read again from the snapshots.
CREATE TABLE exit_cache (
  call_id bigint PRIMARY KEY REFERENCES calls(id),
  take_profit_at numeric(8,6) NOT NULL,
  best jsonb,
  worst jsonb,
  take_profit jsonb,
  computed_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    version: 9,
    name: "exit-cache-running",
    sql: `
-- The "if sold early" display cache also keeps calls on markets still open:
-- their best, worst and take-profit moments so far, read up to "through".
-- The next read only looks at snapshots after "through" and keeps the better
-- of the two, which gives the same answer as reading everything again.
-- Rows already there were kept only once the window had ended: final.
ALTER TABLE exit_cache ADD COLUMN final boolean NOT NULL DEFAULT true;
ALTER TABLE exit_cache ADD COLUMN through timestamptz;
`,
  },
  {
    version: 10,
    name: "ai-odds",
    sql: `
-- The AI odds log: the AI's own odds on a market, given without seeing the
-- price, beside the live order book read just before it was asked. A log-only
-- test: no row here is a call, and none reaches the paper book. what_if is the
-- bet those odds would have made at that book, worked out at the same moment.
-- One forecast per event, ever. Append-only.
CREATE TABLE ai_odds (
  id bigserial PRIMARY KEY,
  made_at timestamptz NOT NULL,
  et_day date NOT NULL,
  venue text NOT NULL,
  market_id text NOT NULL,
  market_version_id bigint NOT NULL REFERENCES market_versions(id),
  event_key text NOT NULL,
  category text NOT NULL,
  close_time timestamptz NOT NULL,
  snapshot_id bigint NOT NULL REFERENCES price_snapshots(id),
  price_read_at timestamptz NOT NULL,
  yes_bid numeric(10,4) NOT NULL,
  yes_ask numeric(10,4) NOT NULL,
  market_prob_yes numeric(8,6) NOT NULL,
  our_prob_yes numeric(8,6) NOT NULL CHECK (our_prob_yes > 0 AND our_prob_yes < 1),
  confidence text NOT NULL CHECK (confidence IN ('low','medium','high')),
  saw_market_odds boolean NOT NULL,
  why text NOT NULL,
  searches integer NOT NULL,
  what_if jsonb,
  no_bet_because text,
  ai_model text NOT NULL,
  version text NOT NULL,
  cost_usd numeric(12,6) NOT NULL,
  CONSTRAINT ai_odds_price_before CHECK (price_read_at <= made_at),
  CONSTRAINT ai_odds_before_close CHECK (made_at < close_time),
  UNIQUE (venue, event_key)
);
CREATE INDEX ai_odds_market ON ai_odds (venue, market_id);
CREATE INDEX ai_odds_day ON ai_odds (et_day);
CREATE TRIGGER ai_odds_append_only BEFORE UPDATE OR DELETE ON ai_odds
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
`,
  },
  {
    version: 11,
    name: "closing-price-cache",
    sql: `
-- The last two-sided price logged before each finished market's close, so it is
-- looked up once instead of on every page and every run. A row counts only
-- while end_at is still exactly the market's end; if the venue moves the close,
-- the price is looked up again. NULL prices mean none was ever two-sided.
-- Deleting a row only means it is read again from the snapshots.
CREATE TABLE close_marks (
  venue text NOT NULL,
  market_id text NOT NULL,
  end_at timestamptz NOT NULL,
  snapshot_id bigint REFERENCES price_snapshots(id),
  yes_bid numeric(10,4),
  yes_ask numeric(10,4),
  read_at timestamptz,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (venue, market_id)
);
`,
  },
];
