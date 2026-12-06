import { describe, it, expect } from 'vitest';
import {
  BatchExportBodySchema,
  ConnectionEventSchema,
  PageConnectionsSchema,
  PageDetailSchema,
  PageEditBaseSchema,
  RestoreCarrierWarningSchema,
  RestorePageBodySchema,
  RestoreVersionResponseSchema,
  TrashItemSchema,
  TrashListResponseSchema,
  UpdatePageResponseSchema,
  UpdatePageSchema,
} from './pages.js';

// Mirrors the exact wire shape of GET /api/pages/trash (backend serializes
// dates to ISO strings and stringifies the integer page id).
const validTrashItem = {
  id: '42',
  title: 'Trashed note',
  source: 'standalone',
  visibility: 'private',
  spaceKey: 'M',
  spaceMissing: true,
  deletedAt: '2026-06-01T12:00:00.000Z',
  createdAt: '2026-05-20T08:30:00.000Z',
  deletedBy: 'trash_owner_a',
  autoPurgeAt: '2026-07-01T12:00:00.000Z',
} as const;

describe('TrashItemSchema', () => {
  it('round-trips a valid wire item unchanged', () => {
    const parsed = TrashItemSchema.parse(validTrashItem);
    expect(parsed).toEqual(validTrashItem);
  });

  it('rejects an unknown source', () => {
    expect(() => TrashItemSchema.parse({ ...validTrashItem, source: 'wiki' })).toThrow();
  });

  it('rejects an unknown visibility', () => {
    expect(() => TrashItemSchema.parse({ ...validTrashItem, visibility: 'public' })).toThrow();
  });

  it('rejects a numeric id — the route stringifies the integer PK', () => {
    expect(() => TrashItemSchema.parse({ ...validTrashItem, id: 42 })).toThrow();
  });

  it.each(['deletedAt', 'createdAt', 'deletedBy', 'autoPurgeAt'] as const)(
    'rejects a missing %s — the Trash UI renders every field',
    (field) => {
      const { [field]: _omitted, ...rest } = validTrashItem;
      expect(() => TrashItemSchema.parse(rest)).toThrow();
    },
  );
});

describe('TrashListResponseSchema', () => {
  it('round-trips items + total unchanged', () => {
    const payload = { items: [validTrashItem], total: 1 };
    expect(TrashListResponseSchema.parse(payload)).toEqual(payload);
  });

  it('accepts an empty trash', () => {
    const parsed = TrashListResponseSchema.parse({ items: [], total: 0 });
    expect(parsed.items).toEqual([]);
    expect(parsed.total).toBe(0);
  });

  it('rejects a negative total', () => {
    expect(() => TrashListResponseSchema.parse({ items: [], total: -1 })).toThrow();
  });
});

describe('#1742 REGRESSION existing Trash wire schemas', () => {
  it('[C03] requires spaceKey', () => {
    const payload: Record<string, unknown> = { ...validTrashItem };
    delete payload['spaceKey'];
    expect(TrashItemSchema.safeParse(payload).success).toBe(false);
  });

  it('[C04] requires spaceMissing', () => {
    const payload: Record<string, unknown> = { ...validTrashItem };
    delete payload['spaceMissing'];
    expect(TrashItemSchema.safeParse(payload).success).toBe(false);
  });

  it('[C05] rejects a numeric spaceKey', () => {
    expect(TrashItemSchema.safeParse({ ...validTrashItem, spaceKey: 7 }).success).toBe(false);
  });

  it('[C06] rejects a null spaceMissing', () => {
    expect(TrashItemSchema.safeParse({ ...validTrashItem, spaceMissing: null }).success).toBe(false);
  });

  it('[C07] rejects a string spaceMissing', () => {
    expect(TrashItemSchema.safeParse({ ...validTrashItem, spaceMissing: 'true' }).success).toBe(false);
  });

  it('[C08] retains a valid null-space wire item unchanged', () => {
    const payload = { ...validTrashItem, spaceKey: null, spaceMissing: false };
    expect(TrashItemSchema.parse(payload)).toEqual(payload);
  });

  it('[C09] retains a valid virtual-root wire item unchanged', () => {
    const payload = { ...validTrashItem, spaceKey: '__local__', spaceMissing: false };
    expect(TrashItemSchema.parse(payload)).toEqual(payload);
  });
});

// New public feature coverage, separate from the nine accepted existing-wire reds above.
describe('RestorePageBodySchema public feature', () => {
  it.each([
    {},
    { targetSpaceKey: 'TARGET' },
    { targetSpaceKey: '__local__' },
    { targetSpaceKey: ' TARGET ' },
  ])('retains valid raw target body %j', (body) => {
    expect(RestorePageBodySchema.parse(body)).toEqual(body);
  });

  it('strips unknown keys without inventing a target', () => {
    expect(RestorePageBodySchema.parse({ unrelated: true })).toEqual({});
  });

  it.each([
    { label: 'undefined', body: undefined },
    { label: 'null', body: null },
    { label: 'null target', body: { targetSpaceKey: null } },
    { label: 'numeric target', body: { targetSpaceKey: 7 } },
    { label: 'empty target', body: { targetSpaceKey: '' } },
    { label: 'array', body: [] },
    { label: 'number', body: 7 },
    { label: 'string', body: 'TARGET' },
  ])('rejects invalid raw schema input: $label', ({ body }) => {
    expect(RestorePageBodySchema.safeParse(body).success).toBe(false);
  });
});

describe('PageConnectionsSchema', () => {
  it('accepts the complete grouped reason contract', () => {
    const payload = {
      linked: [{
        pageId: '2',
        title: 'Linked page',
        reasons: [
          { type: 'explicit_link', direction: 'incoming' },
          { type: 'explicit_link', direction: 'outgoing' },
        ],
      }],
      section: [{
        pageId: '3',
        title: 'Parent page',
        reasons: [{ type: 'parent_child', direction: 'parent' }],
      }],
      related: [{
        pageId: '4',
        title: 'Related page',
        reasons: [
          { type: 'embedding_similarity', score: 0.75 },
          { type: 'label_overlap', labels: ['api'], score: 0.5 },
        ],
      }],
    };
    expect(PageConnectionsSchema.parse(payload)).toEqual(payload);
  });

  it('bounds related results and requires numeric string page ids', () => {
    const item = {
      pageId: '1',
      title: 'Page',
      reasons: [{ type: 'embedding_similarity', score: 0.5 }],
    };
    expect(() => PageConnectionsSchema.parse({
      linked: [],
      section: [],
      related: Array.from({ length: 6 }, () => item),
    })).toThrow();
    expect(() => PageConnectionsSchema.parse({
      linked: [{ ...item, pageId: 'confluence-1' }],
      section: [],
      related: [],
    })).toThrow();
  });
});

describe('ConnectionEventSchema', () => {
  const visitId = '11111111-1111-4111-8111-111111111111';

  it('accepts every event variant', () => {
    expect(ConnectionEventSchema.parse({ event: 'impression', visitId })).toEqual({
      event: 'impression',
      visitId,
    });
    expect(ConnectionEventSchema.parse({
      event: 'connection_click',
      visitId,
      targetPageId: '42',
      group: 'related',
    })).toEqual({
      event: 'connection_click',
      visitId,
      targetPageId: '42',
      group: 'related',
    });
    expect(ConnectionEventSchema.parse({ event: 'graph_launch', visitId })).toEqual({
      event: 'graph_launch',
      visitId,
    });
  });

  it('rejects extra telemetry fields and malformed visits', () => {
    expect(() => ConnectionEventSchema.parse({
      event: 'impression',
      visitId,
      title: 'must not cross the telemetry boundary',
    })).toThrow();
    expect(() => ConnectionEventSchema.parse({
      event: 'connection_click',
      visitId: 'not-a-uuid',
      targetPageId: '42',
      group: 'linked',
    })).toThrow();
  });
});

describe('#1739 existing page-ID contract consumers', () => {
  const accepted = [
    { name: 'one-number', input: 1, value: 1 },
    { name: 'max-number', input: 2_147_483_647, value: 2_147_483_647 },
    { name: 'one-string', input: '1', value: 1 },
    { name: 'max-string', input: '2147483647', value: 2_147_483_647 },
    { name: 'padded-one', input: '0001', value: 1 },
    { name: 'padded-max', input: '0002147483647', value: 2_147_483_647 },
    { name: 'long-padded-one', input: `${'0'.repeat(256)}1`, value: 1 },
    { name: 'long-padded-max', input: `${'0'.repeat(256)}2147483647`, value: 2_147_483_647 },
  ];
  const rejected: Array<{ name: string; input: unknown; batchRed?: boolean; clickRed?: boolean }> = [
    { name: 'zero-number', input: 0 },
    { name: 'zero-string', input: '0' },
    { name: 'negative-number', input: -1 },
    { name: 'negative-string', input: '-1' },
    { name: 'overbound-number', input: 2_147_483_648, batchRed: true },
    { name: 'overbound-string', input: '2147483648', batchRed: true, clickRed: true },
    { name: 'unsafe-number', input: 9_007_199_254_740_992 },
    { name: 'unsafe-string', input: '9007199254740993', clickRed: true },
    { name: 'fraction-number', input: 1.5 },
    { name: 'nan', input: NaN },
    { name: 'positive-infinity', input: Infinity },
    { name: 'negative-infinity', input: -Infinity },
    { name: 'rounded-fraction-string', input: '2147483647.00000001', batchRed: true },
    { name: 'decimal-string', input: '1.0', batchRed: true },
    { name: 'exponent-string', input: '1e3', batchRed: true },
    { name: 'hex-string', input: '0x10', batchRed: true },
    { name: 'plus-sign', input: '+1', batchRed: true },
    { name: 'surrounding-space', input: ' 1 ', batchRed: true },
    { name: 'trailing-newline', input: '1\n', batchRed: true },
    { name: 'alphabetic', input: 'abc' },
    { name: 'empty', input: '' },
    { name: 'unicode-digit', input: '١' },
    { name: 'true', input: true, batchRed: true },
    { name: 'false', input: false },
    { name: 'null', input: null },
    { name: 'object', input: {} },
    { name: 'empty-array', input: [] },
    { name: 'singleton-array', input: [1], batchRed: true },
    { name: 'undefined', input: undefined },
    { name: 'overbound-decimal', input: '2147483648.0', batchRed: true },
    { name: 'negative-zero-string', input: '-0' },
    { name: 'leading-tab', input: '\t1', batchRed: true },
    { name: 'padded-zero', input: '000' },
    { name: 'infinity-string', input: 'Infinity' },
  ];

  for (const entry of accepted) {
    it(`#1739 CONTROL batch ${entry.name} keeps numeric output`, () => {
      const parsed = BatchExportBodySchema.parse({ pageIds: [entry.input] });
      expect(parsed.pageIds).toEqual([entry.value]);
      expect(typeof parsed.pageIds[0]).toBe('number');
    });
    it(`#1739 CONTROL click ${entry.name} preserves canonical-string-only input`, () => {
      const canonical = typeof entry.input === 'string' && entry.input === String(entry.value);
      const parsed = ConnectionEventSchema.safeParse({
        event: 'connection_click', visitId: '11111111-1111-4111-8111-111111111111',
        targetPageId: entry.input, group: 'related',
      });
      expect(parsed.success).toBe(canonical);
      if (parsed.success && parsed.data.event === 'connection_click') {
        expect(parsed.data.targetPageId).toBe(entry.input);
      }
    });
  }
  for (const entry of rejected) {
    it(`#1739 ${entry.batchRed ? 'RED' : 'CONTROL'} batch rejects ${entry.name}`, () => {
      expect(BatchExportBodySchema.safeParse({ pageIds: [entry.input] }).success).toBe(false);
    });
    it(`#1739 ${entry.clickRed ? 'RED' : 'CONTROL'} click rejects ${entry.name}`, () => {
      expect(ConnectionEventSchema.safeParse({
        event: 'connection_click', visitId: '11111111-1111-4111-8111-111111111111',
        targetPageId: entry.input, group: 'related',
      }).success).toBe(false);
    });
  }
  for (const invalid of [2_147_483_648, '2147483648']) {
    it(`#1739 RED batch rejects the entire mixed list (${typeof invalid})`, () => {
      expect(BatchExportBodySchema.safeParse({ pageIds: [1, invalid] }).success).toBe(false);
    });
  }
});

describe('PageEditBaseSchema and its three carriers (#2175)', () => {
  // Above 2^53: a JSON number would round it, which is why it travels as text.
  const base = { contentRevision: '9007199254740993', contentDigest: 'a'.repeat(64) };
  const update = { title: 'Runbook', bodyHtml: '<p>x</p>', version: 13 };
  const reply = { id: 42, title: 'Runbook', version: 14, source: 'confluence' };

  it('accepts a decimal revision and a lowercase SHA-256 unchanged', () => {
    expect(PageEditBaseSchema.parse(base)).toEqual(base);
    expect(PageEditBaseSchema.parse({ ...base, contentRevision: '0' })).toEqual({ ...base, contentRevision: '0' });
  });

  it.each([
    ['a numeric revision', { ...base, contentRevision: 20 }],
    ['a signed revision', { ...base, contentRevision: '-1' }],
    ['a zero-padded revision', { ...base, contentRevision: '020' }],
    ['an upper-case digest', { ...base, contentDigest: 'A'.repeat(64) }],
    ['a short digest', { ...base, contentDigest: 'a'.repeat(63) }],
    ['a missing digest', { contentRevision: '20' }],
    ['an unknown key', { ...base, version: 13 }],
    ['null', null],
  ])('rejects %s', (_case, value) => {
    expect(PageEditBaseSchema.safeParse(value).success).toBe(false);
  });

  it('is optional on the update request: absent stays absent, present is kept', () => {
    expect(UpdatePageSchema.parse(update)).toEqual(update);
    expect(UpdatePageSchema.parse({ ...update, editBase: base })).toEqual({ ...update, editBase: base });
  });

  it('refuses the whole update request when the edit base is malformed', () => {
    expect(UpdatePageSchema.safeParse({ ...update, editBase: { ...base, contentRevision: 20 } }).success).toBe(false);
    expect(UpdatePageSchema.safeParse({ ...update, editBase: null }).success).toBe(false);
  });

  it('is optional on the update reply and on the page detail', () => {
    expect(UpdatePageResponseSchema.parse(reply)).toEqual(reply);
    expect(UpdatePageResponseSchema.parse({ ...reply, editBase: base })).toEqual({ ...reply, editBase: base });
    expect(UpdatePageResponseSchema.safeParse({ ...reply, editBase: { ...base, contentDigest: 'x' } }).success).toBe(false);
    expect(PageDetailSchema.shape.editBase.parse(undefined)).toBeUndefined();
    expect(PageDetailSchema.shape.editBase.parse(base)).toEqual(base);
  });
});

// #2146: the optional warning of a version restore sent to Confluence.
describe('RestoreVersionResponseSchema carrierWarning (#2146)', () => {
  const reply = { id: 7, title: 'Restored', version: 9, restoredFrom: 3, source: 'confluence', pushedToConfluence: true } as const;

  it('accepts a reply without the field, as an older backend sends it', () => {
    expect(RestoreVersionResponseSchema.parse(reply)).toEqual(reply);
  });

  it('accepts a partial warning with a count per kind', () => {
    const carrierWarning = {
      status: 'partial',
      reason: 'unmatched',
      details: [{ kind: 'link', count: 2 }, { kind: 'macro.code', count: 1 }],
    } as const;
    expect(RestoreVersionResponseSchema.parse({ ...reply, carrierWarning })).toEqual({ ...reply, carrierWarning });
  });

  it.each([
    'no_provenance', 'provenance_mismatch', 'evidence_unavailable', 'evidence_unreadable', 'too_large', 'unsupported_content',
  ] as const)('accepts an unverified warning for %s only without details', (reason) => {
    expect(RestoreCarrierWarningSchema.safeParse({ status: 'unverified', reason, details: [] }).success).toBe(true);
    // Nothing is known about what is missing, so no kind or count may be claimed.
    expect(RestoreCarrierWarningSchema.safeParse({
      status: 'unverified', reason, details: [{ kind: 'link', count: 1 }],
    }).success).toBe(false);
    expect(RestoreCarrierWarningSchema.safeParse({ status: 'partial', reason, details: [{ kind: 'link', count: 1 }] }).success)
      .toBe(false);
  });

  it.each([
    ['a partial warning that lists nothing', { status: 'partial', reason: 'unmatched', details: [] }],
    ['an unverified warning with the partial reason', { status: 'unverified', reason: 'unmatched', details: [] }],
    ['an unknown status', { status: 'complete', reason: 'unmatched', details: [] }],
    ['an unknown reason', { status: 'unverified', reason: 'guessed', details: [] }],
    ['an unknown kind', { status: 'partial', reason: 'unmatched', details: [{ kind: 'macro.panel', count: 1 }] }],
    ['a count of zero', { status: 'partial', reason: 'unmatched', details: [{ kind: 'link', count: 0 }] }],
    ['a fractional count', { status: 'partial', reason: 'unmatched', details: [{ kind: 'link', count: 1.5 }] }],
    ['a detail without a count', { status: 'partial', reason: 'unmatched', details: [{ kind: 'link' }] }],
    ['more details than there are kinds', {
      status: 'partial', reason: 'unmatched', details: Array.from({ length: 6 }, () => ({ kind: 'link', count: 1 })),
    }],
    ['no details', { status: 'unverified', reason: 'no_provenance' }],
  ])('refuses %s', (_name, warning) => {
    expect(RestoreCarrierWarningSchema.safeParse(warning).success).toBe(false);
  });
});
