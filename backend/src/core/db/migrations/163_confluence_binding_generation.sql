-- ee#354: a queued Confluence version records the binding incarnation it was
-- fetched for.
--
-- `pending_sync_versions` binds only `page_id`. A page keeps its primary key
-- through relocation (source and provider id cleared, or set to a new
-- article), trash is a soft delete, and the same textual Confluence id can
-- recur after a rebind, so equal ids do not prove the queued content belongs
-- to the page's current binding.
--
-- pages.confluence_binding_generation: monotonic and database-owned on
-- UPDATE. The trigger below advances it by exactly one whenever `source` or
-- `confluence_id` changes, whatever the caller supplied, and otherwise keeps
-- the old value (a supplied value is ignored, not rejected). Zero is the
-- ordinary insert seed; an explicit value on INSERT is allowed, since a new
-- row has no queued evidence to make look current. A rolled-back transaction
-- commits no increment; a compensating UPDATE that changes the identity back
-- advances it again, so an older generation is never restored.
-- It is not protected content: it is absent from the protected-column list of
-- `enforce_page_protected_write`, so the guard alone never moves
-- `content_revision`.
--
-- pending_sync_versions.binding_generation: the locked page generation the
-- scheduled sync or Bulk Re-sync matched when queueing the row. NULL means the
-- binding is unknown (queued before this migration, or by an older process).
-- Nullable, no backfill, no index.
--
-- Generations are compared losslessly (in SQL, or as canonical text / bigint),
-- never through a JavaScript number.
ALTER TABLE pages
  ADD COLUMN IF NOT EXISTS confluence_binding_generation BIGINT NOT NULL DEFAULT 0;

-- Row-local: reads only OLD and NEW of the row being updated, takes no other
-- lock, performs no second write and depends on no other trigger. Fires when
-- the statement targets any of the three columns, so a generation-only UPDATE
-- is reset to OLD as well. Binds every writer, including an older process
-- during a rolling deploy.
CREATE OR REPLACE FUNCTION pages_confluence_binding_generation_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.source IS DISTINCT FROM NEW.source
     OR OLD.confluence_id IS DISTINCT FROM NEW.confluence_id THEN
    NEW.confluence_binding_generation := OLD.confluence_binding_generation + 1;
  ELSE
    NEW.confluence_binding_generation := OLD.confluence_binding_generation;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS pages_confluence_binding_generation_guard ON pages;
CREATE TRIGGER pages_confluence_binding_generation_guard
  BEFORE UPDATE OF source, confluence_id, confluence_binding_generation ON pages
  FOR EACH ROW EXECUTE FUNCTION pages_confluence_binding_generation_guard();

ALTER TABLE pending_sync_versions
  ADD COLUMN IF NOT EXISTS binding_generation BIGINT;
