import { createHash } from 'node:crypto';
import type { PageEditBase } from '@compendiq/contracts';

/** The columns an edit base describes, read together from one row. */
export interface PageEditBaseRow {
  content_revision: string;
  title: string;
  body_html: string | null;
}

/**
 * SHA-256 of `utf8(title) ‖ 0x00 ‖ utf8(body_html)`. PostgreSQL text cannot
 * hold a NUL, so the separator keeps a moved title/body boundary distinct.
 */
export function pageContentDigest(title: string, bodyHtml: string | null): string {
  return createHash('sha256').update(title, 'utf8').update('\0').update(bodyHtml ?? '', 'utf8').digest('hex');
}

/**
 * The edit base of a row (#2175). The three columns must come from the same
 * row read: a revision read apart from its body can be newer than that body
 * and would pass a stale save.
 */
export function pageEditBase(row: PageEditBaseRow): PageEditBase {
  return {
    contentRevision: row.content_revision,
    contentDigest: pageContentDigest(row.title, row.body_html),
  };
}

/**
 * Whether an editor's base no longer describes the row. `content_revision`
 * also moves on labels, icons, attachments and counters, so a moved revision
 * is stale only when the title or body differs as well (the embedding
 * publication rule). An equal revision is never stale and needs no hash.
 */
export function isStaleEditBase(base: PageEditBase, row: PageEditBaseRow): boolean {
  return row.content_revision !== base.contentRevision
    && pageContentDigest(row.title, row.body_html) !== base.contentDigest;
}
