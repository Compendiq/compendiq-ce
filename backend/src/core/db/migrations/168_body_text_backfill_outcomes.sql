-- #2115: what the `body_text` backfill (#1965) leaves unrepaired, and how its
-- attempts ended, readable by administrators.
--
-- Three tables, none with a text column of a page:
--
--   * `body_text_backfill_page_outcomes`: one row per page the job decided not
--     to repair as a whole. Written and removed only inside the job's own
--     fenced transactions, replaced in place, removed with the page.
--   * `body_text_backfill_list_coverage`: one row that says whether those
--     rows are known to match the pages. Every state write of a backend that
--     maintains the list stores the md5 of the state row it wrote; a state
--     write by any other backend breaks that chain and is seen at the next
--     read.
--   * `body_text_backfill_failed_attempts`: at most ten rows, one per failed
--     attempt, written by the attempt itself after it has ended. Read by the
--     status only; nothing in the job reads them.
--
-- The state document (`admin_settings.body_text_backfill_1735`) is unchanged.

CREATE TABLE body_text_backfill_page_outcomes (
  page_id         INTEGER PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  reason          TEXT NOT NULL CHECK (reason IN ('paired_exempt', 'identity_conflict', 'unindexable', 'page_too_large')),
  pass            INTEGER NOT NULL CHECK (pass >= 1),
  -- Copies to correct at the decision. For `page_too_large` this and
  -- `corrected_bytes` are where the check stopped, not the page's totals.
  copies          INTEGER NOT NULL CHECK (copies >= 0),
  corrected_bytes BIGINT CHECK (corrected_bytes >= 0),
  -- Closed shapes (copy names, ids, sizes), validated by the job before it writes.
  basis           JSONB NOT NULL,
  decided_at      TIMESTAMPTZ NOT NULL
);

CREATE INDEX body_text_backfill_page_outcomes_reason_idx
  ON body_text_backfill_page_outcomes (reason, page_id);

CREATE TABLE body_text_backfill_list_coverage (
  singleton     BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  -- md5 of the state row after the latest state write that also maintained the list.
  state_md5     TEXT NOT NULL,
  -- Fresh pass whose claim began the current unbroken series of such writes.
  since_pass    INTEGER,
  -- Latest pass >= since_pass whose scan ended inside the series.
  scanned_pass  INTEGER
);

CREATE TABLE body_text_backfill_failed_attempts (
  -- The invocation id of the failed attempt.
  attempt_id    UUID PRIMARY KEY,
  -- The fixed code and phase of the attempt's terminal log line.
  code          TEXT NOT NULL CHECK (code ~ '^[A-Za-z0-9_]{1,64}$'),
  phase         TEXT NOT NULL CHECK (phase ~ '^[a-z_]{1,32}$'),
  -- The failing process's clock when it logged the failure, stored as given.
  failed_at     TIMESTAMPTZ NOT NULL,
  -- The database's clock when it stored the record. Either can be the later one.
  recorded_at   TIMESTAMPTZ NOT NULL
);
