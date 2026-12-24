import { readFileSync } from 'node:fs';
import { strToU8 } from 'fflate';
import { describe, it, expect, vi } from 'vitest';
import {
  buildPreview,
  claimedFormatFromFilename,
  DocumentExtractionError,
  extractDocumentText,
  PREVIEW_LENGTH,
  resolveDocumentFormat,
  rtfToText,
  sniffDocumentFormat,
  unzipWithinLimits,
  ZIP_LIMITS,
} from './document-extractor.js';
import {
  buildDocx,
  buildOdt,
  buildPdf,
  buildRtf,
  buildZip,
  compressibleEntry,
  forgeUncompressedSizes,
  incompressibleEntry,
} from './test-document-fixtures.js';

/**
 * No extractor dependency is mocked. Every fixture is real bytes, so `unpdf`,
 * `mammoth` and `fflate` all run for real — a sniffing or zip-bomb assertion
 * against a mocked extractor would prove nothing. The one stub is the
 * `TextDecoder` global in a single rtf test, standing in for a Node built
 * without full ICU.
 */

async function expectRejection(
  run: () => Promise<unknown>,
  kind: 'mediaType' | 'unprocessable',
): Promise<DocumentExtractionError> {
  try {
    await run();
  } catch (err) {
    expect(err).toBeInstanceOf(DocumentExtractionError);
    const error = err as DocumentExtractionError;
    expect(error.kind).toBe(kind);
    return error;
  }
  throw new Error('Expected extraction to be rejected');
}

// =============================================================================
// claimedFormatFromFilename
// =============================================================================

describe('claimedFormatFromFilename', () => {
  it.each([
    ['report.pdf', 'pdf'],
    ['Report.PDF', 'pdf'],
    ['notes.docx', 'docx'],
    ['readme.md', 'md'],
    ['readme.markdown', 'md'],
    ['notes.txt', 'txt'],
    ['legacy.rtf', 'rtf'],
    ['plan.odt', 'odt'],
    ['config.yml', 'yaml'],
    ['config.YAML', 'yaml'],
    ['archive.tar.gz.pdf', 'pdf'],
  ])('maps %s to %s', (filename, expected) => {
    expect(claimedFormatFromFilename(filename)).toBe(expected);
  });

  it.each(['image.png', 'archive.zip', 'macro.docm', 'noextension', '', undefined])(
    'refuses to guess for %s',
    (filename) => {
      expect(claimedFormatFromFilename(filename)).toBeNull();
    },
  );
});

// =============================================================================
// Content sniffing
// =============================================================================

describe('sniffDocumentFormat', () => {
  it('recognises a real PDF by its magic bytes', async () => {
    expect(sniffDocumentFormat(await buildPdf(['Hello.']))).toBe('pdf');
  });

  it('recognises a docx by the word/document.xml entry, not by the zip magic alone', () => {
    expect(sniffDocumentFormat(buildDocx([{ text: 'Body.' }]))).toBe('docx');
  });

  it('recognises an odt by its mimetype entry', () => {
    expect(sniffDocumentFormat(buildOdt('<text:p>Body.</text:p>'))).toBe('odt');
  });

  it('rejects a zip that is neither docx nor odt', () => {
    expect(sniffDocumentFormat(buildZip({ 'notes.txt': new Uint8Array([1, 2, 3]) }))).toBeNull();
  });

  it('rejects a zip whose mimetype entry names a different ODF type', () => {
    const spreadsheet = buildZip({
      mimetype: new TextEncoder().encode('application/vnd.oasis.opendocument.spreadsheet'),
      'content.xml': new TextEncoder().encode('<x/>'),
    });
    expect(sniffDocumentFormat(spreadsheet)).toBeNull();
  });

  it('recognises rtf ahead of the generic text test', () => {
    expect(sniffDocumentFormat(buildRtf('Hello.'))).toBe('rtf');
  });

  it('classifies plain UTF-8 as text', () => {
    expect(sniffDocumentFormat(Buffer.from('# Heading\n\nBody with émoji 🎉', 'utf8'))).toBe('text');
  });

  it('rejects bytes carrying an embedded NUL', () => {
    expect(sniffDocumentFormat(Buffer.from('valid text\u0000then binary', 'utf8'))).toBeNull();
  });

  it('rejects invalid UTF-8', () => {
    expect(sniffDocumentFormat(Buffer.from([0xff, 0xfe, 0x41, 0x42]))).toBeNull();
  });

  it('rejects an empty buffer', () => {
    expect(sniffDocumentFormat(Buffer.alloc(0))).toBeNull();
  });
});

// =============================================================================
// Claimed-vs-actual reconciliation
// =============================================================================

describe('resolveDocumentFormat', () => {
  it('accepts plain text under either a .md or a .txt claim', () => {
    const text = Buffer.from('Just words.', 'utf8');
    expect(resolveDocumentFormat(text, 'notes.md')).toBe('md');
    expect(resolveDocumentFormat(text, 'notes.txt')).toBe('txt');
  });

  it('rejects a PDF body sent under a .docx name', async () => {
    const pdf = await buildPdf(['Hello.']);
    const error = await expectRejection(
      async () => resolveDocumentFormat(pdf, 'disguised.docx'),
      'mediaType',
    );
    expect(error.message).toBe('File is not a valid DOCX');
  });

  it('rejects a docx body sent under a .odt name', async () => {
    await expectRejection(
      async () => resolveDocumentFormat(buildDocx([{ text: 'Body.' }]), 'disguised.odt'),
      'mediaType',
    );
  });

  it('rejects an unsupported extension before looking at the bytes', async () => {
    const error = await expectRejection(
      async () => resolveDocumentFormat(Buffer.from('plain', 'utf8'), 'notes.png'),
      'mediaType',
    );
    expect(error.message).toContain('Supported formats');
  });

  it('rejects rtf bytes sent under a .txt name', async () => {
    await expectRejection(
      async () => resolveDocumentFormat(buildRtf('Hello.'), 'notes.txt'),
      'mediaType',
    );
  });
});

// =============================================================================
// Per-format extraction
// =============================================================================

describe('extractDocumentText', () => {
  it('extracts text and a page count from a real PDF', async () => {
    const pdf = await buildPdf(['Hello from page one.', 'Second page text.']);
    const result = await extractDocumentText(pdf, 'report.pdf');

    expect(result.format).toBe('pdf');
    expect(result.totalPages).toBe(2);
    expect(result.text).toContain('Hello from page one.');
    expect(result.text).toContain('Second page text.');
  });

  it('extracts docx as Markdown so headings survive into the prompt', async () => {
    const docx = buildDocx([
      { text: 'Quarterly Report', style: 'Heading1' },
      { text: 'Revenue grew by 12 percent.' },
    ]);
    const result = await extractDocumentText(docx, 'q3.docx');

    expect(result.format).toBe('docx');
    expect(result.text).toContain('# Quarterly Report');
    expect(result.text).toContain('Revenue grew by 12 percent.');
    expect(result.totalPages).toBeUndefined();
  });

  it('extracts a docx with a pathological embedded style map without stalling (GHSA-fp33-4hh4-xjj5)', async () => {
    // An unterminated quoted string of backslash escapes, which mammoth reads
    // from the package itself. Before 1.12.3 the tokeniser backtracked
    // exponentially over it. The regex is synchronous, so Vitest cannot
    // interrupt it. On 1.12.0, after an earlier conversion, this input has taken
    // 4.6 s to 6.5 s; in a fresh process far longer (30 s to 52 s already for one
    // repeat fewer). So one ordinary conversion runs first: a regression overruns
    // the bound by seconds.
    await extractDocumentText(buildDocx([{ text: 'Warm-up.' }]), 'warm-up.docx');
    const docx = buildDocx([{ text: 'Body text survives.' }], {
      'mammoth/style-map': strToU8(`'${'\\\\'.repeat(22)}`),
    });

    const startedAt = performance.now();
    const result = await extractDocumentText(docx, 'styled.docx');

    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(result.text).toContain('Body text survives.');
  }, 30_000);

  it('extracts odt headings, paragraphs and list items', async () => {
    const odt = buildOdt(
      '<text:h text:outline-level="1">Migration Plan</text:h>' +
      '<text:p>Cut over on <text:span>Friday</text:span> &amp; verify.</text:p>' +
      '<text:list>' +
      '<text:list-item><text:p>Back up the database</text:p></text:list-item>' +
      '<text:list-item><text:p>Drain the queue</text:p></text:list-item>' +
      '</text:list>',
    );
    const result = await extractDocumentText(odt, 'plan.odt');

    expect(result.format).toBe('odt');
    expect(result.text).toContain('# Migration Plan');
    expect(result.text).toContain('Cut over on Friday & verify.');
    expect(result.text).toContain('- Back up the database');
    expect(result.text).toContain('- Drain the queue');
    expect(result.totalPages).toBeUndefined();
  });

  it('preserves ODT repeated and default spaces alongside tabs and breaks', async () => {
    const odt = buildOdt('<text:p>A<text:s text:c="4"/>B<text:s/>C<text:tab/>D<text:line-break/>E<text:s text:c=\'2\'/>F</text:p>');
    expect((await extractDocumentText(odt, 'spaces.odt')).text).toBe('A    B C\tD\nE  F');
    const zero = buildOdt('<text:p>A<text:s text:c="0"/>B</text:p>');
    expect((await extractDocumentText(zero, 'zero.odt')).text).toBe('AB');
  });

  describe('odt structural walk (#1734)', () => {
    /** A footnote as LibreOffice writes it: the citation mark, then the note body. */
    const footnote = (mark: string, bodyXml: string): string =>
      `<text:note text:id="ftn${mark}" text:note-class="footnote">` +
      `<text:note-citation>${mark}</text:note-citation>` +
      `<text:note-body><text:p>${bodyXml}</text:p></text:note-body></text:note>`;

    /** The text extracted from an .odt whose `office:text` holds `bodyXml`. */
    const odtText = async (bodyXml: string, options?: Parameters<typeof buildOdt>[2]): Promise<string> =>
      (await extractDocumentText(buildOdt(bodyXml, {}, options), 'test.odt')).text;

    it('keeps the text after an embedded footnote, in document order', async () => {
      const odt = buildOdt(
        '<text:p>Before<text:note text:id="ftn1" text:note-class="footnote">' +
        '<text:note-citation>1</text:note-citation>' +
        '<text:note-body><text:p>Footnote</text:p></text:note-body>' +
        '</text:note>AFTER_SENTINEL</text:p>',
      );
      // The note body splits its paragraph where the note sits; the rendered
      // citation mark ("1") is not text and is dropped.
      expect(await extractDocumentText(odt, 'notes.odt')).toEqual({
        format: 'odt',
        text: 'Before\nFootnote\nAFTER_SENTINEL',
      });
    });

    it('splits a paragraph around each of two footnotes', async () => {
      expect(await odtText(`<text:p>Alpha${footnote('1', 'One')} Beta${footnote('2', 'Two')} Gamma</text:p>`))
        .toBe('Alpha\nOne\nBeta\nTwo\nGamma');
    });

    it('keeps list bullets and table cells intact around a footnote', async () => {
      const text = await odtText(
        '<text:list>' +
        `<text:list-item><text:p>Install${footnote('1', 'Needs admin rights.')} the agent</text:p></text:list-item>` +
        '<text:list-item><text:p>Restart</text:p></text:list-item>' +
        '</text:list>' +
        '<table:table><table:table-row>' +
        `<table:table-cell><text:p>Port${footnote('2', 'TCP only.')} 8443</text:p></table:table-cell>` +
        '<table:table-cell><text:p>Open</text:p></table:table-cell>' +
        '</table:table-row></table:table>',
      );
      // The bullet marks the item's first line only; the note and the rest of
      // the item follow as plain lines.
      expect(text).toBe('- Install\nNeeds admin rights.\nthe agent\n- Restart\nPort\nTCP only.\n8443\nOpen');
    });

    describe('change tracking', () => {
      /** A deletion region as LibreOffice records it: the removed text lives only here. */
      const deleted = (id: string, contentXml: string): string =>
        `<text:changed-region text:id="${id}"><text:deletion>` +
        '<office:change-info><dc:creator>Ann</dc:creator><dc:date>2026-01-01T00:00:00</dc:date></office:change-info>' +
        `${contentXml}</text:deletion></text:changed-region>`;
      const inserted = (id: string): string =>
        `<text:changed-region text:id="${id}"><text:insertion>` +
        '<office:change-info><dc:creator>Ann</dc:creator></office:change-info></text:insertion></text:changed-region>';
      const tracked = (regions: string, recording = 'true'): string =>
        `<text:tracked-changes text:track-changes="${recording}">${regions}</text:tracked-changes>`;
      const body =
        '<text:p>Kept first.</text:p>' +
        '<text:p>Keep <text:change-start text:change-id="ct3"/>added words<text:change-end text:change-id="ct3"/>' +
        ' and <text:change text:change-id="ct2"/>tail.</text:p>' +
        '<text:change text:change-id="ct1"/>';
      const regions =
        deleted('ct1', '<text:p>Deleted paragraph SENTINEL.</text:p>') +
        deleted('ct2', '<text:p>deleted run SENTINEL</text:p>') +
        inserted('ct3');
      const expected = 'Kept first.\nKeep added words and tail.';

      it('drops deleted paragraphs and runs and keeps inserted text', async () => {
        expect(await odtText(tracked(regions) + body)).toBe(expected);
      });

      it('reads the same with change recording turned off', async () => {
        expect(await odtText(tracked(regions, 'false') + body)).toBe(expected);
      });

      it('accepts an empty self-closing tracked-changes element', async () => {
        expect(await odtText('<text:tracked-changes/><text:p>Only text</text:p>')).toBe('Only text');
      });

      it('drops a tracked-changes block wherever the walk finds it', async () => {
        const text = await odtText(
          '<text:section text:name="S1"><text:p>In section</text:p>' +
          tracked(deleted('ct1', '<text:p>Gone SENTINEL</text:p>')) +
          '<text:p>After block</text:p></text:section>',
        );
        expect(text).toBe('In section\nAfter block');
      });
    });

    it('bullets every paragraph of a list item, also after a nested list', async () => {
      const text = await odtText(
        '<text:list><text:list-item>' +
        '<text:p>Prepare</text:p>' +
        '<text:list><text:list-item><text:p>Back up</text:p></text:list-item></text:list>' +
        '<text:p>then confirm</text:p>' +
        '</text:list-item></text:list>',
      );
      expect(text).toBe('- Prepare\n- Back up\n- then confirm');
    });

    it('bullets only the paragraphs a list item holds directly', async () => {
      // A paragraph inside a table cell inside a list item belongs to the cell.
      const text = await odtText(
        '<text:list>' +
        '<text:list-item><text:p>First</text:p><text:p>still first</text:p></text:list-item>' +
        '<text:list-item><table:table><table:table-row><table:table-cell>' +
        '<text:p>In a cell</text:p>' +
        '</table:table-cell></table:table-row></table:table></text:list-item>' +
        '</text:list>',
      );
      expect(text).toBe('- First\n- still first\nIn a cell');
    });

    it('reads a frame text box in place, keeping its heading and list', async () => {
      const text = await odtText(
        '<text:p>See<draw:frame draw:name="Checklist"><draw:text-box>' +
        '<text:h text:outline-level="2">Checklist</text:h>' +
        '<text:list><text:list-item><text:p>Back up<text:tab/>daily</text:p></text:list-item></text:list>' +
        '</draw:text-box></draw:frame>below.</text:p>',
      );
      expect(text).toBe('See\n## Checklist\n- Back up\tdaily\nbelow.');
    });

    it('splits a heading around its note and keeps an endnote where it sits', async () => {
      const text = await odtText(
        `<text:h text:outline-level="2">Scope${footnote('1', 'Draft.')} and limits</text:h>` +
        '<text:p><text:note text:id="edn1" text:note-class="endnote">' +
        '<text:note-citation text:label="*"/>' +
        '<text:note-body><text:p>Lead note.</text:p></text:note-body></text:note>Body text</text:p>',
      );
      // The heading marker stays on the heading's first line; a note that opens
      // its paragraph comes before the paragraph's own text.
      expect(text).toBe('## Scope\nDraft.\nand limits\nLead note.\nBody text');
    });

    it('writes a note that opens a heading or list item before its marker', async () => {
      // Document order: the note comes first, so the item's marker follows it.
      // In Markdown the note line then reads as part of the previous item.
      const text = await odtText(
        '<text:list>' +
        '<text:list-item><text:p>Prev</text:p></text:list-item>' +
        `<text:list-item><text:p>${footnote('1', 'Item note')}Item</text:p></text:list-item>` +
        '</text:list>' +
        `<text:h text:outline-level="2">${footnote('2', 'Heading note')}Title</text:h>`,
      );
      expect(text).toBe('- Prev\nItem note\n- Item\nHeading note\n## Title');
    });

    it('reads heading levels written with single quotes or spaces', async () => {
      expect(await odtText("<text:h text:outline-level='3'>Deep</text:h>")).toBe('### Deep');
      expect(await odtText('<text:h text:outline-level = "4">Spaced</text:h>')).toBe('#### Spaced');
    });

    it('drops comments but keeps the text between ranged comments', async () => {
      const text = await odtText(
        '<text:p>Deploy <office:annotation office:name="c1"><dc:creator>Ann</dc:creator>' +
        '<text:p>Which agent?</text:p></office:annotation>the agent' +
        '<office:annotation-end office:name="c1"/> after ' +
        '<office:annotation><dc:creator>Bob</dc:creator><text:p>Who reviews?</text:p></office:annotation>' +
        'review.</text:p>',
      );
      expect(text).toBe('Deploy the agent after review.');
    });

    it('drops an unclosed comment up to the end of its paragraph', async () => {
      // An empty comment is just an anchor. One that never closes loses its
      // content up to the end tag at its depth (here its paragraph's), and the
      // paragraphs after it are read as usual.
      const text = await odtText(
        '<text:p>A<office:annotation office:name="empty"/>B</text:p>' +
        '<text:p>Kept<office:annotation><dc:creator>Ann</dc:creator><text:p>never closed</text:p></text:p>' +
        '<text:p>Next</text:p>',
      );
      expect(text).toBe('AB\nKept\nNext');
    });

    it('reads a self-closing paragraph as an empty line', async () => {
      expect(await odtText('<text:p>One</text:p><text:p text:style-name="Empty"/><text:p>Two</text:p>'))
        .toBe('One\n\nTwo');
    });

    it('reads paragraphs placed directly in office:body', async () => {
      expect(await odtText('<text:p>Direct body text</text:p>', { officeText: false })).toBe('Direct body text');
    });

    it('never expands entities declared in a DTD', async () => {
      const doctype = '<!DOCTYPE office:document-content [' +
        '<!ENTITY lol "LOL"><!ENTITY xxe SYSTEM "file:///etc/passwd">]>';
      expect(await odtText('<text:p>&lol; &xxe; &amp; done</text:p>', { doctype })).toBe('&lol; &xxe; & done');
    });

    it('decodes each character reference once', async () => {
      // `&#38;` is "&", so `&#38;lt;b&#38;gt;` is the text `&lt;b&gt;`, not a tag.
      expect(await odtText('<text:p>&#38;lt;b&#38;gt; and &amp;lt;i&amp;gt; and &#x26;amp;</text:p>'))
        .toBe('&lt;b&gt; and &lt;i&gt; and &amp;');
    });

    it('replaces references to code points XML does not allow instead of failing', async () => {
      expect(await odtText('<text:p>a&#99999999;b&#xD800;c&#0;d&#x1F600;e&#233;</text:p>'))
        .toBe('a\uFFFDb\uFFFDc\uFFFDd\u{1F600}e\u00E9');
    });

    it('reads CDATA literally and skips comments, processing instructions and quoted >', async () => {
      expect(await odtText('<text:p text:style-name="a>b">a<![CDATA[<b> & c]]>d<!-- don\'t > -->e<?pi x?>f</text:p>'))
        .toBe('a<b> & cdef');
    });

    it.each([
      ['a tag cut short', '<text:p>Kept</text:p><text:p text:style-na', 'Kept'],
      ['a paragraph never closed', '<text:p>Kept</text:p><text:p>Cut off', 'Kept\nCut off'],
      ['a comment never closed', '<text:p>Kept</text:p><!-- never closed <text:p>Lost</text:p>', 'Kept'],
      ['an instruction never closed', '<text:p>Kept</text:p><?pi never closed <text:p>Lost</text:p>', 'Kept'],
      ['a CDATA section never closed', '<text:p>Kept</text:p><text:p>Cut<![CDATA[ lost', 'Kept\nCut'],
      ['an unbalanced quote', '<text:p>Kept</text:p><text:p text:style-name="P1>Still read</text:p>', 'Kept\nStill read'],
      ['a stray <', '<text:p>a < b</text:p><text:p>Next</text:p>', 'a < b\nNext'],
      ['stray end tags', '</x></y><text:p>a</text:p>', 'a'],
      ['a mismatched end tag', '<text:p>a<text:span>b</text:p><text:p>c</text:p>', 'ab\nc'],
      ['an input cut inside a quoted value holding >', '<text:p>Kept</text:p><text:p text:style-name="x>tail', 'Kept\ntail'],
      ['declarations inside a paragraph', '<text:p>a<!x>b</text:p>c<text:p>d<!y <text:span>e</text:span></text:p>', 'ab\nde'],
    ])('never fails on %s and keeps the text it can read', async (_shape, bodyXml, expected) => {
      // `closed: false` ends content.xml right after the body, as a cut-off entry does.
      expect(await odtText(bodyXml, { closed: false })).toBe(expected);
    });

    it('reads a tag with millions of attributes without failing', async () => {
      // 18 MB of attributes in one start tag; the noise entry keeps the archive
      // under the expansion-ratio cap so the bytes reach the reader.
      const odt = buildOdt(
        `<text:h ${'a="b" '.repeat(3_000_000)}text:outline-level="2">Title</text:h>`,
        { 'Pictures/noise.bin': incompressibleEntry(256 * 1024) },
      );
      expect((await extractDocumentText(odt, 'attributes.odt')).text).toBe('## Title');
    });

    it('tracks at most 64 open paragraphs, reading deeper ones into the innermost', async () => {
      const lines = (await odtText('<text:p>a'.repeat(10_000))).split('\n');
      // Each of the first 63 is ended by the next one opening; the 64th takes
      // the text of every paragraph opened inside it. Nothing is lost.
      expect(lines).toHaveLength(64);
      expect(lines.slice(0, 63)).toEqual(Array.from({ length: 63 }, () => 'a'));
      expect(lines[63]).toBe('a'.repeat(10_000 - 63));
    });

    it('reads unclosed markup in linear time', async () => {
      // 0.9 MB, under the ratio floor. Re-scanning to the end of the document
      // for every unclosed tag takes seconds here; one forward pass, milliseconds.
      const text = await odtText('<text:p>a'.repeat(100_000));
      expect(text.replaceAll('\n', '')).toBe('a'.repeat(100_000));
    }, 5_000);

    it('charges repeated spaces in separate and nested paragraphs to one budget', async () => {
      // Either run fits the limit alone; together they exceed it.
      const odt = buildOdt(
        '<text:p>A<text:s text:c="11000000"/></text:p>' +
        `<text:p>B${footnote('1', 'C<text:s text:c="11000000"/>')}</text:p>`,
      );
      await expectRejection(() => extractDocumentText(odt, 'spaces.odt'), 'unprocessable');
    });
  });

  it('rejects ODT repeated-space expansion beyond the combined document limit', async () => {
    const odt = buildOdt('<text:p>A<text:s text:c="11000000"/><text:s text:c="11000000"/>B</text:p>');
    await expectRejection(() => extractDocumentText(odt, 'spaces.odt'), 'unprocessable');
    const huge = buildOdt('<text:p>A<text:s text:c="999999999999999999999999"/>B</text:p>');
    await expectRejection(() => extractDocumentText(huge, 'spaces.odt'), 'unprocessable');
  });

  it('strips rtf control words down to the body text', async () => {
    const result = await extractDocumentText(buildRtf('Deploy on Monday.'), 'memo.rtf');

    expect(result.format).toBe('rtf');
    expect(result.text).toBe('Deploy on Monday.');
    // The font and colour tables must not leak into the text.
    expect(result.text).not.toContain('Calibri');
    expect(result.text).not.toContain('Riched20');
  });

  it('reads markdown, text and YAML through untouched', async () => {
    const markdown = '# Title\n\n- one\n- two\n';
    const md = await extractDocumentText(Buffer.from(markdown, 'utf8'), 'notes.md');
    expect(md).toEqual({ format: 'md', text: markdown });

    const plain = 'Line one.\nLine two.\n';
    const txt = await extractDocumentText(Buffer.from(plain, 'utf8'), 'notes.txt');
    expect(txt).toEqual({ format: 'txt', text: plain });

    const yaml = 'services:\n  - api\n';
    const yml = await extractDocumentText(Buffer.from(yaml, 'utf8'), 'config.yml');
    expect(yml).toEqual({ format: 'yaml', text: yaml });
  });

  it('rejects a text file carrying an embedded NUL', async () => {
    await expectRejection(
      () => extractDocumentText(Buffer.from('text\u0000binary', 'utf8'), 'notes.txt'),
      'mediaType',
    );
  });

  it('reports a corrupt PDF as unprocessable rather than unsupported', async () => {
    const corrupt = Buffer.concat([Buffer.from('%PDF-1.7\n', 'ascii'), Buffer.from('garbage')]);
    const error = await expectRejection(
      () => extractDocumentText(corrupt, 'broken.pdf'),
      'unprocessable',
    );
    expect(error.message).toContain('Failed to extract text from PDF');
  });
});

// =============================================================================
// rtfToText
// =============================================================================

// Source text written with one character per byte, as RTF's escapes and
// legacy code pages do; the byte-level contract is tested separately below.
const rtfFromSource = (source: string): string => rtfToText(Buffer.from(source, 'latin1'));

describe('rtfToText', () => {
  it('turns \\par into line breaks', () => {
    expect(rtfFromSource('{\\rtf1 First line.\\par Second line.}')).toBe('First line.\nSecond line.');
  });

  it('decodes escaped literals and unicode escapes', () => {
    expect(rtfFromSource("{\\rtf1 A \\{brace\\} pair, a \\\\ backslash and \\u233?.}"))
      .toBe('A {brace} pair, a \\ backslash and é.');
  });

  it('turns the non-breaking space control symbol into a space', () => {
    expect(rtfFromSource('{\\rtf1 Section\\~4 follows.}')).toBe('Section 4 follows.');
  });

  it('decodes \\\' hex bytes', () => {
    expect(rtfFromSource("{\\rtf1 caf\\'e9}")).toBe('café');
  });

  it('drops nested destination groups whole', () => {
    const rtf = '{\\rtf1{\\fonttbl{\\f0\\fnil Calibri;}{\\f1\\fnil Arial;}}Body text.}';
    expect(rtfFromSource(rtf)).toBe('Body text.');
  });

  it('emits a Word-style \\u character once, skipping its \\\' hex fallback (#1733)', () => {
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg1251\\uc1 \\u1055\\'cf\\u1088\\'f0}")).toBe('Пр');
  });

  it('decodes \\\'80 as the euro sign under \\ansicpg1252', () => {
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg1252 Price: 5\\'80}")).toBe('Price: 5€');
  });

  it('reads \\\' hex bytes as windows-1252 unless a supported \\ansicpg is in force', () => {
    // LibreOffice writes no \ansicpg at all.
    expect(rtfFromSource("{\\rtf1\\ansi \\'93quoted\\'94 \\'96 caf\\'e9}")).toBe('“quoted” – café');
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg99999 \\'80}")).toBe('€');
    // A code page applies from where it is declared.
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg1251 \\'cf\\ansicpg1252 \\'cf}")).toBe('ПÏ');
  });

  it.each([
    [866, "\\'8f", 'П'],
    [874, "\\'a1", 'ก'],
    // Double-byte pages: a trail byte may be escaped or written raw (`\'81B`).
    [932, "\\'82\\'a0\\'81B\\'83\\'5c", 'あ。ソ'],
    [936, "\\'c4\\'e3", '你'],
    [949, "\\'b0\\'a1", '가'],
    [950, "\\'a7A\\'a4\\'a4", '你中'],
    [1250, "\\'8a", 'Š'],
    [1251, "\\'cf", 'П'],
    [1252, "\\'80", '€'],
    [1253, "\\'c1", 'Α'],
    [1254, "\\'d0", 'Ğ'],
    [1255, "\\'e0", 'א'],
    [1256, "\\'c7", 'ا'],
    [1257, "\\'c0", 'Ą'],
    [1258, "\\'d5", 'Ơ'],
    [10000, "\\'8e", 'é'],
    [10007, "\\'8f", 'П'],
    [65001, "\\'c3\\'a9\\'e2\\'82\\'ac", 'é€'],
  ])('decodes \\ansicpg%i bytes', (codePage, bytes, expected) => {
    expect(rtfFromSource(`{\\rtf1\\ansi\\ansicpg${codePage} ${bytes}}`)).toBe(expected);
  });

  it('decodes \\ansicpg949 as Windows cp949, UHC syllables included', () => {
    // 됬 and 뷁 are in cp949's UHC extension; strict EUC-KR misreads them and
    // the characters after them.
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg949 \\'89\\'e7\\'b0\\'a1\\'b3\\'aa\\'b4\\'d9 \\'94\\'ee\\'b0\\'a1}"))
      .toBe('됬가나다 뷁가');
    // The first and last UHC syllables, and the two signs Windows added.
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg949 \\'81\\'41\\'c6\\'52\\'a2\\'e6\\'a2\\'e7}")).toBe('갂힣€®');
    // An unmapped pair is U+FFFD, and an ASCII trail byte is read again.
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg949 \\'c7\\'41\\'80x}")).toBe('\uFFFDA\uFFFDx');
  });

  it('decodes the cp949 user-defined rows C9 and FE to the private use area', () => {
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg949 \\'c9\\'a1\\'fe\\'fe}")).toBe('\uE000\uE0BB');
  });

  it('keeps a double-byte character whole across a wrapped source line', () => {
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg932 \\'82\r\n\\'a0\\'81\r\nB}")).toBe('あ。');
  });

  it('falls back to windows-1252, then Latin-1, when TextDecoder lacks a code page', () => {
    const RealTextDecoder = globalThis.TextDecoder;
    class OnlyWindows1252 extends RealTextDecoder {
      constructor(...args: ConstructorParameters<typeof RealTextDecoder>) {
        if (args[0] !== 'windows-1252') throw new RangeError(`Unsupported encoding: ${String(args[0])}`);
        super(...args);
      }
    }
    class NoLegacyEncodings {
      constructor() {
        throw new RangeError('No legacy encodings in this build');
      }
    }
    const decodeWith = (decoder: unknown, rtf: string): string => {
      vi.stubGlobal('TextDecoder', decoder);
      try {
        return rtfFromSource(rtf);
      } finally {
        vi.unstubAllGlobals();
      }
    };

    expect(decodeWith(OnlyWindows1252, "{\\rtf1\\ansicpg1251 \\'cf\\'80}")).toBe('Ï€');
    expect(decodeWith(NoLegacyEncodings, "{\\rtf1\\ansicpg1251 caf\\'e9 \\'80}")).toBe('café \u0080');
  });

  it('skips \\uc fallback units, across a wrapped line, until a brace ends them', () => {
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg932\\uc2 \\u12354\\'82\\'a0\\u12356\\'82\\'a2}")).toBe('あい');
    expect(rtfFromSource('{\\rtf1\\uc3 \\u1055abcd}')).toBe('Пd');
    // A source line break is not a fallback unit, and writes nothing: a raw
    // line break is not text (#2112).
    expect(rtfFromSource('{\\rtf1\\uc2 \\u1055\r\nabc}')).toBe('Пc');
    expect(rtfFromSource('{\\rtf1\\uc2 {\\u1055}x}')).toBe('Пx');
  });

  it('skips no fallback under \\uc0', () => {
    // TextEdit's form: no fallback, so the trailing `?` is real text.
    expect(rtfFromSource('{\\rtf1\\ansi\\uc0\\u1055 \\u1088 ?}')).toBe('Пр?');
  });

  it('counts a formatting control word or a control symbol as one fallback unit', () => {
    expect(rtfFromSource('{\\rtf1\\ansi A\\u160\\~B}')).toBe('A\u00a0B');
    expect(rtfFromSource('{\\rtf1\\ansi A\\u1055\\b B}')).toBe('AПB');
  });

  it('ends a pending fallback at a control word the reader acts on', () => {
    // None of these can be an ANSI fallback, so a writer that left one out
    // keeps its next character, paragraph mark, tab or \uc change.
    expect(rtfFromSource("{\\rtf1 \\u1055\\u1088\\'f0}")).toBe('Пр');
    expect(rtfFromSource('{\\rtf1 \\u-10179\\u-8704?}')).toBe('😀');
    expect(rtfFromSource("{\\rtf1 \\u1055\\'cf\\par \\u1088\\par x\\u1080\\line y\\u1074\\tab z}"))
      .toBe('П\nр\nxи\nyв\tz');
    expect(rtfFromSource('{\\rtf1 \\u1055\\uc0\\u1088 x}')).toBe('Прx');
  });

  it('restores the enclosing \\uc count when a group closes', () => {
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg1251{\\uc0 \\u1055?}\\u1088\\'f0}")).toBe('П?р');
    expect(
      rtfFromSource("{\\rtf1\\ansi\\ansicpg1251{\\uc0 \\u1055?{\\uc2 \\u1088\\'f0\\'f0}\\u1080?}\\u1074\\'e2}"),
    ).toBe('П?ри?в');
    expect(rtfFromSource('{\\rtf1{\\uc0 \\u1055}\\u1088?}')).toBe('Пр');
  });

  it('reads negative \\u values as code points above 32767', () => {
    // LibreOffice's form for 한국어, with an escaped `?` fallback.
    expect(rtfFromSource("{\\rtf1\\ansi \\u-10916\\'3f\\u-21139\\'3f\\u-14924\\'3f}")).toBe('한국어');
  });

  it('joins a surrogate pair written as two \\u escapes', () => {
    // LibreOffice's form, then Word's.
    expect(rtfFromSource("{\\rtf1\\ansi Emoji \\uc0 \\u-10179\\uc1 \\u-8704\\'3f done}")).toBe('Emoji 😀 done');
    expect(rtfFromSource('{\\rtf1\\ansi \\u-10179?\\u-8704?}')).toBe('😀');
  });

  it('keeps decoded bytes and private-use characters as literal text', () => {
    expect(rtfFromSource("{\\rtf1\\ansi \\'5cpar \\'7bx\\'7d}")).toBe('\\par {x}');
    // rtfToText reads the file's bytes.
    expect(rtfToText(Buffer.from('{\\rtf1 a\uE000b}', 'utf8'))).toBe('a\uE000b');
  });

  it('skips the bytes of a \\binN payload, braces included', () => {
    expect(rtfFromSource('{\\rtf1 Before{\\pict\\wmetafile8\\bin4 {{{{}After text.}')).toBe('BeforeAfter text.');
    // \binN and its data are one fallback unit.
    expect(rtfFromSource('{\\rtf1 \\u1055\\bin2 xyz}')).toBe('Пz');
    // A length past the end of the input stops there.
    expect(rtfFromSource('{\\rtf1 a\\bin99999999 bc')).toBe('a');
  });

  it('keeps text in order across many small output pieces', () => {
    // Two pieces per unit cross several output batches.
    expect(rtfFromSource(`{\\rtf1 ${'a\\~'.repeat(10_000)}}`)).toBe('a '.repeat(10_000).trim());
  });

  it('never throws on unbalanced braces or other malformed input', () => {
    expect(rtfFromSource("}}{\\rtf1\\ansi\\ansicpg1251 \\u1055\\'cf}}}\\u1088\\'f0{{{")).toBe('Пр');
    expect(rtfFromSource('{\\rtf1{\\uc0 }}}\\u1055?')).toBe('П');
    expect(rtfFromSource('{\\rtf1\\uc-1 \\u1055?}')).toBe('П?');
    // A huge \uc drops text only until its group ends.
    expect(rtfFromSource('{\\rtf1{\\uc99999999 \\u1055 eaten}kept}')).toBe('Пkept');
    // A lead byte without its trail decodes to U+FFFD.
    expect(rtfFromSource("{\\rtf1\\ansicpg932 \\'82}")).toBe('\uFFFD');
    expect(rtfFromSource("{\\rtf1\\ansicpg932 x\\'82")).toBe('x\uFFFD');
    expect(rtfFromSource('{\\rtf1 a\\constructor\\toString b\\')).toBe('ab');
    expect(rtfFromSource(`${'{'.repeat(100_000)}x${'}'.repeat(100_000)}`)).toBe('x');
  });

  it('drops a listed destination group whole, with everything nested inside it', () => {
    // Word nests \*\panose in each font and \*\picprop in each picture.
    expect(rtfFromSource('{\\rtf1{\\fonttbl{\\f0\\froman{\\*\\panose 02020603050405020304}Times New Roman;}}Body}'))
      .toBe('Body');
    expect(rtfFromSource('{\\rtf1 Before{\\*\\shppict{\\pict{\\*\\picprop{\\sp{\\sn shapeType}{\\sv 75}}}\\pngblip 89504e47}} after}')).toBe('Before after');
    // Escaped braces inside the group are text, not group boundaries.
    expect(rtfFromSource("{\\rtf1{\\info{\\title a\\}b\\'7dc\\{d}}Body}")).toBe('Body');
  });

  it('reads a backslash and a line break as a paragraph break (#1966)', () => {
    expect(rtfFromSource('{\\rtf1\\ansi first\\\nsecond}')).toBe('first\nsecond');
    expect(rtfFromSource('{\\rtf1 a\\\rb}')).toBe('a\nb');
    // CRLF is one break, not two.
    expect(rtfFromSource('{\\rtf1 a\\\r\nb}')).toBe('a\nb');
    // A raw source newline after an escaped break writes nothing (#2112), so it
    // matches its \par twin.
    expect(rtfFromSource('{\\rtf1 a\\\n\nb}')).toBe('a\nb');
    expect(rtfFromSource('{\\rtf1 a\\\n\nb}')).toBe(rtfFromSource('{\\rtf1 a\\par\nb}'));
    // Three or more still collapse to a blank line.
    expect(rtfFromSource('{\\rtf1 a\\\n\\\n\\\n\\\nb}')).toBe('a\n\nb');
  });

  describe('a raw CR or LF writes nothing (#2112)', () => {
    const lineBreaks = [['LF', '\n'], ['CR', '\r'], ['CRLF', '\r\n']] as const;
    // Each source is written with the line break under test; the text is the same for all three.
    const states: Array<[string, (nl: string) => string, string]> = [
      ['plain text', (nl) => `{\\rtf1 abc${nl}def}`, 'abcdef'],
      ['plain text, space before the break', (nl) => `{\\rtf1 abc ${nl}def}`, 'abc def'],
      ['plain text, space after the break', (nl) => `{\\rtf1 abc${nl} def}`, 'abc def'],
      ['plain text, blank source line', (nl) => `{\\rtf1 abc${nl}${nl}def}`, 'abcdef'],
      ['only breaks between words', (nl) => `{\\rtf1 one${nl}two${nl}three${nl}four}`, 'onetwothreefour'],
      ['a control word it delimits', (nl) => `{\\rtf1 a\\b${nl}bc}`, 'abc'],
      ['a control word, its space, then the break', (nl) => `{\\rtf1 a\\b ${nl}bc}`, 'abc'],
      ['a control word, the break, then a space', (nl) => `{\\rtf1 a\\b${nl} bc}`, 'a bc'],
      ['a control word with a parameter', (nl) => `{\\rtf1 a\\fs24${nl}bc}`, 'abc'],
      ['\\par then a break', (nl) => `{\\rtf1 a\\par${nl}b}`, 'a\nb'],
      ['\\par, a space, then a break', (nl) => `{\\rtf1 a\\par ${nl}b}`, 'a\nb'],
      ['a break, then \\par', (nl) => `{\\rtf1 a${nl}\\par b}`, 'a\nb'],
      ['\\line then a break', (nl) => `{\\rtf1 a\\line${nl}b}`, 'a\nb'],
      ['\\tab then a break', (nl) => `{\\rtf1 a\\tab${nl}b}`, 'a\tb'],
      ['after the control symbol \\~', (nl) => `{\\rtf1 a\\~${nl}b}`, 'a b'],
      ['after the control symbol \\_', (nl) => `{\\rtf1 a\\_${nl}b}`, 'a-b'],
      ['after an escaped brace', (nl) => `{\\rtf1 a\\}${nl}b}`, 'a}b'],
      ['after an escaped backslash', (nl) => `{\\rtf1 a\\\\${nl}b}`, 'a\\b'],
      ['after a finished \\\'hh run', (nl) => `{\\rtf1\\ansi caf\\'e9${nl}!}`, 'café!'],
      ['inside a pending \\\'hh byte run', (nl) => `{\\rtf1\\ansi\\ansicpg932 \\'82${nl}\\'a0\\'81${nl}B}`, 'あ。'],
      ['inside a \\ucN fallback, which it does not count', (nl) => `{\\rtf1\\uc2 \\u1055${nl}abc}`, 'Пc'],
      ['a \\uc1 fallback after a break', (nl) => `{\\rtf1 \\u1055${nl}?b}`, 'Пb'],
      ['a \\uc1 fallback, a break, a space', (nl) => `{\\rtf1 \\u1055${nl} b}`, 'Пb'],
      ['a \\uc1 fallback, then a \\\'hh byte after a break', (nl) => `{\\rtf1\\ansi\\ansicpg1251 \\u1055${nl}\\'cfx}`, 'Пx'],
      ['a \\uc2 fallback with units separated by a break', (nl) => `{\\rtf1\\uc2 \\u1055a${nl}bc}`, 'Пc'],
      ['a \\uc1 fallback ended by \\par after a break', (nl) => `{\\rtf1 \\u1055${nl}\\par b}`, 'П\nb'],
      ['a backslash and a line break', (nl) => `{\\rtf1 a\\${nl}b}`, 'a\nb'],
      ['a backslash and a break, then a raw break', (nl) => `{\\rtf1 a\\${nl}${nl}b}`, 'a\nb'],
      ['a raw break, then a backslash and a break', (nl) => `{\\rtf1 a${nl}\\${nl}b}`, 'a\nb'],
      ['inside a skipped destination', (nl) => `{\\rtf1 a{\\fonttbl x${nl}y${nl}z}b}`, 'ab'],
      ['inside a skipped ignorable destination', (nl) => `{\\rtf1 a{\\*\\x 1${nl}2}b}`, 'ab'],
      ['after {', (nl) => `{\\rtf1 a{${nl}b}c}`, 'abc'],
      ['before }', (nl) => `{\\rtf1 a{b${nl}}c}`, 'abc'],
      ['after }', (nl) => `{\\rtf1 a{b}${nl}c}`, 'abc'],
      ['between groups, with spaces in the text', (nl) => `{\\rtf1 {one }${nl}{two}${nl}{ three}}`, 'one two three'],
      ['the text of the #2112 report', (nl) =>
        `{\\rtf1\\ansi\\pard\\plain{${nl}Second paragraph with a }{{\\field{\\*\\fldinst HYPERLINK "https://example.com/x" }` +
        `{\\fldrslt {\\ul${nl}fixture link}{}}}${nl} inside.}${nl}\\par}`,
      'Second paragraph with a fixture link inside.'],
    ];

    describe.each(lineBreaks)('%s', (_name, nl) => {
      it.each(states)('%s', (_state, source, expected) => {
        expect(rtfFromSource(source(nl))).toBe(expected);
      });
    });

    it('still breaks once for \\par, \\line and a backslash before a line break, with a raw break before or after', () => {
      for (const nl of ['\n', '\r', '\r\n']) {
        for (const source of [
          `{\\rtf1 a\\par b}`, `{\\rtf1 a\\par${nl}b}`, `{\\rtf1 a${nl}\\par b}`,
          `{\\rtf1 a\\line b}`, `{\\rtf1 a\\line${nl}b}`, `{\\rtf1 a${nl}\\line b}`,
          `{\\rtf1 a\\${nl}b}`, `{\\rtf1 a${nl}\\${nl}b}`,
        ]) {
          expect(rtfFromSource(source)).toBe('a\nb');
        }
      }
    });

    it('still writes explicit line-break characters', () => {
      expect(rtfFromSource("{\\rtf1 a\\'0d\\'0ab\\u13?\\u10?c}")).toBe('a\nb\nc');
    });

    it('reads \\binN data holding raw line breaks as data', () => {
      expect(rtfFromSource('{\\rtf1 a\\bin4 \r\n\r\nb}')).toBe('ab');
    });
  });

  it('extracts a TextEdit-shaped document the same with backslash-newline as with \\par (#1966)', () => {
    const textEdit = (lineBreak: string): string => [
      '{\\rtf1\\ansi\\ansicpg1252\\cocoartf2761',
      '\\cocoatextscaling0\\cocoaplatform0{\\fonttbl\\f0\\fswiss\\fcharset0 Helvetica;}',
      '{\\colortbl;\\red255\\green255\\blue255;}',
      '\\pard\\tx720\\tx1440\\pardirnatural\\partightenfactor0',
      '',
      `\\f0\\fs24 \\cf0 First paragraph${lineBreak}Second paragraph${lineBreak}Third paragraph}`,
    ].join('\n');
    const expected = 'First paragraph\nSecond paragraph\nThird paragraph';
    // TextEdit writes the break as `\` + newline; the twin has `\par` and no source newline.
    expect(rtfFromSource(textEdit('\\\n'))).toBe(expected);
    expect(rtfFromSource(textEdit('\\par '))).toBe(expected);
  });

  it('ends a pending \\uN fallback at a backslash-newline break (#1966)', () => {
    expect(rtfFromSource('{\\rtf1\\uc2 \\u1055\\\nb}')).toBe('П\nb');
    expect(rtfFromSource('{\\rtf1 \\u1055?\\\nb}')).toBe('П\nb');
  });

  it('keeps a double-byte character intact before a backslash-newline inside a byte run (#1966)', () => {
    expect(rtfFromSource("{\\rtf1\\ansi\\ansicpg932 \\'82\\'a0\\\n\\'82\\'a2}")).toBe('あ\nい');
  });

  it('stays silent for a backslash-newline inside a skipped destination group (#1966)', () => {
    expect(rtfFromSource('{\\rtf1 a{\\fonttbl x\\\ny\\\r\nz}b}')).toBe('ab');
  });

  it('still drops a trailing lone backslash (#1966)', () => {
    expect(rtfFromSource('{\\rtf1 a\\')).toBe('a');
  });

  it('extractDocumentText keeps backslash-newline paragraph breaks (#1966)', async () => {
    const rtf = Buffer.from('{\\rtf1\\ansi first\\\nsecond}', 'latin1');
    expect(await extractDocumentText(rtf, 'memo.rtf')).toEqual({ format: 'rtf', text: 'first\nsecond' });
  });

  it('skips a destination group of any size without throwing', () => {
    const fonts = '{a}'.repeat(4_000_000);
    expect(rtfFromSource(`{\\rtf1{\\fonttbl${fonts}}Body}`)).toBe('Body');
    expect(rtfFromSource(`{\\rtf1{\\fonttbl${fonts}`)).toBe('');
  });

  it('extractDocumentText decodes a cp1251 Word document end to end (#1733)', async () => {
    const cyrillic = buildRtf("\\uc1\\u1055\\'cf\\u1088\\'f0\\'e8\\'e2\\'e5\\'f2", 1251);
    expect(await extractDocumentText(cyrillic, 'memo.rtf')).toEqual({ format: 'rtf', text: 'Привет' });
    expect((await extractDocumentText(buildRtf("Total: 5\\'80"), 'memo.rtf')).text).toBe('Total: 5€');
  });

  describe('byte contract and whole UTF-8 sequences (#1960)', () => {
    const utf8 = (source: string): Buffer => Buffer.from(source, 'utf8');
    const hex = (...values: number[]): Buffer => Buffer.from(values);
    const rtfOf = (...parts: Array<string | Buffer>): Buffer =>
      Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'latin1') : part)));

    it('returns decoded text unchanged when it is passed as UTF-8 bytes', () => {
      expect(rtfToText(utf8('{\\rtf1 café Привет}'))).toBe('café Привет');
    });

    it('reads a Uint8Array view with a non-zero byteOffset', () => {
      const source = utf8('{\\rtf1 café \\u1055 Привет}');
      const backing = new ArrayBuffer(source.length + 11);
      new Uint8Array(backing).set(source, 7);
      expect(rtfToText(new Uint8Array(backing, 7, source.length))).toBe('café Привет');
    });

    it('reads a raw character after a backslash as one symbol, not its lead byte', () => {
      expect(rtfToText(utf8('{\\rtf1 C:\\Ünterordner\\file}'))).toBe('C:nterordner');
      expect(rtfToText(utf8('{\\rtf1 a\\日b}'))).toBe('ab');
    });

    it('lets a \\uN fallback cover one whole raw character', () => {
      expect(rtfToText(utf8('{\\rtf1 \\u1055 Привет}'))).toBe('Привет');
      expect(rtfToText(utf8('{\\rtf1\\uc2 \\u26085 日本語}'))).toBe('日語');
    });

    it.each([
      ['C2 80', hex(0xc2, 0x80), 0],
      ['DF BF', hex(0xdf, 0xbf), 0],
      ['E0 A0 80', hex(0xe0, 0xa0, 0x80), 0],
      ['ED 9F BF', hex(0xed, 0x9f, 0xbf), 0],
      ['EE 80 80', hex(0xee, 0x80, 0x80), 0],
      ['F0 90 80 80', hex(0xf0, 0x90, 0x80, 0x80), 0],
      ['F4 8F BF BF', hex(0xf4, 0x8f, 0xbf, 0xbf), 0],
      // Not well-formed: one byte is the symbol or the unit, as before, and
      // the rest decodes to one U+FFFD each.
      ['E0 80 80 (overlong)', hex(0xe0, 0x80, 0x80), 2],
      ['ED A0 80 (surrogate)', hex(0xed, 0xa0, 0x80), 2],
      ['F0 80 80 80 (overlong)', hex(0xf0, 0x80, 0x80, 0x80), 3],
      ['F5 80 80 80 (lead above F4)', hex(0xf5, 0x80, 0x80, 0x80), 3],
      ['F4 90 80 80 (above U+10FFFF)', hex(0xf4, 0x90, 0x80, 0x80), 3],
      ['C0 AF (overlong)', hex(0xc0, 0xaf), 1],
      ['E6 97 (truncated at the run end)', hex(0xe6, 0x97), 1],
      ['80 (stray continuation)', hex(0x80), 0],
    ])('keeps the one-byte reading of %s in a control symbol and a fallback skip', (_name, sequence, replacements) => {
      const tail = '\uFFFD'.repeat(replacements);
      expect(rtfToText(rtfOf('{\\rtf1 a\\', sequence, 'b}'))).toBe(`a${tail}b`);
      expect(rtfToText(rtfOf('{\\rtf1 \\u65 ', sequence, 'b}'))).toBe(`A${tail}b`);
    });

    it('keeps the one-byte reading of a sequence cut short by the end of the input', () => {
      expect(rtfToText(rtfOf('{\\rtf1 a\\', hex(0xe6, 0x97)))).toBe('a\uFFFD');
      expect(rtfToText(rtfOf('{\\rtf1 \\u65 ', hex(0xe6, 0x97)))).toBe('A\uFFFD');
    });

    it('skips exactly N bytes of \\binN data that looks like UTF-8', () => {
      expect(rtfToText(rtfOf('{\\rtf1 a\\bin4 ', utf8('ÜÜ'), 'b}'))).toBe('ab');
    });

    it('skips a very large \\ucN over a long raw run in linear time', () => {
      const run = 'я'.repeat(500_000);
      expect(rtfToText(utf8(`{\\rtf1\\uc999999999 \\u65 ${run}b}`))).toBe('A');
    });
  });

  describe('ignorable {\\*\\…} destinations (#1967)', () => {
    it('drops bookmarks and the expanded colour table', () => {
      expect(rtfFromSource('{\\rtf1\\ansi Before{\\*\\bkmkstart mark}After{\\*\\expandedcolortbl;;}}')).toBe('BeforeAfter');
    });

    it('keeps a hyperlink field result and drops its \\fldinst instruction', () => {
      expect(rtfFromSource('{\\rtf1\\ansi A{\\field{\\*\\fldinst HYPERLINK "http://x"}{\\fldrslt link}}B}')).toBe('AlinkB');
      // AppKit nests the instruction in a further group.
      expect(rtfFromSource('{\\rtf1 A{\\field{\\*\\fldinst{HYPERLINK "http://x"}}{\\fldrslt link}}B}')).toBe('AlinkB');
    });

    it.each([
      ['bookmark start', '{\\*\\bkmkstart mark}'],
      ['bookmark end', '{\\*\\bkmkend mark}'],
      ['expanded colour table', '{\\*\\expandedcolortbl;;\\cssrgb\\c0\\c0\\c0;}'],
      ['field instruction', '{\\*\\fldinst HYPERLINK "http://x"}'],
      ['panose', '{\\*\\panose 02020603050405020304}'],
      ['rsid table', '{\\*\\rsidtbl \\rsid1405817 rsidsentinel\\rsid3871291}'],
      ['unlisted rsid-style table', '{\\*\\pgdsctbl{\\pgdsc0\\pgdscuse195 Default Page Style;}}'],
      ['list text', '{\\*\\listtext 1.\\tab}'],
      ['unknown destination', '{\\*\\x hidden {nested} text}'],
    ])('drops the %s group at the top level and nested in kept groups', (_name, group) => {
      expect(rtfFromSource(`{\\rtf1\\ansi A${group}B}`)).toBe('AB');
      expect(rtfFromSource(`{\\rtf1\\ansi {\\b A{\\i {\\ul ${group}}B}}C}`)).toBe('ABC');
    });

    it('keeps the plain-group rule unchanged', () => {
      // Unlisted plain groups keep their text; listed ones drop in either form.
      expect(rtfFromSource('{\\rtf1 A{\\fldrslt link}{\\x plain}B}')).toBe('AlinkplainB');
      expect(rtfFromSource('{\\rtf1 A{\\*\\fonttbl{\\f0 Arial;}}{\\fonttbl{\\f1 Arial;}}B}')).toBe('AB');
    });

    it('keeps text-box text and nothing from shape property pairs', () => {
      const shape = '{\\shp{\\*\\shpinst\\shpleft0\\shpright3600{\\sp{\\sn shapeType}{\\sv 202}}{\\shptxt Box text}}}';
      expect(rtfFromSource(`{\\rtf1 A ${shape} B}`)).toBe('A Box text B');
      // shptxt is kept in its ignorable form too.
      expect(rtfFromSource('{\\rtf1 A{\\*\\shptxt Box}B}')).toBe('ABoxB');
      // An unknown ignorable group inside a kept shpinst is still dropped.
      expect(rtfFromSource('{\\rtf1 {\\*\\shpinst{\\*\\wrapelemhint x}{\\sp{\\sn fFlipH}{\\sv 0}}{\\shptxt Box}}}')).toBe('Box');
    });

    const rawLineBreaks = [['LF', '\n'], ['CR', '\r'], ['CRLF', '\r\n']] as const;

    it.each(rawLineBreaks)('drops a field instruction whose header wraps after { or \\* (%s)', (_name, nl) => {
      for (const header of [`{${nl}\\*\\fldinst`, `{\\*${nl}\\fldinst`, `{${nl}${nl}\\*${nl}${nl}\\fldinst`]) {
        expect(rtfFromSource(`{\\rtf1 A{\\field${header} HYPERLINK "http://x"}{\\fldrslt link}}B}`)).toBe('AlinkB');
      }
      expect(rtfFromSource(`{\\rtf1 A{${nl}\\*${nl}\\bkmkstart mark}B}`)).toBe('AB');
    });

    it.each(rawLineBreaks)('keeps a text box whose header wraps after \\* (%s)', (_name, nl) => {
      // The group is kept; a raw line break in its header is not text (#2112).
      for (const header of [`{\\*${nl}\\shpinst`, `{${nl}\\*${nl}\\shpinst`]) {
        const shape = `{\\shp${header}\\shpleft0{\\sp{\\sn shapeType}{\\sv 202}}{\\shptxt Box text}}}`;
        expect(rtfFromSource(`{\\rtf1 A${shape}B}`)).toBe('ABox textB');
      }
    });

    it('reads a group header past raw line breaks only', () => {
      // A space or a backslash-newline still ends the header: no readable name, dropped.
      expect(rtfFromSource('{\\rtf1 A{\\* \\shptxt Box}B}')).toBe('AB');
      expect(rtfFromSource('{\\rtf1 A{\\*\\\nshptxt Box}B}')).toBe('AB');
      expect(rtfFromSource('{\\rtf1 A{\\*\n junk}B}')).toBe('AB');
      // A plain group past a wrap keeps the plain rule; the wrap writes nothing (#2112).
      expect(rtfFromSource('{\\rtf1 A{\n\\fonttbl{\\f0 Arial;}}{\n\\x plain}B}')).toBe('AplainB');
    });

    it('reads wrapped group headers in linear time', () => {
      const run = '\r\n'.repeat(5_000);
      const groups = `{${run}\\*${run}\\x hidden}v`.repeat(200);
      expect(groups.length).toBeGreaterThan(4_000_000);
      expect(rtfFromSource(`{\\rtf1 ${groups}}`)).toBe('v'.repeat(200));
      // Unclosed kept groups, each followed by a long run.
      expect(rtfFromSource(`{\\rtf1 ${`{${run}`.repeat(200)}x`)).toBe('x');
    }, 5_000);

    it('drops a {\\* group whose name cannot be read', () => {
      expect(rtfFromSource('{\\rtf1 A{\\* junk}B}')).toBe('AB');
      expect(rtfFromSource('{\\rtf1 A{\\*{\\shptxt x}}B}')).toBe('AB');
      expect(rtfFromSource('{\\rtf1 A{\\*\\123 junk}B}')).toBe('AB');
      expect(rtfFromSource("{\\rtf1 A{\\*\\'41 junk}B}")).toBe('AB');
      expect(rtfFromSource('{\\rtf1 A{\\*')).toBe('A');
    });

    it('skips \\binN data inside a skipped ignorable group by length', () => {
      // The payload holds braces that would otherwise close the group early.
      expect(rtfFromSource('{\\rtf1 A{\\*\\x \\bin3 }}}hidden}B}')).toBe('AB');
      // Parsed, `}}leak` would close the property pair and leak into the kept shpinst.
      expect(rtfFromSource('{\\rtf1 A{\\*\\shpinst{\\sp{\\sn pib}{\\sv \\bin6 }}leak}}{\\shptxt Box}}B}')).toBe('ABoxB');
    });

    it('never throws on unbalanced braces around a skipped ignorable group', () => {
      expect(rtfFromSource('{\\rtf1 A{\\*\\x hidden')).toBe('A');
      // Surplus closing braces clear the skip and never go below depth zero.
      expect(rtfFromSource('{\\rtf1 A{\\*\\x hidden}}}}}B{\\*\\y hidden')).toBe('AB');
      expect(rtfFromSource('}}{\\*\\x hidden}visible')).toBe('visible');
      expect(rtfFromSource('{\\rtf1 {\\*\\x a}}visible')).toBe('visible');
    });

    it('skips a deeply nested ignorable group and keeps the text after it', () => {
      const nested = `${'{'.repeat(100_000)}hidden${'}'.repeat(100_000)}`;
      expect(rtfFromSource(`{\\rtf1 A{\\*\\x ${nested}}B}`)).toBe('AB');
      // An ignorable group deep inside kept groups.
      expect(rtfFromSource(`{\\rtf1 ${'{\\b '.repeat(10_000)}{\\*\\bkmkstart m}x${'}'.repeat(10_000)}B}`)).toBe('xB');
    }, 5_000);

    it('skips a 1 MiB ignorable group in linear time and keeps the text after it', () => {
      const payload = '{\\*\\y n}{\\shptxt t}\\par x'.repeat(42_000);
      expect(payload.length).toBeGreaterThan(1_048_576);
      expect(rtfFromSource(`{\\rtf1 A{\\*\\x ${payload}}B}`)).toBe('AB');
    }, 5_000);

    it('extracts a hand-written Word-shaped document (synthetic, not written by Word)', () => {
      // Hand-written after the RTF 1.9.1 spec's description of Word output; no
      // Word-produced file is available. Content is self-authored.
      const word = [
        '{\\rtf1\\adeflang1025\\ansi\\ansicpg1252\\uc1\\adeff31507\\deff0\\deflang1033',
        '{\\fonttbl{\\f0\\fbidi \\froman\\fcharset0\\fprq2{\\*\\panose 02020603050405020304}Times New Roman;}}',
        '{\\colortbl;\\red0\\green0\\blue0;\\red5\\green99\\blue193;}',
        '{\\*\\defchp \\fs24\\lang1033 }{\\*\\defpap \\ql \\li0\\ri0\\widctlpar }',
        '{\\stylesheet{\\ql \\li0\\ri0 Normal;}{\\*\\cs15 \\additive \\ul\\cf2 Hyperlink;}}',
        '{\\*\\rsidtbl \\rsid1405817\\rsid3871291}{\\*\\mmathPr\\mmathFont34\\mbrkBin0}',
        '{\\info{\\author Compendiq}}{\\*\\xmlnstbl {\\xmlns1 http://schemas.microsoft.com/office/word/2003/wordml}}',
        '\\paperw12240\\paperh15840{\\*\\ftnsep \\chftnsep \\par }{\\*\\pnseclvl1\\pnucrm\\pnstart1\\pnindent720\\pnhang {\\pntxta .}}',
        '\\pard\\plain \\ltrpar\\ql {\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid1405817 First paragraph of the Word-shaped case.\\par }',
        '{\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid1405817 Second paragraph with a }{\\field\\fldedit{\\*\\fldinst {\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid3871291  HYPERLINK "https://example.com/compendiq-word" }{\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid3871291 {\\*\\datafield 00d0c9ea79f9bace118c8200aa004ba90b02000000}}}{\\fldrslt {\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\cs15\\ul\\cf2\\insrsid3871291 fixture link}}}{\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid1405817  inside.\\par }',
        '{\\*\\bkmkstart wordmark}{\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid1405817 Third paragraph ends}{\\*\\bkmkend wordmark}{\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid1405817  the Word-shaped case.}{\\shp{\\*\\shpinst\\shpleft0\\shptop0\\shpright3600\\shpbottom1440\\shpbxcolumn\\shpbxignore\\shpbypara\\shpbyignore\\shpwr3\\shpwrk0\\shpz0\\shplid1026{\\sp{\\sn shapeType}{\\sv 202}}{\\sp{\\sn fFlipH}{\\sv 0}}{\\sp{\\sn lTxid}{\\sv 65536}}{\\shptxt \\ltrpar \\pard\\plain \\ltrpar\\ql {\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid1405817 Box text of the Word-shaped case.\\par }}}{\\shprslt{\\*\\do\\dobxcolumn\\dobypara\\dodhgt8193\\dptxbx\\dptxlrtb{\\dptxbxtext\\pard\\plain {\\insrsid1405817 Box text of the Word-shaped case.\\par }}\\dpx0\\dpy0\\dpxsize3600\\dpysize1440}}}{\\rtlch\\fcs1 \\af31507 \\ltrch\\fcs0 \\insrsid1405817 \\par }',
        '{\\*\\themedata 504b030414000600}{\\*\\colorschememapping 3c3f786d6c}{\\*\\latentstyles\\lsdstimax376{\\lsdlockedexcept \\lsdqformat1 Normal;}}{\\*\\datastore 0105000002000000}}',
      ].join('\r\n');
      // Source lines are joined with CR LF, which is not text (#2112).
      expect(rtfFromSource(word)).toBe([
        'First paragraph of the Word-shaped case.',
        'Second paragraph with a fixture link inside.',
        'Third paragraph ends the Word-shaped case.',
        'Box text of the Word-shaped case.',
      ].join('\n'));
    });
  });

  /**
   * Real application-written RTF (#1967), self-authored content only. Each
   * source document sits next to its fixture (`*.source.*`).
   *
   * Maintainer decision of 2026-11-22 (issue #1967): the AppKit/`textutil`
   * file is accepted for TextEdit, and the real Word-written fixture is
   * waived (Word is not available). The second LibreOffice specimen below,
   * from a DOCX source, is not a Word-written file and is not evidence of how
   * Word writes RTF; the Word-shaped cases stay covered by the synthetic
   * hand-written test above.
   *
   * - `appkit-textutil.rtf` (624 bytes): written by the AppKit RTF writer that
   *   TextEdit uses, through `textutil` on macOS 27.2.1 (26B131):
   *   `textutil -convert rtf -output appkit-textutil.rtf appkit-textutil.source.html`.
   *   Not saved from the TextEdit application itself. Typed content: the three
   *   paragraphs below, with "fixture link" linking to
   *   https://example.com/compendiq-appkit and an `<a name="appkitmark">`
   *   anchor around "ends", which AppKit does not write as a bookmark.
   * - `libreoffice-26.8.rtf` (4479 bytes): LibreOffice 26.8.3.1 (macOS
   *   AArch64), `soffice -env:UserInstallation=file:///tmp/e2029-rtf/lo-profile
   *   --headless --convert-to rtf libreoffice-26.8.source.fodt`. Typed content:
   *   the three paragraphs below, "fixture link" linking to
   *   https://example.com/compendiq-libreoffice, a bookmark `lomark` on "ends",
   *   and a text frame holding "Text box line of the LibreOffice fixture.".
   * - `libreoffice-26.8-from-docx.rtf` (4945 bytes): LibreOffice, from a DOCX
   *   source. LibreOffice 26.8.3.1 (macOS AArch64) wrote the DOCX
   *   (`soffice -env:UserInstallation=file:///tmp/e2029-rtf/lo-profile --headless
   *   --convert-to docx libreoffice-26.8-from-docx.source.fodt`, giving
   *   `libreoffice-26.8-from-docx.source.docx`) and then the RTF from that DOCX
   *   (same profile, `--convert-to rtf libreoffice-26.8-from-docx.source.docx`).
   *   Typed content: the three paragraphs below, "round trip link" linking to
   *   https://example.com/compendiq-libreoffice-docx, a bookmark `docxmark` on
   *   "marks", and a text frame holding "Framed note of the DOCX round trip.".
   *   Through DOCX the frame comes back as a drawing shape inside a field,
   *   `{\field{\*\fldinst SHAPE }{\fldrslt{\shp{\*\shpinst …{\shptxt …}}}}}`.
   */
  describe('application-written fixtures (#1967)', () => {
    const fixture = (name: string): Buffer => readFileSync(new URL(`./__fixtures__/rtf/${name}`, import.meta.url));
    const expectNoMarkup = (text: string, url: string, bookmark?: string): void => {
      expect(text).not.toContain('HYPERLINK');
      expect(text).not.toContain(url);
      expect(text).not.toContain(';;');
      expect(text).not.toMatch(/shapeType|\\|[{}]/);
      if (bookmark !== undefined) expect(text).not.toContain(bookmark);
    };

    const appKitText = [
      'First paragraph of the Compendiq AppKit fixture.',
      'Second paragraph with a fixture link inside.',
      'Third paragraph ends the AppKit fixture.',
    ].join('\n');

    it('extracts the AppKit (textutil) fixture as three paragraphs on three lines', async () => {
      const rtf = fixture('appkit-textutil.rtf');
      const source = rtf.toString('latin1');
      // The writer's own signature and a real hyperlink field.
      expect(source).toMatch(/^\{\\rtf1\\ansi\\ansicpg1252\\cocoartf\d+\n/);
      expect(source).toContain('{\\field{\\*\\fldinst{HYPERLINK "https://example.com/compendiq-appkit"}}{\\fldrslt ');
      expect(source).toContain('{\\*\\expandedcolortbl;;');

      const { text } = await extractDocumentText(rtf, 'appkit-textutil.rtf');
      expect(text).toBe(appKitText);
      expectNoMarkup(text, 'example.com');
    });

    it('extracts the AppKit fixture unchanged when its field header wraps after {', async () => {
      const source = fixture('appkit-textutil.rtf').toString('latin1');
      const wrapped = source.replace('{\\*\\fldinst', '{\r\n\\*\\fldinst');
      expect(wrapped).not.toBe(source);
      const { text } = await extractDocumentText(Buffer.from(wrapped, 'latin1'), 'appkit-textutil.rtf');
      expect(text).toBe(appKitText);
    });

    it('extracts the LibreOffice fixture with its link text and text box and no markup', async () => {
      const rtf = fixture('libreoffice-26.8.rtf');
      const source = rtf.toString('latin1');
      expect(source).toContain('{\\*\\generator LibreOffice/26.8.3.1');
      expect(source).toContain('{\\field{\\*\\fldinst HYPERLINK "https://example.com/compendiq-libreoffice" }{\\fldrslt ');
      expect(source).toContain('{\\*\\bkmkstart lomark}');
      expect(source).toContain('{\\shp{\\*\\shpinst');
      expect(source).toContain('{\\shptxt');

      const { text } = await extractDocumentText(rtf, 'libreoffice-26.8.rtf');
      // LibreOffice wraps source lines inside a paragraph; a raw source line
      // break is not text (#2112), so each paragraph extracts on one line.
      expect(text).toBe([
        'First paragraph of the Compendiq LibreOffice fixture.',
        '',
        'Second paragraph with a fixture link inside.',
        '',
        'Text box line of the LibreOffice fixture.',
        '',
        'Third paragraph ends the LibreOffice fixture.',
      ].join('\n'));
      // The words of each paragraph, in order, and the text box once.
      expect(text.replace(/\s+/g, ' ')).toBe(
        'First paragraph of the Compendiq LibreOffice fixture. ' +
        'Second paragraph with a fixture link inside. ' +
        'Text box line of the LibreOffice fixture. ' +
        'Third paragraph ends the LibreOffice fixture.',
      );
      expectNoMarkup(text, 'example.com', 'lomark');
    });

    it('keeps the LibreOffice text box once when its shape header wraps after \\*', async () => {
      const source = fixture('libreoffice-26.8.rtf').toString('latin1');
      const wrapped = source.replace('{\\shp{\\*\\shpinst', '{\\shp{\\*\r\n\\shpinst');
      expect(wrapped).not.toBe(source);
      const { text } = await extractDocumentText(Buffer.from(wrapped, 'latin1'), 'libreoffice-26.8.rtf');
      expect(text.split('Text box line of the LibreOffice fixture.')).toHaveLength(2);
      expectNoMarkup(text, 'example.com', 'lomark');
    });

    it('extracts the LibreOffice fixture from a DOCX source with its link text and text box and no markup', async () => {
      const rtf = fixture('libreoffice-26.8-from-docx.rtf');
      const source = rtf.toString('latin1');
      expect(source).toContain('{\\*\\generator LibreOffice/26.8.3.1');
      expect(source).toContain(
        '{\\field{\\*\\fldinst HYPERLINK "https://example.com/compendiq-libreoffice-docx" }{\\fldrslt ',
      );
      expect(source).toContain('{\\*\\bkmkstart docxmark}');
      expect(source).toContain('{\\field{\\*\\fldinst SHAPE }{\\fldrslt{\\shp{\\*\\shpinst');
      expect(source).toContain('{\\shptxt');

      const { text } = await extractDocumentText(rtf, 'libreoffice-26.8-from-docx.rtf');
      // Raw source line breaks inside a paragraph are not text (#2112), as in the fixture above.
      expect(text).toBe([
        'Opening paragraph of the Compendiq DOCX round trip.',
        '',
        'Middle paragraph carrying a round trip link for readers.',
        '',
        'Closing paragraph marks the DOCX round trip.',
        'Framed note of the DOCX round trip.',
      ].join('\n'));
      // The words of each paragraph, in order, and the text box once.
      expect(text.replace(/\s+/g, ' ')).toBe(
        'Opening paragraph of the Compendiq DOCX round trip. ' +
        'Middle paragraph carrying a round trip link for readers. ' +
        'Closing paragraph marks the DOCX round trip. ' +
        'Framed note of the DOCX round trip.',
      );
      expectNoMarkup(text, 'example.com', 'docxmark');
      // Neither the SHAPE field instruction nor shape property names or values.
      expect(text).not.toMatch(/SHAPE|RoundTripFrame|pVerticies|16777215/);
    });
  });

  it('extractDocumentText skips raw \\bin bytes exactly and still reads raw UTF-8 text', async () => {
    // A binary payload with braces, a backslash and bytes that are not UTF-8.
    const payload = Buffer.from([0x7b, 0xff, 0x5c, 0x7d, 0xc3, 0x28, 0x7b, 0x80]);
    const rtf = Buffer.concat([
      Buffer.from('{\\rtf1\\ansi Before{\\pict\\pngblip\\bin8 ', 'latin1'),
      payload,
      Buffer.from('}After café 日本}', 'utf8'),
    ]);
    expect(await extractDocumentText(rtf, 'image.rtf')).toEqual({ format: 'rtf', text: 'BeforeAfter café 日本' });
  });
});

// =============================================================================
// Zip-bomb bounds
// =============================================================================

describe('zip decompression bounds', () => {
  it('rejects an archive with too many entries', async () => {
    const padding: Record<string, Uint8Array> = {};
    for (let i = 0; i <= ZIP_LIMITS.maxEntries; i += 1) {
      padding[`extra/${i}.bin`] = new Uint8Array([i % 256]);
    }
    const error = await expectRejection(
      () => extractDocumentText(buildDocx([{ text: 'Body.' }], padding), 'padded.docx'),
      'unprocessable',
    );
    expect(error.message).toContain('too many entries');
  });

  it('rejects an entry that would inflate past the per-entry cap', async () => {
    const bomb = buildDocx([{ text: 'Body.' }], {
      'word/media/bomb.bin': compressibleEntry(ZIP_LIMITS.maxEntryBytes + 1),
    });
    // The archive itself stays tiny — that is exactly the bomb's shape.
    expect(bomb.length).toBeLessThan(1024 * 1024);

    const error = await expectRejection(
      () => extractDocumentText(bomb, 'bomb.docx'),
      'unprocessable',
    );
    expect(error.message).toContain('decompression limit');
  });

  it('rejects an archive whose entries together exceed the total cap', async () => {
    const chunk = Math.floor(ZIP_LIMITS.maxEntryBytes / 2);
    const padding: Record<string, Uint8Array> = {};
    for (let i = 0; i < Math.ceil(ZIP_LIMITS.maxTotalBytes / chunk) + 1; i += 1) {
      padding[`word/media/pad-${i}.bin`] = compressibleEntry(chunk);
    }
    const error = await expectRejection(
      () => extractDocumentText(buildOdt('<text:p>Body.</text:p>', padding), 'bomb.odt'),
      'unprocessable',
    );
    expect(error.message).toContain('total decompression limit');
  });

  it('rejects an archive whose expansion ratio is implausible', async () => {
    // Under every absolute cap, but 15 MB out of a ~15 KB archive.
    const padding: Record<string, Uint8Array> = {};
    for (let i = 0; i < 10; i += 1) {
      padding[`word/media/pad-${i}.bin`] = compressibleEntry(1_500_000);
    }
    const bomb = buildDocx([{ text: 'Body.' }], padding);
    expect(bomb.length * ZIP_LIMITS.maxExpansionRatio).toBeLessThan(15_000_000);

    const error = await expectRejection(
      () => extractDocumentText(bomb, 'ratio.docx'),
      'unprocessable',
    );
    expect(error.message).toContain('compression ratio');
  });

  it('truncates entries that understate their size instead of inflating them', () => {
    // The caps read declared sizes, and this archive lies about every one of
    // them — so the caps pass and the real defence has to hold on its own.
    const forged = forgeUncompressedSizes(
      buildDocx([{ text: 'Body.' }], {
        'word/media/pad.bin': compressibleEntry(30 * 1024 * 1024),
      }),
      1024,
    );

    for (const content of Object.values(unzipWithinLimits(forged))) {
      expect(content.length).toBeLessThanOrEqual(1024);
    }
  });

  it('neutralises a forged-header docx without failing the extraction', async () => {
    const forged = forgeUncompressedSizes(
      buildDocx([{ text: 'Body text survives.' }], {
        'word/media/pad.bin': compressibleEntry(30 * 1024 * 1024),
      }),
      1024,
    );

    // The 30 MB payload is capped at the 1024 bytes it declared, and because
    // mammoth is handed a repack of those already-bounded bytes it never sees
    // the real stream. The parts that were honestly under the declared size are
    // untouched, so the document still extracts.
    const result = await extractDocumentText(forged, 'lying.docx');
    expect(result.text).toContain('Body text survives.');
  });

  it('lets an ordinary document through untouched by the bounds', async () => {
    const docx = buildDocx([{ text: 'Ordinary body text.' }], {
      // A "photo": incompressible, so the ratio stays near 1.
      'word/media/image1.bin': Uint8Array.from(
        { length: 300_000 },
        (_v, i) => (i * 2654435761) % 256,
      ),
    });
    const result = await extractDocumentText(docx, 'ordinary.docx');
    expect(result.text).toContain('Ordinary body text.');
  });
});

// =============================================================================
// buildPreview
// =============================================================================

describe('buildPreview', () => {
  it('returns short text unchanged', () => {
    expect(buildPreview('short')).toBe('short');
  });

  it('truncates long text and marks the cut', () => {
    const preview = buildPreview('A'.repeat(PREVIEW_LENGTH + 100));
    expect(preview).toHaveLength(PREVIEW_LENGTH + 3);
    expect(preview.endsWith('...')).toBe(true);
  });
});

// =============================================================================
// ODT namespace resolution (#2113)
// =============================================================================

describe('odt namespace resolution (#2113)', () => {
  const OFFICE_NS = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
  const TEXT_NS = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
  const OTHER_NS = 'urn:example:other';
  const LIMIT = ZIP_LIMITS.maxEntryBytes;
  const TOO_MANY_SPACES = 'unprocessable: ODT repeated spaces exceed the document limit';
  const TOO_MANY_BINDINGS = 'unprocessable: ODT namespace declarations exceed the document limit';
  const ROOT_NS =
    `xmlns:office="${OFFICE_NS}" xmlns:text="${TEXT_NS}" ` +
    'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:dc="http://purl.org/dc/elements/1.1/"';

  /** An .odt whose `content.xml` is exactly `content`; `big` adds the noise entry that keeps a 20 MB entry under the ratio cap. */
  const odtOf = (content: string, big = false): Buffer =>
    buildZip({
      mimetype: [strToU8('application/vnd.oasis.opendocument.text'), { level: 0 }],
      'content.xml': strToU8(content),
      ...(big ? { 'Pictures/noise.bin': incompressibleEntry(256 * 1024) } : {}),
    });
  /** The extracted text, or `kind: message` of the refusal. */
  const outcome = async (content: string, big = false): Promise<string> => {
    try {
      return (await extractDocumentText(odtOf(content, big), 'test.odt')).text;
    } catch (err) {
      if (err instanceof DocumentExtractionError) return `${err.kind}: ${err.message}`;
      throw err;
    }
  };
  /**
   * Linear time without racing a wall clock: the same shape at `units` and at
   * an eighth of it must give the text `x`, and the full size must take less
   * than 24 times the eighth's time (linear is 8, quadratic 64). A size's time
   * is its fastest run, the one a busy machine raised least. Within a round
   * the two sizes alternate (three small runs, two full-size), so a burst of
   * load falls on both and cannot slow only one of them. Up to
   * `LINEAR_MAX_ROUNDS` rounds are measured and the fastest run of each size
   * over all of them is compared: a further round can only lower either time,
   * toward its undisturbed value. No round starts once half the test's timeout
   * is used, so a walk that is not linear does not run all of them first.
   */
  const LINEAR_TEST_TIMEOUT_MS = 120_000;
  const LINEAR_MAX_ROUNDS = 4;
  const expectLinear = async (build: (units: number) => string, units: number): Promise<void> => {
    const smallArchive = odtOf(build(units / 8), true);
    const largeArchive = odtOf(build(units), true);
    // Floor the small time: below 5 ms a timer tick is a large share of it.
    const bound = (eighth: number): number => 24 * Math.max(eighth, 5);
    let small = Infinity;
    let large = Infinity;
    const begun = performance.now();
    for (
      let round = 0;
      round < LINEAR_MAX_ROUNDS && !(large < bound(small)) && performance.now() - begun < LINEAR_TEST_TIMEOUT_MS / 2;
      round += 1
    ) {
      for (const archive of [smallArchive, largeArchive, smallArchive, largeArchive, smallArchive]) {
        const started = performance.now();
        const { text } = await extractDocumentText(archive, 'test.odt');
        const elapsed = performance.now() - started;
        expect(text).toBe('x');
        if (archive === smallArchive) small = Math.min(small, elapsed);
        else large = Math.min(large, elapsed);
      }
    }
    expect(large).toBeLessThan(bound(small));
  };

  /** A conventionally declared document around `bodyXml`, written as `buildOdt` writes it. */
  const conventional = (bodyXml: string, rootNs = ROOT_NS): string =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<office:document-content ${rootNs} office:version="1.2">\n` +
    `<office:body><office:text>${bodyXml}</office:text></office:body></office:document-content>`;

  const reprefixed = (content: string): string =>
    content
      .replace(/xmlns:text=/g, 'xmlns:t=')
      .replace(/xmlns:office=/g, 'xmlns:o=')
      .replace(/(<\/?|\s)text:/g, '$1t:')
      .replace(/(<\/?|\s)office:/g, '$1o:');
  const textDefault = (content: string): string =>
    content
      .replace(`xmlns:text="${TEXT_NS}"`, `xmlns="${TEXT_NS}" xmlns:t="${TEXT_NS}"`)
      .replace(/(<\/?)text:/g, '$1')
      .replace(/(\s)text:/g, '$1t:');
  const officeDefault = (content: string): string =>
    content
      .replace(`xmlns:office="${OFFICE_NS}"`, `xmlns="${OFFICE_NS}" xmlns:o="${OFFICE_NS}"`)
      .replace(/(<\/?)office:/g, '$1')
      .replace(/(\s)office:/g, '$1o:');
  /** Prefixes holding U+1680 and U+FEFF, which XML allows inside a name and `\s` matches. */
  const nameChars = (content: string): string =>
    content
      .replace(/xmlns:text=/g, 'xmlns:t\u1680x=')
      .replace(/xmlns:office=/g, 'xmlns:o\ufeffx=')
      .replace(/(<\/?|\s)text:/g, '$1t\u1680x:')
      .replace(/(<\/?|\s)office:/g, '$1o\ufeffx:');
  const FORM_REWRITES: Array<[string, (content: string) => string]> = [
    ['re-prefixed', reprefixed],
    ['text namespace as default', textDefault],
    ['office namespace as default', officeDefault],
    ['prefixes holding U+1680 and U+FEFF', nameChars],
  ];

  const footnote = (mark: string, bodyXml: string): string =>
    `<text:note text:id="ftn${mark}" text:note-class="footnote"><text:note-citation>${mark}</text:note-citation>` +
    `<text:note-body><text:p>${bodyXml}</text:p></text:note-body></text:note>`;
  const deleted = (id: string, contentXml: string): string =>
    `<text:changed-region text:id="${id}"><text:deletion>` +
    '<office:change-info><dc:creator>Ann</dc:creator></office:change-info>' +
    `${contentXml}</text:deletion></text:changed-region>`;

  const CORPUS: Array<[string, string, string]> = [
    ['heading, paragraph, list',
      '<text:h text:outline-level="2">Migration Plan</text:h><text:p>Cut over on <text:span>Friday</text:span> &amp; verify.</text:p>' +
      '<text:list><text:list-item><text:p>Back up</text:p></text:list-item><text:list-item><text:p>Drain</text:p></text:list-item></text:list>',
      '## Migration Plan\nCut over on Friday & verify.\n- Back up\n- Drain'],
    ['spaces, tabs, line breaks',
      '<text:p>A<text:s text:c="4"/>B<text:s/>C<text:tab/>D<text:line-break/>E<text:s text:c=\'2\'/>F</text:p>',
      'A    B C\tD\nE  F'],
    ['two footnotes', `<text:p>Alpha${footnote('1', 'One')} Beta${footnote('2', 'Two')} Gamma</text:p>`, 'Alpha\nOne\nBeta\nTwo\nGamma'],
    ['tracked changes',
      `<text:tracked-changes text:track-changes="true">${deleted('ct1', '<text:p>Deleted paragraph SENTINEL.</text:p>')}</text:tracked-changes>` +
      '<text:p>Kept first.</text:p><text:p>Keep <text:change-start text:change-id="ct3"/>added words<text:change-end text:change-id="ct3"/> tail.</text:p>',
      'Kept first.\nKeep added words tail.'],
    ['comments and forms',
      '<office:forms><text:p>FORM</text:p></office:forms><text:p>Deploy <office:annotation office:name="c1"><dc:creator>Ann</dc:creator>' +
      '<text:p>Which agent?</text:p></office:annotation>the agent<office:annotation-end office:name="c1"/> now.</text:p>',
      'Deploy the agent now.'],
    ['frame text box',
      '<text:p>See<draw:frame draw:name="C"><draw:text-box><text:h text:outline-level="2">Checklist</text:h>' +
      '<text:list><text:list-item><text:p>Back up<text:tab/>daily</text:p></text:list-item></text:list></draw:text-box></draw:frame>below.</text:p>',
      'See\n## Checklist\n- Back up\tdaily\nbelow.'],
  ];

  describe('forms of one document (N1, N13)', () => {
    it.each(CORPUS)('conventional form: %s', async (_name, body, expected) => {
      expect(await outcome(conventional(body))).toBe(expected);
    });

    describe.each(FORM_REWRITES)('under %s', (_form, rewrite) => {
      it.each(CORPUS)('%s extracts as the conventional form', async (_name, body, expected) => {
        expect(await outcome(rewrite(conventional(body)))).toBe(expected);
      });
    });
  });

  it('drops tracked deletions written under another prefix, on the element, on the root and as a default namespace (N2)', async () => {
    const region = deleted('ct1', '<text:p>Deleted SENTINEL.</text:p>');
    expect(await outcome(conventional(
      `<x:tracked-changes xmlns:x="${TEXT_NS}">${region}</x:tracked-changes><text:p>Kept.</text:p>`))).toBe('Kept.');
    expect(await outcome(conventional(
      `<x:tracked-changes>${region}</x:tracked-changes><text:p>Kept.</text:p>`, `${ROOT_NS} xmlns:x="${TEXT_NS}"`))).toBe('Kept.');
    expect(await outcome(conventional(
      `<tracked-changes xmlns="${TEXT_NS}"><changed-region><deletion><text:p>Deleted SENTINEL.</text:p></deletion></changed-region></tracked-changes>` +
      '<text:p>Kept.</text:p>'))).toBe('Kept.');
  });

  describe('scope (N3, N4, N5)', () => {
    it('undoes a nested rebinding at its end tag, and shadows and re-shadows', async () => {
      expect(await outcome(conventional(
        `<text:section xmlns:text="${OTHER_NS}"><text:p>not ODF</text:p></text:section><text:p>ODF again</text:p>`))).toBe('ODF again');
      expect(await outcome(conventional(
        `<a xmlns:text="${OTHER_NS}"><b xmlns:text="${TEXT_NS}"><text:p>inner ODF</text:p></b><text:p>not ODF</text:p></a>` +
        '<text:p>outer ODF</text:p>'))).toBe('inner ODF\nouter ODF');
    });

    it('honours an undeclared default namespace and an undeclared prefix', async () => {
      expect(await outcome(conventional(
        '<section xmlns=""><p>no namespace</p></section><p>default</p>',
        `xmlns:office="${OFFICE_NS}" xmlns="${TEXT_NS}"`))).toBe('default');
      expect(await outcome(conventional(
        '<text:section><wrap xmlns:text=""><text:p>undeclared</text:p></wrap></text:section><text:p>bound</text:p>'))).toBe('bound');
    });

    it('ends a declaration on a self-closing element with it, and accepts one after the attribute that uses it', async () => {
      expect(await outcome(conventional(
        `<text:p>A<q:s xmlns:q="${TEXT_NS}" q:c="3"/>B<q:s q:c="3"/>C</text:p>`))).toBe('A   BC');
      expect(await outcome(conventional(`<text:p>A<q:s q:c="3" xmlns:q="${TEXT_NS}"/>B</text:p>`))).toBe('A   B');
    });
  });

  describe('attributes (N6)', () => {
    it('ignores an unprefixed count, with and without a default namespace', async () => {
      expect(await outcome(conventional('<text:p>A<text:s c="4"/>B</text:p>'))).toBe('A B');
      expect(await outcome(conventional(
        '<p>A<s c="4"/>B</p>', `xmlns:office="${OFFICE_NS}" xmlns="${TEXT_NS}"`))).toBe('A B');
    });

    it('honours a count and an outline level under another prefix bound to the text namespace', async () => {
      const rootNs = `${ROOT_NS} xmlns:q="${TEXT_NS}"`;
      expect(await outcome(conventional('<text:p>A<text:s q:c="4"/>B</text:p>', rootNs))).toBe('A    B');
      expect(await outcome(conventional('<text:h q:outline-level="3">Deep</text:h>', rootNs))).toBe('### Deep');
    });

    it('ignores text:c where the text prefix is bound elsewhere, and text:c inside another value', async () => {
      const elsewhere = ROOT_NS.replace(`xmlns:text="${TEXT_NS}"`, `xmlns:text="${OTHER_NS}" xmlns:q="${TEXT_NS}"`);
      expect(await outcome(conventional('<q:p>A<q:s text:c="4"/>B</q:p>', elsewhere))).toBe('A B');
      expect(await outcome(conventional('<text:p>A<text:s text:style-name="x text:c=\'7\'"/>B</text:p>'))).toBe('A B');
    });

    it('takes the first count whose value is all digits', async () => {
      expect(await outcome(conventional('<text:p>A<text:s text:c="x" text:c="3"/>B</text:p>'))).toBe('A   B');
    });
  });

  describe('namespace URI (N7)', () => {
    const withUri = (declaration: string): Promise<string> =>
      outcome(conventional('<q:p>ref</q:p><text:p>base</text:p>', `${ROOT_NS} ${declaration}`));

    it.each([
      ['a decimal character reference', 'xmlns:q="urn:oasis:names:tc:opendocument:xmlns:text:1&#46;0"'],
      ['a hexadecimal character reference', 'xmlns:q="&#x75;rn:oasis:names:tc:opendocument:xmlns:text:1.0"'],
      ['single quotes and spaces around =', `xmlns:q = '${TEXT_NS}'`],
    ])('matches %s', async (_name, declaration) => {
      expect(await withUri(declaration)).toBe('ref\nbase');
    });

    it.each([
      ['an undeclared entity', 'xmlns:q="urn:oasis:names:tc:opendocument:xmlns:text:1&dot;0"'],
      ['another letter case', 'xmlns:q="URN:oasis:names:tc:opendocument:xmlns:text:1.0"'],
      ['a trailing space', `xmlns:q="${TEXT_NS} "`],
      ['the name of an Object member', 'xmlns:q="constructor"'],
    ])('does not match %s', async (_name, declaration) => {
      expect(await withUri(declaration)).toBe('base');
    });

    it('binds a prefix named like an Object member', async () => {
      expect(await outcome(conventional(
        '<__proto__:p>proto</__proto__:p><text:p>base</text:p>', `${ROOT_NS} xmlns:__proto__="${TEXT_NS}"`))).toBe('proto\nbase');
    });
  });

  describe('unbound and unrelated prefixes (N8)', () => {
    it('does not read a prefix that was never declared', async () => {
      expect(await outcome(conventional('<zz:p>unbound</zz:p><text:p>bound</text:p>'))).toBe('bound');
    });

    it('reads the conventional prefixes of a document that declares nothing', async () => {
      expect(await outcome(
        '<office:document-content><office:body><office:text><text:h text:outline-level="2">T</text:h>' +
        '<text:p>A<text:s text:c="2"/>B</text:p></office:text></office:body></office:document-content>')).toBe('## T\nA  B');
    });

    it('lets a conventional prefix mean another namespace and reads t: as ODF', async () => {
      const rootNs = ROOT_NS.replace(`xmlns:text="${TEXT_NS}"`, `xmlns:text="${OTHER_NS}" xmlns:t="${TEXT_NS}"`);
      expect(await outcome(conventional(
        '<text:p>unrelated</text:p><text:tracked-changes><t:p>not a deletion</t:p></text:tracked-changes>' +
        '<t:p>ODF<t:s text:c="5"/>x</t:p>', rootNs))).toBe('not a deletion\nODF x');
    });

    it('cannot bind xml: or xmlns:', async () => {
      expect(await outcome(conventional(
        '<xml:p>a</xml:p><xmlns:p>b</xmlns:p><text:p>c</text:p>', `${ROOT_NS} xmlns:xml="${TEXT_NS}" xmlns:xmlns="${TEXT_NS}"`))).toBe('c');
    });

    it('matches nothing for names with stray colons', async () => {
      expect(await outcome(conventional(
        '<:p>a</:p><text::p>b</text::p><text:p:x>c</text:p:x><text:>d</text:><text:p>e</text:p>'))).toBe('e');
    });
  });

  describe('declarations (N9)', () => {
    const decl = async (doctype: string, bodyXml = '<text:p>Visible.</text:p>', closed = true): Promise<string> =>
      (await extractDocumentText(buildOdt(bodyXml, {}, { doctype, closed }), 'test.odt')).text;

    it.each([
      ['the review case: an unused entity holding a balanced, locally bound o:body',
        `<!DOCTYPE office:document-content [<!ENTITY unused "<o:body xmlns:o='${OFFICE_NS}'><text:p>Unused declaration.</text:p></o:body>">]>`],
      ['a literal that rebinds text: and office:',
        `<!DOCTYPE x [<!ENTITY e "<a xmlns:text='urn:x' xmlns:office='urn:y'>">]>`],
      ['a literal that opens text:tracked-changes', '<!DOCTYPE x [<!ENTITY e "<text:tracked-changes>">]>'],
      ['a literal holding an over-budget text:s', `<!DOCTYPE x [<!ENTITY e "<text:p>A<text:s text:c='99999999999'/></text:p>">]>`],
      ['an ATTLIST default', '<!DOCTYPE x [<!ATTLIST text:p x CDATA "<text:p>no</text:p>">]>'],
      ['a single-quoted literal holding a double quote, > and ]>', `<!DOCTYPE x [<!ENTITY e '"> ]> <text:p>no</text:p>'>]>`],
      ['a comment and a processing instruction inside the subset', '<!DOCTYPE x [<!-- <text:p>no</text:p> --><?pi <text:p>no</text:p> ?>]>'],
      ['a lowercase doctype', '<!doctype x [<!ENTITY e "<text:p>no</text:p>">]>'],
      ['a literal with no whitespace before it', '<!DOCTYPE x [<!ENTITY e"<text:p>no</text:p>">]>'],
      ['markup written unquoted inside the subset', '<!DOCTYPE x [<text:p>no</text:p>]>'],
      ['a DOCTYPE with only an external identifier', '<!DOCTYPE office:document-content SYSTEM "x.dtd">'],
    ])('reads only the visible paragraph with %s, closed and cut', async (_name, doctype) => {
      expect(await decl(doctype)).toBe('Visible.');
      expect(await decl(doctype, '<text:p>Visible.</text:p>', false)).toBe('Visible.');
    });

    it('reads nothing from an entity declaration inside the body', async () => {
      expect(await decl('', '<!ENTITY e "<text:p>no</text:p>"><text:p>Visible.</text:p>')).toBe('Visible.');
    });

    it('does not honour a namespace declared only by a DTD attribute default', async () => {
      expect(await outcome(
        `<?xml version="1.0"?><!DOCTYPE o:document-content [<!ATTLIST o:document-content xmlns:t CDATA #FIXED "${TEXT_NS}">]>` +
        `<o:document-content xmlns:o="${OFFICE_NS}"><o:body><o:text><t:p>dtd default</t:p></o:text></o:body></o:document-content>`)).toBe('');
    });
  });

  // The same document in the spellings the extraction must not depend on.
  interface Form {
    label: string;
    root: string;
    o: (local: string) => string;
    t: (local: string) => string;
    /** The text-namespace attribute `local`. */
    ta: (local: string) => string;
  }
  const FORMS: Form[] = [
    { label: 'office:/text:', root: `xmlns:office="${OFFICE_NS}" xmlns:text="${TEXT_NS}"`, o: (l) => `office:${l}`, t: (l) => `text:${l}`, ta: (l) => `text:${l}` },
    { label: 'o:/t:', root: `xmlns:o="${OFFICE_NS}" xmlns:t="${TEXT_NS}"`, o: (l) => `o:${l}`, t: (l) => `t:${l}`, ta: (l) => `t:${l}` },
    { label: 'default office namespace', root: `xmlns="${OFFICE_NS}" xmlns:t="${TEXT_NS}"`, o: (l) => l, t: (l) => `t:${l}`, ta: (l) => `t:${l}` },
  ];
  const doc = (f: Form, inner: string, trailer = '', bodyEnd = `</${f.o('body')}>`, header = '', bodyStartExtra = ''): string =>
    `<?xml version="1.0" encoding="UTF-8"?><${f.o('document-content')} ${f.root}>${header}<${f.o('body')}${bodyStartExtra}>` +
    `<${f.o('text')}>${inner}</${f.o('text')}>${bodyEnd}</${f.o('document-content')}>${trailer}`;
  const p = (f: Form, text: string): string => `<${f.t('p')}>${text}</${f.t('p')}>`;
  const spaces = (f: Form, count: number): string => `<${f.t('p')}>A<${f.t('s')} ${f.ta('c')}="${count}"/>B</${f.t('p')}>`;
  const scripts = (f: Form): string => `<${f.o('scripts')}>${p(f, 'BEFORE')}</${f.o('scripts')}>`;
  /** `doc` with the input cut right after the paragraphs of the body. */
  const cut = (f: Form, inner: string, header = ''): string =>
    doc(f, inner, '', '', header).replace(`</${f.o('text')}></${f.o('document-content')}>`, '');

  describe.each(FORMS)('body bounds, $label (N10)', (f) => {
    const own = f.o('body');

    it('ends the body at the end tag that pairs with it, whatever a CDATA section, comment or instruction says', async () => {
      // The review case: a body end tag written with whitespace, and `</office:body>` in CDATA.
      expect(await outcome(doc(f, `${p(f, '<![CDATA[Example </office:body>]]>')}${p(f, 'After')}`, '', `</${own} >`)))
        .toBe('Example </office:body>\nAfter');
      expect(await outcome(doc(f, `${p(f, `<![CDATA[Example </${own}>]]>`)}${p(f, 'After')}`, '', `</${own} >`)))
        .toBe(`Example </${own}>\nAfter`);
      expect(await outcome(doc(f, `${p(f, `<![CDATA[Example </${own}>]]>`)}${p(f, 'After')}`)))
        .toBe(`Example </${own}>\nAfter`);
      expect(await outcome(doc(f, `${p(f, 'Before')}<!-- </${own}> -->${p(f, 'After')}`, '', `</${own} >`))).toBe('Before\nAfter');
      expect(await outcome(doc(f, `${p(f, 'Before')}<?note </${own}> ?>${p(f, 'After')}`, '', `</${own} >`))).toBe('Before\nAfter');
    });

    it('closes at an end tag with whitespace or a line break before >, and reads nothing outside the body', async () => {
      expect(await outcome(doc(f, p(f, 'In body'), '', `</${own} >`, scripts(f)))).toBe('In body');
      expect(await outcome(doc(f, p(f, 'In body'), '', `</${own}\n>`, scripts(f)))).toBe('In body');
      expect(await outcome(doc(f, p(f, 'In body'), p(f, 'AFTER'), undefined, scripts(f)))).toBe('In body');
      expect(await outcome(doc(f, p(f, 'In body'), '', undefined, scripts(f))
        .replace(`</${f.o('document-content')}>`, `${p(f, 'AFTER')}</${f.o('document-content')}>`))).toBe('In body');
    });

    it('reads a document whose body never ends, or that has none, whole', async () => {
      expect(await outcome(cut(f, p(f, 'In body'), scripts(f)))).toBe('BEFORE\nIn body');
      expect(await outcome(`<${f.o('document-content')} ${f.root}>${p(f, 'Whole document')}</${f.o('document-content')}>`))
        .toBe('Whole document');
      expect(await outcome(`<${f.o('document-content')} ${f.root}>${scripts(f)}<${own}>${p(f, 'One')}<!-- </${own}> -->${p(f, 'Two')}`))
        .toBe('BEFORE\nOne\nTwo');
    });

    it('starts at the first body start tag that is not self-closing and not inside a skipped subtree', async () => {
      const root = f.o('document-content');
      const body = (inner: string): string => `<${own}>${inner}</${own}>`;
      expect(await outcome(`<${root} ${f.root}><${own}/>${p(f, 'After empty body')}</${root}>`)).toBe('After empty body');
      expect(await outcome(`<${root} ${f.root}><${own}/>${p(f, 'Between')}${body(p(f, 'Two'))}${p(f, 'AFTER')}</${root}>`)).toBe('Two');
      expect(await outcome(`<${root} ${f.root}>${body(p(f, 'One'))}${p(f, 'Between')}${body(p(f, 'Two'))}</${root}>`)).toBe('One');
      expect(await outcome(`<${root} ${f.root}><${f.o('annotation')}>${body(p(f, 'In skipped body'))}</${f.o('annotation')}></${root}>`)).toBe('');
      expect(await outcome(`<${root} ${f.root}><${f.o('forms')}>${body(p(f, 'Form body'))}</${f.o('forms')}>${body(p(f, 'Real'))}</${root}>`)).toBe('Real');
    });

    it('pairs the body end tag by name: nested, unpaired and look-alike bodies', async () => {
      const root = f.o('document-content');
      const body = (inner: string): string => `<${own}>${inner}</${own}>`;
      expect(await outcome(`<${root} ${f.root}>${body(`${p(f, 'Outer')}${body(p(f, 'Inner'))}${p(f, 'Outer again')}`)}${p(f, 'AFTER')}</${root}>`))
        .toBe('Outer\nInner\nOuter again');
      // A second start tag that is never closed leaves the body unclosed: the document is read whole.
      expect(await outcome(`<${root} ${f.root}>${p(f, 'BEFORE')}<${own}>${p(f, 'One')}<${own}>${p(f, 'Two')}</${own}>${p(f, 'AFTER')}</${root}>`))
        .toBe('BEFORE\nOne\nTwo\nAFTER');
      expect(await outcome(`<${root} ${f.root}>${p(f, 'BEFORE')}<${own}>${p(f, 'One')}</${own} x="1">${p(f, 'AFTER')}</${root}>`)).toBe('One');
      expect(await outcome(`<${root} ${f.root}>${p(f, 'BEFORE')}<${own}>${p(f, 'One')}</${own}x>${p(f, 'Two')}</${own}>${p(f, 'AFTER')}</${root}>`))
        .toBe('One\nTwo');
      expect(await outcome(`<${root} ${f.root}><${own}><${f.t('p')}>open paragraph</${own}>${p(f, 'AFTER')}</${root}>`)).toBe('open paragraph');
      expect(await outcome(doc(f, `</x></y></z>${p(f, 'a')}`))).toBe('a');
    });

    it('leaves no block or list item open across the body start tag', async () => {
      const root = f.o('document-content');
      expect(await outcome(`<${root} ${f.root}><${f.t('p')}>dangling<${own}>${p(f, 'In body')}</${own}></${root}>`)).toBe('In body');
      expect(await outcome(`<${root} ${f.root}><${f.t('p')}>dangling<${own}>${p(f, 'In body')}tail`)).toBe('dangling\nIn body');
      expect(await outcome(`<${root} ${f.root}><${f.t('list-item')}><${own}>${p(f, 'x')}`)).toBe('x');
      expect(await outcome(`<${root} ${f.root}><${f.t('p')}>outer<${own}>${p(f, 'In body')}direct</${own}>after</${f.t('p')}></${root}>`)).toBe('In body');
    });
  });

  describe('bounds on namespace changes (N11)', () => {
    const aliases = (from: number, count: number): string =>
      Array.from({ length: count }, (_, k) => `xmlns:a${from + k}="${TEXT_NS}"`).join(' ');
    const withAliases = (onRoot: number, inBody: number): string =>
      `<office:document-content xmlns:office="${OFFICE_NS}" xmlns:text="${TEXT_NS}" ${aliases(0, onRoot)}>` +
      `<office:body><office:text><x ${aliases(onRoot, inBody)}><text:p>x</text:p></x></office:text></office:body></office:document-content>`;

    it('accepts 1,024 changes on one tag and on open elements, and refuses 1,025', async () => {
      expect(await outcome(conventional(`<x ${aliases(0, 1024)}><text:p>x</text:p></x>`))).toBe('x');
      expect(await outcome(conventional(`<x ${aliases(0, 1025)}><text:p>x</text:p></x>`))).toBe(TOO_MANY_BINDINGS);
      const nested = (count: number): string =>
        `${Array.from({ length: count }, (_, k) => `<x xmlns:a${k}="${TEXT_NS}">`).join('')}<text:p>x</text:p>`;
      expect(await outcome(conventional(nested(1024)))).toBe('x');
      expect(await outcome(conventional(nested(1025)))).toBe(TOO_MANY_BINDINGS);
    });

    it.each([
      [1024, 0, 'x'],
      [1024, 1, TOO_MANY_BINDINGS],
      [1024, 1024, TOO_MANY_BINDINGS],
      [600, 424, 'x'],
      [600, 425, TOO_MANY_BINDINGS],
      [0, 1024, 'x'],
      [0, 1025, TOO_MANY_BINDINGS],
    ])('counts the changes in force at the body start tag: %i on the root, %i in the body', async (onRoot, inBody, expected) => {
      expect(await outcome(withAliases(onRoot, inBody))).toBe(expected);
    });

    it('counts only the changes in force at once', async () => {
      const sibling = `<a xmlns:text="${OTHER_NS}"><b xmlns:text="${TEXT_NS}"></b></a>`;
      expect(await outcome(conventional(`${sibling.repeat(5_000)}<text:p>x</text:p>`))).toBe('x');
    });

    // Each shape is one 15–19 MB content.xml at full size; the noise entry keeps the archive under the ratio cap.
    const wrap = (inner: string): string => `<office:document-content ${ROOT_NS}><office:body><office:text>${inner}`;
    it.each([
      ['1,000,000 unrelated declarations in one tag', 1_000_000,
        (n: number): string => `<text:p ${Array.from({ length: n }, (_, k) => `xmlns:p${k}="u"`).join(' ')}>x</text:p>`],
      ['1,000,000 nested elements each declaring an unrelated prefix', 1_000_000,
        (n: number): string => `${'<a xmlns:b="c">'.repeat(n)}<text:p>x</text:p>`],
      ['18 MB of whitespace before = in one tag', 18_000_000,
        (n: number): string => `<text:p a${' '.repeat(n)}= xmlns>x</text:p>`],
      ['1,000,000 declarations <!x "a">', 1_000_000, (n: number): string => `${'<!x "a">'.repeat(n)}<text:p>x</text:p>`],
      ['18 MB of < inside a DOCTYPE subset', 18_000_000,
        (n: number): string => `<!DOCTYPE x [${'<'.repeat(n)}]><text:p>x</text:p>`],
    ])('reads %s in linear time', async (_name, units, build) => {
      await expectLinear((n) => wrap(build(n)), units);
    }, LINEAR_TEST_TIMEOUT_MS);
  });

  describe('expansion budget (N12)', () => {
    /** The largest `count` for which `bytes(count)`, plus the `count` spaces expanded, still fits the limit. */
    const largestFit = (bytes: (count: number) => number): number => {
      let count = LIMIT - bytes(0);
      while (bytes(count) + count > LIMIT) count -= 1;
      while (bytes(count + 1) + count + 1 <= LIMIT) count += 1;
      return count;
    };
    /** The largest run `f`'s own body slice (and its expansion) still fits into the limit. */
    const fit = (f: Form): number =>
      largestFit((count) => Buffer.byteLength(`<${f.o('text')}>${spaces(f, count)}</${f.o('text')}>`));
    const run = (count: number): string => `A${' '.repeat(count)}B`;
    const brief = (text: string): string => (text.length > 200 ? `${text.length} characters, ${JSON.stringify(text.slice(0, 5))}…${JSON.stringify(text.slice(-5))}` : JSON.stringify(text));
    /** Whole-string equality without handing 20 MB strings to the failure diff. */
    const expectOutcome = async (content: string, expected: string): Promise<void> => {
      const got = await outcome(content, true);
      expect(got === expected ? 'identical' : `${brief(got)}, expected ${brief(expected)}`).toBe('identical');
    };

    describe.each(FORMS)('$label', (f) => {
      const own = f.o('body');
      const comment = (literal: string): string => `<!--${'x'.repeat(500_000)}${literal}-->`;
      const fillers: Array<[string, string]> = [
        ['a 500,000-byte comment before the body', `<!--${'x'.repeat(500_000)}-->`],
        ['500,000 bytes of automatic styles', `<${f.o('automatic-styles')}>${'x'.repeat(500_000)}</${f.o('automatic-styles')}>`],
      ];

      it.each(fillers)('charges the body alone: %s', async (_name, header) => {
        await expectOutcome(doc(f, spaces(f, 20_500_000), '', undefined, header), run(20_500_000));
      });

      it.each([
        ['after the root, ending in its own end tag', (): string => doc(f, spaces(f, 20_500_000), comment(`</${own}>`))],
        ['after the root, ending in </o:body>', (): string => doc(f, spaces(f, 20_500_000), comment('</o:body>'))],
        ['after the root, with no literal', (): string => doc(f, spaces(f, 20_500_000), comment(''))],
        ['between the body end tag and the root end tag',
          (): string => doc(f, spaces(f, 20_500_000)).replace(`</${f.o('document-content')}>`, `${comment(`</${own}>`)}</${f.o('document-content')}>`)],
      ])('charges nothing that follows the body: a comment %s', async (_name, build) => {
        await expectOutcome(build(), run(20_500_000));
      });

      it('accepts the largest run that fits the body and refuses one more space, with and without a header', async () => {
        const count = fit(f);
        for (const header of ['', `<!--${'x'.repeat(500_000)}-->`]) {
          await expectOutcome(doc(f, spaces(f, count), comment(`</${own}>`), undefined, header), run(count));
          await expectOutcome(doc(f, spaces(f, count + 1), comment(`</${own}>`), undefined, header), TOO_MANY_SPACES);
        }
      });

      it('ends the body at the token\'s own > when an attribute value holds one (R3-9)', async () => {
        // `e:a=">"` is well-formed; the slice starts after the tag's real `>`, two bytes later than dev's first `>`.
        const extra = ' e:a=">"';
        const root = f.root.replace(/^/, 'xmlns:e="urn:example:e" ');
        const fitted = (count: number): string => doc({ ...f, root }, spaces(f, count), '', undefined, '', extra);
        const count = fit(f);
        await expectOutcome(fitted(count), run(count));
        await expectOutcome(fitted(count + 1), TOO_MANY_SPACES);
      });

      it('refuses a pre-body run that fits no charge only when the body never ends', async () => {
        const huge = `<${f.o('scripts')}><${f.o('script')}><${f.t('p')}><${f.t('s')} ${f.ta('c')}="${LIMIT}"/>s</${f.t('p')}></${f.o('script')}></${f.o('scripts')}>`;
        await expectOutcome(doc(f, p(f, 'Body'), '', undefined, huge), 'Body');
        await expectOutcome(cut(f, p(f, 'Body'), huge), TOO_MANY_SPACES);
      });

      it('charges the whole document when the body never ends, at its boundary', async () => {
        const prefix = cut(f, '', scripts(f));
        const count = largestFit((n) => Buffer.byteLength(`${prefix}${spaces(f, n)}`));
        await expectOutcome(`${prefix}${spaces(f, count)}`, `BEFORE\n${run(count)}`);
        await expectOutcome(`${prefix}${spaces(f, count + 1)}`, TOO_MANY_SPACES);
      });

      it('refuses a run that fits the characters read so far but not the body slice', async () => {
        await expectOutcome(doc(f, `${spaces(f, LIMIT - 400_000)}<!--${'x'.repeat(500_000)}-->`), TOO_MANY_SPACES);
      });
    });

    it('refuses a single run above the limit and a sum above it', async () => {
      const [f] = FORMS as [Form];
      await expectOutcome(doc(f, spaces(f, 999_999_999_999_999), '', undefined, ''), TOO_MANY_SPACES);
      await expectOutcome(doc(f, spaces(f, LIMIT - 1000) + spaces(f, LIMIT - 1000)), TOO_MANY_SPACES);
    });
  });

  describe('name characters (N13)', () => {
    const ch1680 = '\u1680';
    const feff = '\ufeff';
    const trackedUnder = (ch: string): string => {
      const t = `t${ch}x`;
      return conventional(
        `<${t}:tracked-changes xmlns:${t}="${TEXT_NS}"><${t}:changed-region><${t}:deletion><text:p>Deleted SENTINEL.</text:p></${t}:deletion>` +
        `</${t}:changed-region></${t}:tracked-changes><text:p>Kept.</text:p>`);
    };

    it('drops a tracked deletion under a prefix holding U+FEFF or U+1680', async () => {
      expect(await outcome(trackedUnder(feff))).toBe('Kept.');
      expect(await outcome(trackedUnder(ch1680))).toBe('Kept.');
    });

    it('counts a text:c under a prefix holding such a character', async () => {
      expect(await outcome(conventional(`<text:p>A<text:s t${feff}x:c="3"/>B</text:p>`, `${ROOT_NS} xmlns:t${feff}x="${TEXT_NS}"`))).toBe('A   B');
    });

    it('reads a local name that goes on after such a character as another element', async () => {
      expect(await outcome(conventional(`<text:p>Real.</text:p><text:p${ch1680}x>Other element.</text:p${ch1680}x>`))).toBe('Real.');
      expect(await outcome(conventional(`<text:p>A<office:annotation${ch1680}x>not a comment</office:annotation${ch1680}x>B</text:p>`)))
        .toBe('Anot a commentB');
    });

    it('does not bind t for xmlns:t followed by such a character', async () => {
      expect(await outcome(conventional(`<x xmlns:t${feff}="${TEXT_NS}"><t:p>unbound prefix t</t:p></x><text:p>Kept.</text:p>`))).toBe('Kept.');
    });

    it('still ends a name at a no-break space, a form feed and U+2003, as before', async () => {
      expect(await outcome(conventional('<text:p>A<office:annotation\u00a0>comment</office:annotation>B</text:p>'))).toBe('AB');
      expect(await outcome(conventional('<text:p>A<text:s\u000ctext:c="3"/>B</text:p>'))).toBe('A   B');
      expect(await outcome(conventional('<text:p>A<text:s\u2003text:c="3"/>B</text:p>'))).toBe('A   B');
    });

    it('reads two 9 MB tag names in linear time', async () => {
      await expectLinear((n) => {
        const long = 'a'.repeat(n);
        return `<office:document-content ${ROOT_NS}><office:body><office:text><${long}/><${long}\u1680${long.slice(0, 1000)} x="1">t</x>` +
          '<text:p>x</text:p></office:text></office:body></office:document-content>';
      }, 9_000_000);
    }, LINEAR_TEST_TIMEOUT_MS);
  });

  // ---------------------------------------------------------------------------
  // N14: one abstract document (elements carry namespaces, not prefixes), written in six spellings.
  // ---------------------------------------------------------------------------
  function createDifferential(seed: number) {
  const TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';
  const OFFICE = 'urn:oasis:names:tc:opendocument:xmlns:office:1.0';
  const OTHER = 'urn:example:other';
  type Ns = typeof TEXT | typeof OFFICE | typeof OTHER | '';

  interface El { kind: 'el'; ns: Ns; local: string; attrs: Array<{ ns: Ns; local: string; value: string }>; children: Node[]; spaceInEndTag: boolean }
  type Node = El | { kind: 'text'; value: string } | { kind: 'raw'; xml: string };

  // xorshift32, seeded: every run is reproducible.
  let state = seed;
  const rnd = (): number => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)] as T;
  const chance = (p: number): boolean => rnd() < p;

  const el = (ns: Ns, local: string, children: Node[] = [], attrs: El['attrs'] = []): El =>
    ({ kind: 'el', ns, local, attrs, children, spaceInEndTag: false });
  const text = (value: string): Node => ({ kind: 'text', value });
  const raw = (xml: string): Node => ({ kind: 'raw', xml });

  /** Text that looks like markup the walk acts on. Never contains `--`, `]]>` or `?>`. */
  const TRAPS = [
    '</office:body>', '</o:body>', '</body>', '<office:body>', '<o:body>', '<body>', '<text:p>trap</text:p>', '<p>trap</p>',
    '<text:tracked-changes>', '</text:p>', 'xmlns:text="urn:x"', 'xmlns="urn:x"', " text:c='7'", '<text:s text:c="9"/>', '<!DOCTYPE x [', '<![CDATA[',
  ];
  const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
  const words = (): string => Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => pick(WORDS)).join(' ');
  const escapeText = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  interface Profile { traps: boolean; otherNs: boolean; endTagSpace: boolean; doctype: boolean; trailer: boolean; header: boolean }

  const noise = (profile: Profile): Node[] => {
    if (!profile.traps || !chance(0.35)) return [];
    const trap = pick(TRAPS);
    return [pick([
      (): Node => raw(`<!-- ${trap} -->`),
      (): Node => raw(`<![CDATA[${trap}]]>`),
      (): Node => raw(`<?note ${trap} ?>`),
      (): Node => text(trap),
    ])()];
  };
  const inline = (profile: Profile, depth: number): Node[] => {
    const out: Node[] = [];
    const count = 1 + Math.floor(rnd() * 4);
    for (let k = 0; k < count; k += 1) {
      const roll = rnd();
      if (roll < 0.4) out.push(text(words()));
      else if (roll < 0.5) out.push(el(TEXT, 's', [], chance(0.7) ? [{ ns: TEXT, local: 'c', value: String(Math.floor(rnd() * 5)) }] : []));
      else if (roll < 0.55) out.push(el(TEXT, 'tab'));
      else if (roll < 0.6) out.push(el(TEXT, 'line-break'));
      else if (roll < 0.7) out.push(el(TEXT, 'span', [text(words())], profile.traps && chance(0.3) ? [{ ns: TEXT, local: 'style-name', value: `x${pick(TRAPS)}` }] : []));
      else if (roll < 0.76 && depth < 3) {
        out.push(el(TEXT, 'note', [el(TEXT, 'note-citation', [text('1')]), el(TEXT, 'note-body', [paragraph(profile, depth + 1)])]));
      } else if (roll < 0.82) out.push(el(OFFICE, 'annotation', [el(TEXT, 'p', [text(`hidden ${words()}`)])]));
      else if (roll < 0.86 && profile.otherNs) out.push(el(OTHER, pick(['p', 's', 'body', 'tracked-changes', 'annotation']), [text(` other ${words()} `)], [{ ns: OTHER, local: 'c', value: '9' }]));
      else if (roll < 0.9 && profile.otherNs) out.push(el('', pick(['p', 'body', 's']), [text(` none ${words()} `)], [{ ns: '', local: 'c', value: '9' }]));
      else out.push(...noise(profile));
    }
    return out;
  };
  function paragraph(profile: Profile, depth: number): El {
    return chance(0.15)
      ? el(TEXT, 'h', inline(profile, depth), [{ ns: TEXT, local: 'outline-level', value: String(1 + Math.floor(rnd() * 4)) }])
      : el(TEXT, 'p', inline(profile, depth));
  }
  const block = (profile: Profile, depth: number): Node[] => {
    const roll = rnd();
    if (roll < 0.55 || depth > 2) return [paragraph(profile, depth), ...noise(profile)];
    if (roll < 0.7) {
      return [el(TEXT, 'list', Array.from({ length: 1 + Math.floor(rnd() * 3) }, () =>
        el(TEXT, 'list-item', [paragraph(profile, depth + 1), ...(chance(0.3) ? block(profile, depth + 1) : [])])))];
    }
    if (roll < 0.78) return [el(TEXT, 'tracked-changes', [el(TEXT, 'changed-region', [el(TEXT, 'deletion', [el(TEXT, 'p', [text(`deleted ${words()}`)])])])])];
    if (roll < 0.86) return [el(TEXT, 'section', [...block(profile, depth + 1), ...block(profile, depth + 1)])];
    if (roll < 0.93 && profile.otherNs) return [el(OTHER, 'table', [el(OTHER, 'cell', block(profile, depth + 1))])];
    return [el(OFFICE, 'forms', [el(TEXT, 'p', [text('form text')])]), paragraph(profile, depth)];
  };

  interface Doc { header: Node[]; body: El; trailer: string; doctype: string }
  const makeDoc = (profile: Profile): Doc => {
    const header: Node[] = [];
    if (profile.header && chance(0.5)) {
      header.push(el(OFFICE, 'scripts', [el(OFFICE, 'script', [el(TEXT, 'p', [text(`script ${words()}`)])])]));
    }
    if (profile.header) header.push(...noise(profile));
    const body = el(OFFICE, 'body', [el(OFFICE, 'text', Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => block(profile, 0)).flat())]);
    const mark = (node: Node): void => {
      if (node.kind !== 'el') return;
      node.spaceInEndTag = profile.endTagSpace && chance(0.25);
      node.children.forEach(mark);
    };
    mark(body);
    header.forEach(mark);
    const trailer = profile.trailer && chance(0.5) ? pick([`<!-- ${pick(TRAPS)} -->`, `<?note ${pick(TRAPS)} ?>`, '\n']) : '';
    const doctype = profile.doctype && chance(0.3)
      ? `<!DOCTYPE x [<!ENTITY unused "${pick(TRAPS).replace(/"/g, "'")}"><!-- ${pick(TRAPS)} -->]>`
      : '';
    return { header, body, trailer, doctype };
  };

  /** How one spelling names the namespaces: a fixed prefix (or '' for the default namespace) per namespace. */
  interface Spelling { label: string; prefixes: Map<Ns, string>; attrPrefixes: Map<Ns, string>; local: boolean }
  const fixed = (label: string, office: string, textPrefix: string, textAttr: string, officeAttr: string): Spelling => ({
    label,
    prefixes: new Map<Ns, string>([[OFFICE, office], [TEXT, textPrefix], [OTHER, 'x']]),
    attrPrefixes: new Map<Ns, string>([[OFFICE, officeAttr], [TEXT, textAttr], [OTHER, 'x']]),
    local: false,
  });
  const SPELLINGS: Spelling[] = [
    fixed('office:/text:', 'office', 'text', 'text', 'office'),
    fixed('o:/t:', 'o', 't', 't', 'o'),
    fixed('default text', 'office', '', 't', 'office'),
    fixed('default office', '', 'text', 'text', 'o'),
    // Prefixes holding the two characters `\\s` matches and XML allows in a name.
    fixed('o<U+FEFF>x:/t<U+1680>x:', 'o\ufeffx', 't\u1680x', 't\u1680x', 'o\ufeffx'),
    // Every element declares what it uses on itself, with prefixes chosen at random, the conventional
    // prefixes included for the wrong namespace.
    { label: 'local, random prefixes', prefixes: new Map(), attrPrefixes: new Map(), local: true },
  ];

  const serialize = (doc: Doc, spelling: Spelling, cut: boolean): string => {
    // In scope: prefix ('' = default) -> namespace.
    const write = (node: Node, scope: Map<string, Ns>): string => {
      if (node.kind === 'text') return escapeText(node.value);
      if (node.kind === 'raw') return node.xml;
      const declared = new Map<string, Ns>();
      const inScope = (prefix: string): Ns | undefined => declared.get(prefix) ?? scope.get(prefix);
      const bind = (prefix: string, ns: Ns): void => { if (inScope(prefix) !== ns) declared.set(prefix, ns); };
      let elementPrefix: string;
      const attrPrefix = new Map<Ns, string>();
      if (spelling.local) {
        const pool = ['text', 'office', 'o', 't', 'q', 'zz', 'xml2'];
        elementPrefix = node.ns === '' ? '' : chance(0.3) ? '' : pick(pool);
        bind(elementPrefix, node.ns);
        for (const attr of node.attrs) {
          if (attr.ns === '' || attrPrefix.has(attr.ns)) continue;
          let prefix = pick(pool);
          // A prefix this element already uses for another namespace cannot be reused on it.
          while (declared.has(prefix) && declared.get(prefix) !== attr.ns) prefix = `${prefix}x`;
          if (prefix === elementPrefix && node.ns !== attr.ns) prefix = `${prefix}y`;
          bind(prefix, attr.ns);
          attrPrefix.set(attr.ns, prefix);
        }
      } else {
        elementPrefix = node.ns === '' ? '' : spelling.prefixes.get(node.ns) ?? '';
        bind(elementPrefix, node.ns);
        for (const attr of node.attrs) {
          if (attr.ns === '') continue;
          const prefix = spelling.attrPrefixes.get(attr.ns) ?? 'x';
          bind(prefix, attr.ns);
          attrPrefix.set(attr.ns, prefix);
        }
      }
      const name = elementPrefix === '' ? node.local : `${elementPrefix}:${node.local}`;
      const decls = [...declared].map(([prefix, ns]) => ` ${prefix === '' ? 'xmlns' : `xmlns:${prefix}`}="${ns}"`);
      const attrs = node.attrs.map((attr) => {
        const prefix = attr.ns === '' ? '' : `${attrPrefix.get(attr.ns)}:`;
        const equals = pick(['=', '=', ' = ', '\n=']);
        const lead = pick([' ', ' ', '\n', '\t']);
        // Single-quoted values keep their double quotes raw: a quoted `xmlns="…"` must stay a value.
        if (!attr.value.includes("'") && chance(0.4)) return `${lead}${prefix}${attr.local}${equals}'${attr.value.replace(/&/g, '&amp;').replace(/</g, '&lt;')}'`;
        return `${lead}${prefix}${attr.local}${equals}"${escapeText(attr.value).replace(/"/g, '&quot;')}"`;
      });
      // Declarations before or after the attributes that use them: both are legal.
      const all = chance(0.5) ? [...decls, ...attrs] : [...attrs, ...decls];
      const childScope = new Map(scope);
      for (const [prefix, ns] of declared) childScope.set(prefix, ns);
      const open = `<${name}${all.join('')}`;
      if (node.children.length === 0 && chance(0.7)) return `${open}/>`;
      const inner = node.children.map((child) => write(child, childScope)).join('');
      if (cut && node === doc.body) return `${open}>${inner}\u0000CUT`;
      return `${open}>${inner}</${name}${node.spaceInEndTag ? pick([' ', '\n', '\t ']) : ''}>`;
    };
    const root = el(OFFICE, 'document-content', [...doc.header, doc.body]);
    const scope = new Map<string, Ns>([['', '']]);
    const xml = `<?xml version="1.0" encoding="UTF-8"?>${doc.doctype}${write(root, scope)}${doc.trailer}`;
    const at = xml.indexOf('\u0000CUT');
    return at === -1 ? xml : xml.slice(0, at);
  };
    return {
      SPELLINGS,
      makeDoc,
      serialize,
      /** The generator state, and the state to continue from after `serialize` consumed random choices. */
      snapshot: (): number => state,
      resume: (saved: number): void => {
        state = saved ^ 0x9e3779b9;
        rnd();
      },
    };
  }

  describe('spelling independence (N14)', () => {
    const hostile = { traps: true, otherNs: true, endTagSpace: true, doctype: true, trailer: true, header: true };

    it.each([
      ['closed documents', false, 0x2161],
      ['documents cut before the body end tag', true, 0x2162],
    ])('gives one result for six spellings of 200 hostile %s', async (_name, cutBeforeEnd, seed) => {
      const generator = createDifferential(seed);
      const disagreements: string[] = [];
      let nonEmpty = 0;
      for (let k = 0; k < 200; k += 1) {
        const abstract = generator.makeDoc(hostile);
        const saved = generator.snapshot();
        const results: string[] = [];
        const sources: string[] = [];
        for (const spelling of generator.SPELLINGS) {
          const xml = generator.serialize(abstract, spelling, cutBeforeEnd);
          sources.push(xml);
          results.push(await outcome(xml));
        }
        generator.resume(saved);
        if (results[0] !== '') nonEmpty += 1;
        const odd = results.findIndex((result) => result !== results[0]);
        if (odd !== -1) disagreements.push(`${JSON.stringify(results[0])} vs ${JSON.stringify(results[odd])}\n${sources[0]}\n${sources[odd]}`);
      }
      expect(disagreements).toEqual([]);
      // The generator must produce documents with text, or agreement would prove nothing.
      expect(nonEmpty).toBeGreaterThan(100);
    }, 60_000);
  });
});
