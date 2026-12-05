import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PageEditBaseSchema } from '@compendiq/contracts';
import { isStaleEditBase, pageContentDigest, pageEditBase } from './page-edit-base.js';

const ROW = { content_revision: '20', title: 'Runbook', body_html: '<p>Restart the service.</p>' };

describe('pageEditBase (#2175)', () => {
  it('answers the revision as the decimal string it was read as and a contract-valid digest', () => {
    const base = pageEditBase({ ...ROW, content_revision: '9007199254740993' });
    expect(base.contentRevision).toBe('9007199254740993');
    expect(PageEditBaseSchema.parse(base)).toEqual(base);
  });

  it('hashes utf8(title), one NUL, utf8(body_html)', () => {
    const expected = createHash('sha256')
      .update(Buffer.concat([Buffer.from('Über', 'utf8'), Buffer.from([0]), Buffer.from('<p>ß</p>', 'utf8')]))
      .digest('hex');
    expect(pageContentDigest('Über', '<p>ß</p>')).toBe(expected);
  });

  it('keeps a moved boundary between title and body distinct', () => {
    expect(pageContentDigest('ab', 'c')).not.toBe(pageContentDigest('a', 'bc'));
    expect(pageContentDigest('ab', '')).not.toBe(pageContentDigest('', 'ab'));
  });

  it('reads a NULL body as the empty string', () => {
    expect(pageContentDigest('Folder', null)).toBe(pageContentDigest('Folder', ''));
  });
});

describe('isStaleEditBase (#2175)', () => {
  const base = pageEditBase(ROW);

  it.each([
    ['same revision, same content', ROW, false],
    // An equal revision means no protected column changed since the read.
    ['same revision (the digest is not consulted)', { ...ROW, body_html: '<p>never compared</p>' }, false],
    ['moved revision, same title and body (label, icon, attachment)', { ...ROW, content_revision: '23' }, false],
    ['moved revision, other body', { ...ROW, content_revision: '21', body_html: '<p>Upstream text.</p>' }, true],
    ['moved revision, other title', { ...ROW, content_revision: '21', title: 'Runbook (renamed)' }, true],
    ['moved revision, body removed', { ...ROW, content_revision: '21', body_html: null }, true],
  ])('%s', (_case, row, stale) => {
    expect(isStaleEditBase(base, row)).toBe(stale);
  });

  it('accepts content that was changed and changed back', () => {
    expect(isStaleEditBase(base, { ...ROW, content_revision: '22' })).toBe(false);
  });
});
