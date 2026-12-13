-- #2186: evidence of a claim without a confirmed end, not a second lease.
-- Each new worker reserves a distinct two-int session lock before claiming.
-- Never recycle a key: a reused backend PID must not revive an old witness.
CREATE SEQUENCE body_text_backfill_witness_key AS INTEGER MINVALUE 1 NO CYCLE;

CREATE TABLE body_text_backfill_open_attempts (
  attempt_id  UUID PRIMARY KEY,
  pass        INTEGER NOT NULL CHECK (pass > 0),
  started_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  witness_pid INTEGER NOT NULL CHECK (witness_pid > 0),
  witness_key INTEGER NOT NULL UNIQUE CHECK (witness_key > 0)
);

ALTER SEQUENCE body_text_backfill_witness_key OWNED BY body_text_backfill_open_attempts.witness_key;
