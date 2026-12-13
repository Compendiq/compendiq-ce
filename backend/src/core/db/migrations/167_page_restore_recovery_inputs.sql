-- #2146: recover Confluence carriers on a version restore.
--
-- 1. `page_versions.source_storage_sha256`: the sha256 of the storage that was
--    co-resident with the snapshot's HTML when the snapshot was written. It
--    identifies the version's storage by content and claims nothing about how
--    the HTML came to be. NULL for every existing row, for Local snapshots and
--    for any writer that does not state it.
--
-- 2. `page_restore_recovery_inputs`: the inputs a Confluence-mode restore
--    derived its storage from, pinned with the intent so a replay derives the
--    same bytes whatever the live row holds by then. The evidence columns are
--    filled only when recovery changed the HTML. The table holds page content
--    at rest; the row is removed when its intent leaves `pending`.
--
-- Locks: the column is nullable with no default, so adding it changes the
-- catalog only. Its CHECK is added NOT VALID: PostgreSQL enforces it for
-- every row inserted or updated from here on and does not scan the existing
-- rows under the ACCESS EXCLUSIVE lock this statement takes on
-- `page_versions`. No VALIDATE CONSTRAINT follows: every existing row holds
-- NULL, which satisfies the check, so a scan would prove nothing new.

ALTER TABLE page_versions ADD COLUMN source_storage_sha256 TEXT;
ALTER TABLE page_versions ADD CONSTRAINT page_versions_source_storage_sha256_check
  CHECK (source_storage_sha256 IS NULL OR (source_storage_sha256 ~ '^[a-f0-9]{64}$'
         AND source = 'confluence' AND body_html IS NOT NULL)) NOT VALID;

CREATE TABLE page_restore_recovery_inputs (
  intent_id                   UUID PRIMARY KEY REFERENCES page_write_intents(id) ON DELETE CASCADE,
  previous_storage            TEXT,
  legacy_tasks                BOOLEAN NOT NULL,
  evidence_version            INTEGER CHECK (evidence_version > 0),
  -- 3 bytes per UTF-16 unit of the matcher's 2,097,152-unit bound.
  evidence_storage            TEXT CHECK (octet_length(evidence_storage) <= 6291456),
  evidence_destination_sha256 TEXT CHECK (evidence_destination_sha256 ~ '^[a-f0-9]{64}$'),
  evidence_space_key          TEXT,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK ((evidence_storage IS NULL) = (evidence_version IS NULL)),
  CHECK ((evidence_storage IS NULL) = (evidence_destination_sha256 IS NULL)),
  CHECK (evidence_storage IS NOT NULL OR evidence_space_key IS NULL)
);

-- Several statements settle an intent; the trigger removes the pin with each.
CREATE FUNCTION page_restore_recovery_inputs_release() RETURNS trigger AS $$
BEGIN
  DELETE FROM page_restore_recovery_inputs WHERE intent_id = NEW.id;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER page_restore_recovery_inputs_release
  AFTER UPDATE OF status ON page_write_intents
  FOR EACH ROW WHEN (OLD.status = 'pending' AND NEW.status <> 'pending')
  EXECUTE FUNCTION page_restore_recovery_inputs_release();
