-- #2183: plain text can contain examples such as <property name="hibernate.dialect">.
-- Keep writes out from before the scan through installation of the new trigger.
-- The migration runner commits both together. Ordinary SELECTs can continue.
LOCK TABLE pages IN SHARE ROW EXCLUSIVE MODE;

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
  -- ts_parse eagerly tokenizes the whole input, even with a streaming plan.
  IF octet_length(document) > 2097152 OR strpos(document, '<') = 0 THEN
    RETURN original;
  END IF;

  BEGIN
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
  EXCEPTION WHEN program_limit_exceeded OR insufficient_resources THEN
    -- Includes 54000 from tsvector_concat and 53400 under temp_file_limit.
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
  lang regconfig := coalesce((SELECT setting_value::regconfig FROM admin_settings
                              WHERE setting_key = 'fts_language'), 'simple'::regconfig);
  candidate record;
  rebuilt tsvector;
BEGIN
  FOR candidate IN
    SELECT id, title, body_text, tsv FROM pages
    WHERE tsv IS NULL OR strpos(title, '<') > 0 OR strpos(body_text, '<') > 0
  LOOP
    BEGIN
      rebuilt := page_search_vector(lang, candidate.title, candidate.body_text);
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
  lang regconfig := coalesce((SELECT setting_value::regconfig FROM admin_settings
                              WHERE setting_key = 'fts_language'), 'simple'::regconfig);
BEGIN
  NEW.tsv := page_search_vector(lang, NEW.title, NEW.body_text);
  RETURN NEW;
END;
$$;

-- Older backends explicitly assign 049's vector when saving fts_language.
-- Re-derive on that assignment too; a rolling deployment cannot erase tags.
CREATE OR REPLACE TRIGGER trg_pages_tsv
  BEFORE INSERT OR UPDATE OF title, body_text, tsv ON pages
  FOR EACH ROW EXECUTE FUNCTION pages_tsv_update();
