-- #2132: dispatch lease and loss decision of a collaborative Save.
--
-- remote_effect_lease_expires_at: written by the owning runtime in the
-- statement that records the dispatch of a collab.commit.confluence[.media]
-- intent, at later remote phase starts and by its renewals, always as
-- clock_timestamp() + TTL, never after a loss is recorded.
-- remote_effect_lease_lost_at: written once, by the first process whose
-- write-authority decision finds the lease expired, in its own transaction
-- under the page lifecycle lock; final (trigger below). A pending intent
-- with a recorded loss reads as an unknown outcome, also after its terminal
-- result is recorded, until it leaves `pending`.
--
-- Both only remove write authority. They never settle, cancel or release
-- anything; reconciliation, fencing, quiescence and admission release do not
-- read them. NULL (every existing row, and rows written by processes without
-- this change) reads as before.
--
-- No rewrite, no scan, no backfill: the columns are nullable without a
-- default (metadata only), and the CHECKs are NOT VALID because every
-- existing row has NULL in both new columns and satisfies them already.
-- Every row inserted or updated from now on is checked.
ALTER TABLE page_write_intents
  ADD COLUMN remote_effect_lease_expires_at TIMESTAMPTZ NULL,
  ADD COLUMN remote_effect_lease_lost_at TIMESTAMPTZ NULL;

ALTER TABLE page_write_intents
  ADD CONSTRAINT page_write_intents_remote_effect_lease_check
  CHECK (remote_effect_lease_expires_at IS NULL
         OR (remote_effect_started_at IS NOT NULL
             AND kind IN ('collab.commit.confluence', 'collab.commit.confluence.media')))
  NOT VALID;

ALTER TABLE page_write_intents
  ADD CONSTRAINT page_write_intents_remote_effect_lease_lost_check
  CHECK (remote_effect_lease_lost_at IS NULL OR remote_effect_lease_expires_at IS NOT NULL)
  NOT VALID;

CREATE OR REPLACE FUNCTION page_write_intents_lease_loss_is_final() RETURNS trigger AS $$
BEGIN
  IF OLD.remote_effect_lease_lost_at IS NOT NULL
     AND NEW.remote_effect_lease_lost_at IS DISTINCT FROM OLD.remote_effect_lease_lost_at THEN
    RAISE EXCEPTION USING
      ERRCODE = '55000',
      MESSAGE = 'collab_commit_lease_loss_final',
      DETAIL = 'A recorded loss of a collaborative Save''s dispatch lease never changes.';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER page_write_intents_lease_loss_is_final
  BEFORE UPDATE OF remote_effect_lease_lost_at ON page_write_intents
  FOR EACH ROW EXECUTE FUNCTION page_write_intents_lease_loss_is_final();
