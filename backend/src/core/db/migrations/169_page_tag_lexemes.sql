-- #2183: plain text can contain examples such as <property name="hibernate.dialect">.
-- Wait for row lockers *before* scanning. Otherwise a save could hold a
-- row FOR UPDATE, then wait for our table lock while we wait for its row.
-- Ordinary reads continue until the scan and trigger change commit together.
LOCK TABLE pages IN EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION page_search_vector(lang regconfig, page_title text, page_body text)
RETURNS tsvector LANGUAGE plpgsql STABLE AS $$
DECLARE
  document text := coalesce(page_title, '') || ' ' || coalesce(page_body, '');
  -- Deliberately outside the optional work's exception block. An unindexable
  -- original still raises 54000 from make_tsvector (body-text repair D9).
  original tsvector := to_tsvector(lang, document);
  tags text;
  extra tsvector := ''::tsvector;
  batch text;
  first_char integer := 1;
  last_char integer;
  boundary integer;
  batch_chars CONSTANT integer := 32768;
BEGIN
  BEGIN
    -- ts_parse eagerly tokenizes the whole input, even with a streaming plan.
    IF octet_length(document) > 2097152 OR strpos(document, '<') = 0 THEN
      RETURN original;
    END IF;
    -- Token 13 is a tag only for the default parser (OID 3722). Match the
    -- neutralization in headline-projection.ts, including closing tags.
    IF (SELECT cfgparser FROM pg_ts_config WHERE oid = lang) <> 3722 THEN
      RETURN original;
    END IF;
    -- A target-list SRF (ProjectSet), not FROM ts_parse (a tuplestore), and
    -- no ORDER BY: neither a function scan nor a sort may spill to temp files.
    SELECT string_agg(translate(CASE WHEN left(tag, 2) = '</' THEN '  ' || substr(tag, 3)
                                     ELSE tag END, '<>', '  '), '')
      INTO tags
      FROM (
        SELECT (parsed).token AS tag
        FROM (SELECT pg_catalog.ts_parse(3722, document) AS parsed) tokens
        WHERE (parsed).tokid = 13
      ) tag_tokens;
    IF tags IS NULL THEN
      RETURN original;
    END IF;

    -- A positional vector of all tags can overflow even when the stripped
    -- set fits. Process at most 32 Ki characters at once, including within a
    -- single huge tag. Never split a word: if even one whitespace-free run
    -- cannot fit, decline the entire enrichment rather than invent lexemes.
    last_char := char_length(tags);
    WHILE first_char <= last_char LOOP
      batch := substr(tags, first_char, batch_chars);
      IF first_char + batch_chars <= last_char THEN
        boundary := regexp_instr(reverse(batch), E'[ \t\n\r\f\013]');
        IF boundary = 0 THEN
          RETURN original;
        END IF;
        batch := left(batch, batch_chars - boundary + 1);
      END IF;
      extra := extra || strip(to_tsvector(lang, batch));
      first_char := first_char + char_length(batch);
    END LOOP;
    -- No positions on the right, including for shared words: preserve all
    -- original positions and create no phrase matches into or within tags.
    RETURN original || extra;
  EXCEPTION WHEN program_limit_exceeded OR insufficient_resources OR insufficient_privilege THEN
    -- Includes 54000 from concat, 53400 under temp_file_limit and 42501
    -- when the invoker cannot inspect the parser or execute optional work.
    RETURN original;
  END;
END;
$$;

-- 049 indexed only live rows. A trashed row that fit 005/047's English
-- index need not fit the current language at all. Leave it untouched, but
-- repair representable NULLs (even without tags) and include trash in the
-- candidate scan: restore only clears deleted_at. Write changed vectors only.
DO $$
DECLARE
  -- Match getFtsLanguage before casting: even valid regconfig aliases are
  -- outside the contract. Keep this FTS_LANGUAGES snapshot in both places
  -- so resolving the mandatory base needs no additional function privilege.
  lang regconfig := coalesce((
    SELECT setting_value FROM admin_settings
    WHERE setting_key = 'fts_language' AND setting_value COLLATE "C" IN (
      'simple', 'english', 'german', 'french', 'spanish', 'italian', 'portuguese',
      'dutch', 'swedish', 'norwegian', 'danish', 'finnish', 'hungarian', 'turkish',
      'russian', 'arabic', 'romanian'
    )
  ), 'simple')::regconfig;
  candidate record;
  rebuilt tsvector;
BEGIN
  FOR candidate IN
    SELECT id, title, body_text, tsv FROM pages
    WHERE tsv IS NULL OR title LIKE '%<%' OR body_text LIKE '%<%'
  LOOP
    BEGIN
      BEGIN
        rebuilt := page_search_vector(lang, candidate.title, candidate.body_text);
      EXCEPTION WHEN insufficient_privilege THEN
        -- If helper entry is denied, retry the original expression as the
        -- same caller. Only the upgrade may skip an oversized legacy row.
        rebuilt := to_tsvector(lang, coalesce(candidate.title, '') || ' ' || coalesce(candidate.body_text, ''));
      END;
    EXCEPTION WHEN SQLSTATE '54000' THEN
      CONTINUE;
    END;
    IF rebuilt IS DISTINCT FROM candidate.tsv THEN
      UPDATE pages SET tsv = rebuilt WHERE id = candidate.id;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION pages_tsv_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  -- Same exact FTS_LANGUAGES check as the upgrade above.
  lang regconfig := coalesce((
    SELECT setting_value FROM admin_settings
    WHERE setting_key = 'fts_language' AND setting_value COLLATE "C" IN (
      'simple', 'english', 'german', 'french', 'spanish', 'italian', 'portuguese',
      'dutch', 'swedish', 'norwegian', 'danish', 'finnish', 'hungarian', 'turkish',
      'russian', 'arabic', 'romanian'
    )
  ), 'simple')::regconfig;
BEGIN
  BEGIN
    NEW.tsv := page_search_vector(lang, NEW.title, NEW.body_text);
  EXCEPTION WHEN insufficient_privilege THEN
    -- EXECUTE on a newly created helper can be denied before entry. Retry
    -- only 049's mandatory expression as the same caller; its errors stand.
    NEW.tsv := to_tsvector(lang, coalesce(NEW.title, '') || ' ' || coalesce(NEW.body_text, ''));
  END;
  RETURN NEW;
END;
$$;

-- Older backends explicitly assign 049's vector when saving fts_language.
-- Re-derive on that assignment too; a rolling deployment cannot erase tags.
CREATE OR REPLACE TRIGGER trg_pages_tsv
  BEFORE INSERT OR UPDATE OF title, body_text, tsv ON pages
  FOR EACH ROW EXECUTE FUNCTION pages_tsv_update();
