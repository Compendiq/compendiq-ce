/**
 * #2115, #2116 — the admin routes of the `body_text` backfill, through the
 * real app, the real queries and the real row mappers against seeded rows
 * (design B r9 §9: T2.7 status route, T2.8 list route, and the pass request
 * of T3.10 as the real app answers it; its races and uncertain claims are in
 * section 12 of the job's integration test). Nothing here builds a row
 * object by hand: every answer is read from PostgreSQL.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import {
  BodyTextBackfillPagesResponseSchema,
  BodyTextBackfillStatusSchema,
  type BodyTextBackfillPagesResponse,
  type BodyTextBackfillStatus,
} from '@compendiq/contracts';

// Short-circuit DNS lookups performed by the SSRF guard.
vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async () => {
    const err = new Error('getaddrinfo ENOTFOUND (mocked)') as NodeJS.ErrnoException;
    err.code = 'ENOTFOUND';
    throw err;
  }),
}));

/** Runs between the two statements of the list read, inside its transaction's lifetime. */
const listRead = vi.hoisted(() => ({ between: null as (() => Promise<void>) | null }));
vi.mock('../../core/services/body-text-backfill.js', async (importOriginal) => {
  const actual = await importOriginal<typeof JobModule>();
  return {
    ...actual,
    // The route's own call, with the read's test seam attached.
    readBodyTextBackfillPages: (filter: JobModule.BodyTextBackfillPagesFilter) =>
      actual.readBodyTextBackfillPages(filter, listRead.between ?? undefined),
  };
});

import { setupTestDb, truncateAllTables, teardownTestDb, isDbAvailable } from '../../test-db-helper.js';
import { getPool, query } from '../../core/db/postgres.js';
import { buildApp } from '../../app.js';
import { generateAccessToken } from '../../core/plugins/auth.js';
import { _resetCache as resetRateLimitCache } from '../../core/services/rate-limit-service.js';
import type * as JobModule from '../../core/services/body-text-backfill.js';
import {
  BODY_TEXT_BACKFILL_STATE_KEY,
  armBodyTextBackfill,
  readBodyTextBackfillPages,
  runBodyTextBackfill,
  stopBodyTextBackfill,
} from '../../core/services/body-text-backfill.js';

const dbAvailable = await isDbAvailable();

async function login(role: 'admin' | 'member'): Promise<string> {
  const username = `backfill_${role}_${randomUUID().slice(0, 8)}`;
  const result = await query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, 'fakehash', $2) RETURNING id`, [username, role],
  );
  const userId = result.rows[0]!.id;
  await query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId]);
  return generateAccessToken({ sub: userId, username, role });
}

// ─── Seeds ───────────────────────────────────────────────────────────────────

const CANARY = {
  title: 'zz-title-canary-2115', body: 'zz-body-canary-2115', draft: 'zz-draft-canary-2115', history: 'zz-history-canary-2115',
};

/** A page whose body, draft and history carry their canaries; the title is the caller's. */
async function insertPage(seed: { title?: string; spaceKey?: string | null; trashed?: boolean } = {}): Promise<number> {
  const result = await query<{ id: number }>(
    `INSERT INTO pages (source, title, space_key, body_html, body_storage, body_text, draft_body_html, draft_body_text, version, deleted_at)
     VALUES ('standalone', $1, $2, $3, $3, $4, $5, $6, 1, CASE WHEN $7 THEN NOW() END) RETURNING id`,
    [seed.title ?? 'Plain page', seed.spaceKey ?? null, `<p>${CANARY.body}</p>`, CANARY.body,
      `<p>${CANARY.draft}</p>`, CANARY.draft, seed.trashed === true],
  );
  const pageId = result.rows[0]!.id;
  await query(
    `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
     VALUES ($1, 'local', 1, 'Snapshot', $2, $3)`,
    [pageId, `<p>${CANARY.history}</p>`, CANARY.history],
  );
  return pageId;
}

/** A page the job leaves as it is: its published text is twice-decoded and an unlinked text-only snapshot holds the same text. */
async function insertExemptPage(title: string): Promise<{ id: number; witness: string }> {
  const result = await query<{ id: number }>(
    `INSERT INTO pages (source, title, body_html, body_storage, body_text, version)
     VALUES ('standalone', $1, '<p>Use &amp;lt;br&amp;gt; here</p>', '<p>Use &amp;lt;br&amp;gt; here</p>', 'Use <br> here', 1) RETURNING id`,
    [title],
  );
  const id = result.rows[0]!.id;
  const witness = (await query<{ id: string }>(
    `INSERT INTO page_versions (page_id, source, version_number, title, body_html, body_text)
     VALUES ($1, 'confluence', 3, 'Text only', NULL, 'Use <br> here') RETURNING id::text AS id`, [id],
  )).rows[0]!.id;
  return { id, witness };
}

async function insertOutcome(pageId: number, reason: string, pass: number): Promise<void> {
  const tooLarge = reason === 'page_too_large';
  await query(
    `INSERT INTO body_text_backfill_page_outcomes (page_id, reason, pass, copies, corrected_bytes, basis, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())`,
    [pageId, reason, pass, tooLarge ? 201 : 1, tooLarge ? 2010 : null,
      JSON.stringify(tooLarge ? { kind: 'size', affectedCopies: 201, correctedBytes: 2010 } : { kind: 'published_text' })],
  );
}

const OWNER = '0b0e7a52-6a55-4a43-9a53-3f5c1f6b8a01';
const STARTED = '2026-12-01T08:00:00.000Z';
const base = {
  v: 1, owner: null, lastOwner: OWNER, seq: 4, pass: 2, passStartedAt: STARTED, highWater: 12400, phase: 'scan', cursor: 0,
  unresolved: { ids: [], overflow: false, count: 0, sample: [] }, tooLarge: 0, nextFullPassAfter: null,
  overflowBackoffMs: null, firstCompletedAt: null, completedAt: null,
  passTotals: { owners: 3, repaired: 2 }, totals: { owners: 9, repaired: 5, current: 40 },
};
/** One stored state per condition the row itself can show (documents the job writes; a wrong one would read `invalid`). */
const STATES: { condition: string; document: Record<string, unknown> | null; age?: string }[] = [
  { condition: 'not_started', document: null },
  {
    condition: 'not_started',
    document: { ...base, status: 'new', lastOwner: null, seq: 0, pass: 0, passStartedAt: null, highWater: 0, passTotals: {}, totals: {} },
  },
  { condition: 'running', document: { ...base, status: 'running', owner: OWNER, lastOwner: null, cursor: 5120 } },
  { condition: 'stalled', document: { ...base, status: 'running', owner: OWNER, lastOwner: null, cursor: 5120 }, age: '16 minutes' },
  { condition: 'paused', document: { ...base, status: 'idle', cursor: 5120 } },
  {
    condition: 'retrying',
    document: { ...base, status: 'idle', phase: 'retry', unresolved: { ids: [7, 9], overflow: false, count: 2, sample: [7, 9] } },
  },
  {
    condition: 'waiting',
    document: {
      ...base, status: 'waiting', tooLarge: 1, nextFullPassAfter: '2026-12-02T08:00:00.000Z',
      passTotals: { owners: 3, page_too_large: 1 }, totals: { owners: 9, page_too_large: 1 },
    },
  },
  {
    condition: 'done',
    document: {
      ...base, status: 'done', nextFullPassAfter: '2026-12-31T08:30:00.000Z',
      firstCompletedAt: '2026-11-30T08:30:00.000Z', completedAt: '2026-12-01T08:30:00.000Z',
    },
  },
];

async function seedState(value: string, age = '0 seconds'): Promise<void> {
  await query(
    `INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ($1, $2, NOW() - $3::interval)`,
    [BODY_TEXT_BACKFILL_STATE_KEY, value, age],
  );
}

/** `count` failed attempts, the n-th failing n minutes after a fixed time on a process clock an hour ahead of its recording. */
async function seedAttempts(count: number): Promise<string[]> {
  const rows = (await query<{ attempt_id: string }>(
    `INSERT INTO body_text_backfill_failed_attempts (attempt_id, code, phase, failed_at, recorded_at)
     SELECT gen_random_uuid(), 'parser_heap_limit', 'scan', NOW() + interval '1 hour' + n * interval '1 minute', clock_timestamp()
       FROM generate_series(1, $1) AS n
     RETURNING attempt_id::text AS attempt_id, failed_at`,
    [count],
  )).rows;
  return rows.map((row) => row.attempt_id).reverse();
}

async function stateBytes() {
  return (await query(
    'SELECT setting_value, updated_at::text AS updated_at FROM admin_settings WHERE setting_key = $1', [BODY_TEXT_BACKFILL_STATE_KEY],
  )).rows;
}

/** Every key of a JSON value, at any depth. */
function keysOf(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) keysOf(entry, into);
  } else if (value !== null && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      into.add(key);
      keysOf(entry, into);
    }
  }
  return into;
}

const COUNTERS = [
  'repaired', 'current', 'diverged', 'no_ampersand', 'no_text', 'oversized', 'unevaluable', 'frozen', 'baseline_referenced',
  'paired_exempt', 'identity_conflict', 'unindexable', 'owners', 'gone', 'busy', 'changed', 'page_too_large',
];
const STATUS_KEYS = ['condition', 'failedAttempts', 'schedule', 'serverTime', 'state'];
const STATE_KEYS = [
  'completedAt', 'firstCompletedAt', 'heartbeatAt', 'leaseExpiresAt', 'nextFullPassAfter', 'pass', 'passStartedAt',
  'passTotals', 'phase', 'progress', 'status', 'tooLarge', 'totals', 'unresolved',
];
const ATTEMPT_KEYS = ['attemptId', 'code', 'failedAt', 'phase', 'recordedAt'];
/** Every key a status response may hold, at any depth. */
const STATUS_KEYS_DEEP = new Set([
  ...STATUS_KEYS, ...STATE_KEYS, ...ATTEMPT_KEYS, ...COUNTERS,
  'cursor', 'highWater', 'count', 'overflow', 'sample', 'intervalMinutes', 'leaseMinutes', 'abnormalAttempts', 'startedAt',
]);
const FORBIDDEN_KEYS = [
  'state_md5', 'run_id', 'lastFailedAttempt', 'overdueSince', 'listCoverage', 'pageOutcomes', 'process', 'limits', 'limitBounds',
  'afterLastStateWrite', 'owner', 'lastOwner', 'seq',
];

let app: FastifyInstance;
let adminToken = '';

beforeAll(async () => {
  if (!dbAvailable) return;
  await setupTestDb();
  app = await buildApp();
  await app.ready();
}, 30_000);

afterAll(async () => {
  if (!dbAvailable) return;
  await stopBodyTextBackfill();
  await app?.close();
  await teardownTestDb();
});

/** The shared admin bucket (20 a minute by default) is far smaller than this file's request count. */
async function setAdminRateLimit(max: number): Promise<void> {
  await query(
    `INSERT INTO admin_settings (setting_key, setting_value, updated_at) VALUES ('rate_limit_admin_max', $1, NOW())
     ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value`,
    [String(max)],
  );
  resetRateLimitCache();
}

beforeEach(async ({ onTestFinished }) => {
  if (!dbAvailable) return;
  onTestFinished(async () => {
    listRead.between = null;
    await stopBodyTextBackfill();
  });
  await stopBodyTextBackfill();
  await truncateAllTables();
  await setAdminRateLimit(100_000);
  adminToken = await login('admin');
  armBodyTextBackfill();
});

const get = (url: string, token: string | null = adminToken) =>
  app.inject({ method: 'GET', url, headers: token === null ? {} : { authorization: `Bearer ${token}` } });

describe.skipIf(!dbAvailable)('GET /api/admin/body-text-backfill (T2.7)', () => {
  const URL = '/api/admin/body-text-backfill';
  const status = async (): Promise<BodyTextBackfillStatus> => {
    const response = await get(URL);
    expect(response.statusCode).toBe(200);
    const body: unknown = response.json();
    // Keys are exactly the schema's (it is strict), here and at every depth.
    BodyTextBackfillStatusSchema.parse(body);
    expect([...keysOf(body)].filter((key) => !STATUS_KEYS_DEEP.has(key))).toEqual([]);
    expect([...keysOf(body)].filter((key) => FORBIDDEN_KEYS.includes(key))).toEqual([]);
    return body as BodyTextBackfillStatus;
  };

  it('401 without a token, 403 for a non-admin, 200 for an administrator', async () => {
    expect((await get(URL, null)).statusCode).toBe(401);
    expect((await get(URL, await login('member'))).statusCode).toBe(403);
    expect((await get(URL)).statusCode).toBe(200);
  });

  it('only admins see an unclosed claim with lost contact; neither the owner nor its session identity is returned', async () => {
    await seedState(JSON.stringify({ ...base, status: 'running', owner: OWNER, lastOwner: null }));
    const marker = (await query<{ started_at: Date }>(
      `INSERT INTO body_text_backfill_open_attempts (attempt_id, pass, witness_pid, witness_key)
       VALUES ($1, 2, pg_backend_pid(), nextval('body_text_backfill_witness_key')) RETURNING started_at`,
      [OWNER],
    )).rows[0]!;
    const before = await stateBytes();
    expect((await get(URL, null)).statusCode).toBe(401);
    expect((await get(URL, await login('member'))).statusCode).toBe(403);
    const body = await status();
    expect(body.condition).toBe('running');
    expect(body.abnormalAttempts).toEqual([{ pass: 2, startedAt: marker.started_at.toISOString() }]);
    expect(JSON.stringify(body)).not.toContain(OWNER);
    expect(await stateBytes()).toEqual(before);
  });

  for (const [index, seeded] of STATES.entries()) {
    for (const records of [0, 1, 10]) {
      const label = seeded.document === null ? 'no state row' : `a ${String(seeded.document.status)} row${seeded.age ? ' past its lease' : ''}`;
      it(`${label} with ${records} failed-attempt record${records === 1 ? '' : 's'} → ${seeded.condition}, the records beside it (state ${index})`, async () => {
        if (seeded.document) await seedState(JSON.stringify(seeded.document), seeded.age);
        const attempts = await seedAttempts(records);
        const before = await stateBytes();
        const body = await status();
        expect(Object.keys(body).sort()).toEqual(STATUS_KEYS);
        expect(body.condition).toBe(seeded.condition);
        expect(body.schedule).toEqual({ intervalMinutes: 60, leaseMinutes: 15 });
        // The records: every one there is, the latest failure first, with exactly five fields.
        expect(body.failedAttempts.map((attempt) => attempt.attemptId)).toEqual(attempts);
        for (const attempt of body.failedAttempts) {
          expect(Object.keys(attempt).sort()).toEqual(ATTEMPT_KEYS);
          expect(attempt).toMatchObject({ code: 'parser_heap_limit', phase: 'scan' });
          // Stored and returned as they are: here the failure time is the later of the two.
          expect(Date.parse(attempt.failedAt)).toBeGreaterThan(Date.parse(attempt.recordedAt));
        }
        const times = body.failedAttempts.map((attempt) => Date.parse(attempt.failedAt));
        expect(times).toEqual([...times].sort((a, b) => b - a));
        if (seeded.document === null) {
          expect(body.state).toBeNull();
        } else {
          const document = seeded.document as typeof base & { status: string };
          expect(Object.keys(body.state!).sort()).toEqual(STATE_KEYS);
          expect(body.state).toMatchObject({
            status: document.status, pass: document.pass, phase: document.phase, passStartedAt: document.passStartedAt,
            firstCompletedAt: document.firstCompletedAt, completedAt: document.completedAt,
            nextFullPassAfter: document.nextFullPassAfter,
            progress: { cursor: document.cursor, highWater: document.highWater },
            unresolved: { count: document.unresolved.count, overflow: false, sample: document.unresolved.sample },
            tooLarge: document.tooLarge,
          });
          expect(Object.keys(body.state!.totals).sort()).toEqual([...COUNTERS].sort());
          expect(body.state!.totals).toMatchObject({ ...Object.fromEntries(COUNTERS.map((key) => [key, 0])), ...document.totals });
          expect(body.state!.passTotals).toMatchObject({ ...Object.fromEntries(COUNTERS.map((key) => [key, 0])), ...document.passTotals });
          const running = document.status === 'running';
          expect(body.state!.heartbeatAt === null).toBe(!running);
          expect(body.state!.leaseExpiresAt === null).toBe(!running);
          if (running) {
            expect(Date.parse(body.state!.leaseExpiresAt!) - Date.parse(body.state!.heartbeatAt!)).toBe(15 * 60_000);
            // The lease decides between the two conditions, on the response's own clock.
            expect(Date.parse(body.state!.leaseExpiresAt!) > Date.parse(body.serverTime)).toBe(seeded.condition === 'running');
          }
        }
        // A read: nothing is bootstrapped, claimed or rewritten.
        expect(await stateBytes()).toEqual(before);
      });
    }
  }

  for (const records of [0, 1]) {
    it(`an invalid state row with ${records} record(s) → 200 invalid, state null, the row byte-identical (R2-8)`, async () => {
      await seedState('{"v":2,"status":"running"}');
      const attempts = await seedAttempts(records);
      const before = await stateBytes();
      const body = await status();
      expect(body).toMatchObject({ condition: 'invalid', state: null });
      expect(body.failedAttempts.map((attempt) => attempt.attemptId)).toEqual(attempts);
      expect(await stateBytes()).toEqual(before);
    });
  }

  it('a document that parses but that no writer of the job produces is invalid too, and is not rewritten', async () => {
    await seedState(JSON.stringify({ ...base, status: 'done', cursor: 0 }));
    const before = await stateBytes();
    expect(await status()).toMatchObject({ condition: 'invalid', state: null });
    expect(await stateBytes()).toEqual(before);
  });

  it('the crossed order of R6-2: a state transaction begins, a failure is recorded and committed, the state is then updated to a resting done and committed → that done state and that record, and nothing that relates one to the other', async () => {
    await seedState(JSON.stringify({ ...base, status: 'running', owner: OWNER, lastOwner: null }));
    const done = STATES.find((seeded) => seeded.condition === 'done')!.document;
    const writer = new pg.Client({ connectionString: process.env.POSTGRES_URL });
    await writer.connect();
    let attemptIds: string[];
    try {
      await writer.query('BEGIN');
      // Offset the transaction timestamp so even same-millisecond writes
      // remain distinguishable at the resolution of the answer.
      await writer.query('SELECT NOW()');
      attemptIds = await seedAttempts(1);
      await writer.query(
        `UPDATE admin_settings SET setting_value = $2, updated_at = NOW() - interval '1 second' WHERE setting_key = $1`,
        [BODY_TEXT_BACKFILL_STATE_KEY, JSON.stringify(done)],
      );
      await writer.query('COMMIT');
    } finally {
      await writer.end();
    }
    // The fixture is the crossed one: the state row's time precedes the record's, yet the state was written last.
    const crossed = (await query<{ crossed: boolean; updated_at: Date }>(
      `SELECT s.updated_at < a.recorded_at AS crossed, s.updated_at
         FROM admin_settings s, body_text_backfill_failed_attempts a WHERE s.setting_key = $1`,
      [BODY_TEXT_BACKFILL_STATE_KEY],
    )).rows[0]!;
    expect(crossed.crossed).toBe(true);
    const response = await get(URL);
    const body = await status();
    expect(body.condition).toBe('done');
    expect(body.state).toMatchObject({ status: 'done', heartbeatAt: null, leaseExpiresAt: null });
    expect(body.failedAttempts.map((attempt) => attempt.attemptId)).toEqual(attemptIds);
    expect(Object.keys(body).sort()).toEqual(STATUS_KEYS);
    // No key (checked in `status`, at every depth) and no value relates the record to the state:
    // the state row's own time, which the withdrawn flag compared, is not in the answer.
    expect(response.body).not.toContain(crossed.updated_at.toISOString());
  });

  it('with a record and no state row the answer relates the record to nothing either', async () => {
    const [attemptId] = await seedAttempts(1);
    const body = await status();
    expect(body).toMatchObject({ condition: 'not_started', state: null });
    expect(body.failedAttempts.map((attempt) => attempt.attemptId)).toEqual([attemptId]);
    expect(Object.keys(body).sort()).toEqual(STATUS_KEYS);
    expect(Object.keys(body.failedAttempts[0]!).sort()).toEqual(ATTEMPT_KEYS);
  });

  it('canaries seeded in a title, a body, a draft and a history row are all absent from the response', async () => {
    const pageId = await insertPage({ title: CANARY.title });
    await insertOutcome(pageId, 'unindexable', 2);
    await seedState(JSON.stringify({
      ...base, status: 'idle', phase: 'retry', highWater: pageId,
      unresolved: { ids: [pageId], overflow: false, count: 1, sample: [pageId] },
    }));
    await seedAttempts(2);
    const response = await get(URL);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ condition: 'retrying', state: { unresolved: { sample: [pageId] } } });
    for (const canary of Object.values(CANARY)) expect(response.body).not.toContain(canary);
  });
});

describe.skipIf(!dbAvailable)('GET /api/admin/body-text-backfill/pages (T2.8)', () => {
  const URL = '/api/admin/body-text-backfill/pages';
  const RESPONSE_KEYS = ['coverage', 'items', 'nextCursor', 'serverTime', 'total'];
  const ITEM_KEYS = [
    'basis', 'copies', 'correctedBytes', 'current', 'decidedAt', 'pageId', 'pass', 'reason', 'spaceKey', 'title', 'trashed',
  ];
  const pages = async (search = ''): Promise<BodyTextBackfillPagesResponse> => {
    const response = await get(`${URL}${search}`);
    expect(response.statusCode).toBe(200);
    const body: unknown = response.json();
    BodyTextBackfillPagesResponseSchema.parse(body);
    const parsed = body as BodyTextBackfillPagesResponse;
    expect(Object.keys(parsed).sort()).toEqual(RESPONSE_KEYS);
    for (const item of parsed.items) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    return parsed;
  };

  it('401 without a token, 403 for a non-admin, 200 for an administrator', async () => {
    expect((await get(URL, null)).statusCode).toBe(401);
    expect((await get(URL, await login('member'))).statusCode).toBe(403);
    expect((await get(URL)).statusCode).toBe(200);
  });

  it.each([
    '?limit=0', '?limit=101', '?limit=1.5', '?limit=all', '?limit=', '?reason=oversized', '?reason=', '?cursor=0', '?cursor=abc',
    '?cursor=2147483648', '?offset=50',
  ])('%s → 400', async (search) => {
    expect((await get(`${URL}${search}`)).statusCode).toBe(400);
  });

  it('a true empty answer: no rows, total 0, no cursor, and the coverage of that same read', async () => {
    const body = await pages();
    expect(body).toMatchObject({
      items: [], nextCursor: null, total: 0, coverage: { status: 'unknown', sincePass: null, scannedPass: null },
    });
    expect(Number.isNaN(Date.parse(body.serverTime))).toBe(false);
  });

  it('cursor paging over three pages, the reason filter and total', async () => {
    const ids: number[] = [];
    for (let n = 0; n < 5; n += 1) ids.push(await insertPage({ title: `Page ${n}` }));
    const reasons = ['page_too_large', 'unindexable', 'page_too_large', 'unindexable', 'page_too_large'];
    for (const [index, pageId] of ids.entries()) await insertOutcome(pageId, reasons[index]!, 1);

    const first = await pages('?limit=2');
    expect(first.items.map((item) => item.pageId)).toEqual(ids.slice(0, 2));
    expect(first).toMatchObject({ nextCursor: ids[1], total: 5 });
    const second = await pages(`?limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((item) => item.pageId)).toEqual(ids.slice(2, 4));
    expect(second).toMatchObject({ nextCursor: ids[3], total: 5 });
    const third = await pages(`?limit=2&cursor=${second.nextCursor}`);
    expect(third.items.map((item) => item.pageId)).toEqual(ids.slice(4));
    expect(third).toMatchObject({ nextCursor: null, total: 5 });

    // Default limit: everything on one page, no successor.
    expect(await pages()).toMatchObject({ nextCursor: null, total: 5 });

    const tooLarge = await pages('?reason=page_too_large&limit=2');
    expect(tooLarge.items.map((item) => item.pageId)).toEqual([ids[0], ids[2]]);
    expect(tooLarge).toMatchObject({ nextCursor: ids[2], total: 3 });
    expect(tooLarge.items[0]).toMatchObject({
      reason: 'page_too_large', pass: 1, copies: 201, correctedBytes: 2010,
      basis: { kind: 'size', affectedCopies: 201, correctedBytes: 2010 }, current: false, trashed: false, title: 'Page 0',
    });
    const lastOfFilter = await pages(`?reason=page_too_large&limit=2&cursor=${tooLarge.nextCursor}`);
    expect(lastOfFilter.items.map((item) => item.pageId)).toEqual([ids[4]]);
    expect(lastOfFilter).toMatchObject({ nextCursor: null, total: 3 });
    // A reason no row has: a filter-empty answer, told apart from the rows of other reasons by its own total.
    expect(await pages('?reason=identity_conflict')).toMatchObject({ items: [], nextCursor: null, total: 0 });
  });

  it('the title and space key are returned for a live page and not for a trashed one; body, draft and history never', async () => {
    const live = await insertPage({ title: CANARY.title, spaceKey: 'DOCS' });
    const trashed = await insertPage({ title: `${CANARY.title}-trashed`, spaceKey: 'DOCS', trashed: true });
    await insertOutcome(live, 'unindexable', 1);
    await insertOutcome(trashed, 'unindexable', 1);
    const response = await get(URL);
    const body = await pages();
    expect(body.items).toEqual([
      expect.objectContaining({ pageId: live, trashed: false, title: CANARY.title, spaceKey: 'DOCS' }),
      expect.objectContaining({ pageId: trashed, trashed: true, title: null, spaceKey: null }),
    ]);
    expect(response.body).toContain(CANARY.title);
    expect(response.body).not.toContain(`${CANARY.title}-trashed`);
    for (const canary of [CANARY.body, CANARY.draft, CANARY.history]) expect(response.body).not.toContain(canary);
  });

  it('a page without rows behind a cursor (R5-4): the page after the cursor is repaired by a real pass → 200 with no items, no nextCursor and total 1, while the first page has the row', async () => {
    const kept = await insertExemptPage('Stays exempt');
    const repaired = await insertExemptPage('Repaired later');
    expect((await runBodyTextBackfill()).outcome).toBe('done');
    const first = await pages('?limit=1');
    expect(first.items.map((item) => item.pageId)).toEqual([kept.id]);
    expect(first).toMatchObject({ nextCursor: kept.id, total: 2, coverage: { status: 'complete', sincePass: 1, scannedPass: 1 } });
    expect(first.items[0]).toMatchObject({ reason: 'paired_exempt', pass: 1, current: true, title: 'Stays exempt' });

    // The witness of the page behind the cursor is gone: a real pass repairs that page and removes its row.
    await query('DELETE FROM page_versions WHERE id = $1', [repaired.witness]);
    expect((await runBodyTextBackfill({ restart: true })).counts).toMatchObject({ repaired: 1 });

    const behind = await pages(`?limit=1&cursor=${first.nextCursor}`);
    expect(behind).toMatchObject({ items: [], nextCursor: null, total: 1 });
    const again = await pages('?limit=1');
    expect(again.items.map((item) => [item.pageId, item.pass, item.current])).toEqual([[kept.id, 2, true]]);
    expect(again).toMatchObject({ nextCursor: null, total: 1, coverage: { status: 'complete', sincePass: 1, scannedPass: 2 } });
  });

  it('coverage, current, total, rows and serverTime are one snapshot: a pass that commits a decision between the two statements shows in none of them', async () => {
    const listed = await insertExemptPage('Listed before');
    expect((await runBodyTextBackfill()).outcome).toBe('done');
    // A second page becomes exempt only in the pass that runs between the two statements.
    const late = await insertExemptPage('Decided between the statements');
    let between = 0;
    listRead.between = async () => {
      between += 1;
      // A state write by hand breaks the chain, then a fresh pass of this version starts a new series and decides `late`.
      await query(`UPDATE admin_settings SET setting_value = setting_value || ' ' WHERE setting_key = $1`, [BODY_TEXT_BACKFILL_STATE_KEY]);
      expect((await runBodyTextBackfill({ restart: true })).counts).toMatchObject({ paired_exempt: 2 });
    };
    const during = await pages();
    listRead.between = null;
    expect(between).toBe(1);
    // Everything is as it was when the read began.
    expect(during.total).toBe(1);
    expect(during.items.map((item) => [item.pageId, item.pass, item.current])).toEqual([[listed.id, 1, true]]);
    expect(during.coverage).toEqual({ status: 'complete', sincePass: 1, scannedPass: 1 });
    const after = await pages();
    expect(after.total).toBe(2);
    expect(after.items.map((item) => [item.pageId, item.pass, item.current])).toEqual([[listed.id, 2, true], [late.id, 2, true]]);
    expect(after.coverage).toEqual({ status: 'complete', sincePass: 2, scannedPass: 2 });
    expect(Date.parse(during.serverTime)).toBeLessThan(Date.parse(after.serverTime));
  });

  it('one answer per coverage status, each row marked by the same read: unknown after a state write by another backend, partial while a pass of this version rebuilds the list, complete after it', async () => {
    const first = await insertExemptPage('First');
    const second = await insertExemptPage('Second');
    expect((await runBodyTextBackfill()).outcome).toBe('done');
    // Another backend wrote the state since: the list is historical and no row is presented as current.
    await query(`UPDATE admin_settings SET setting_value = setting_value || ' ' WHERE setting_key = $1`, [BODY_TEXT_BACKFILL_STATE_KEY]);
    const unknown = await pages();
    expect(unknown.coverage.status).toBe('unknown');
    expect(unknown.items.map((item) => [item.pageId, item.pass, item.current])).toEqual([[first.id, 1, false], [second.id, 1, false]]);

    // A fresh pass of this version, stopped after the first page: the list is being rebuilt.
    const interrupted = await runBodyTextBackfill({
      restart: true, hooks: { atOpen: (ownerId) => { if (ownerId === second.id) void stopBodyTextBackfill(); } },
    });
    expect(interrupted.outcome).toBe('interrupted');
    armBodyTextBackfill();
    const partial = await pages();
    expect(partial.coverage).toEqual({ status: 'partial', sincePass: 2, scannedPass: null });
    expect(partial.items.map((item) => [item.pageId, item.pass, item.current])).toEqual([[first.id, 2, true], [second.id, 1, false]]);

    expect((await runBodyTextBackfill()).outcome).toBe('done');
    const complete = await pages();
    expect(complete.coverage).toEqual({ status: 'complete', sincePass: 2, scannedPass: 2 });
    expect(complete.items.map((item) => [item.pageId, item.pass, item.current])).toEqual([[first.id, 2, true], [second.id, 2, true]]);
  });

  it('a connection lost while the list is read is contained (PR review A1): the read rejects with its own error, nothing escapes as a process error, the broken connection leaves the pool, and the next request succeeds', async () => {
    const listed = await insertPage({ title: 'Listed' });
    await insertOutcome(listed, 'unindexable', 1);
    const escaped: unknown[] = [];
    // Inspect and terminate from outside the pool. The probe must not add
    // a pool connection between measuring its size and losing the reader.
    const observer = new pg.Client({ connectionString: process.env.POSTGRES_URL });
    await observer.connect();
    const pool = getPool();
    const acquired = new Set<pg.PoolClient>();
    const remember = (client: pg.PoolClient) => { acquired.add(client); };
    pool.on('acquire', remember);
    const onEscape = (error: unknown): void => { escaped.push(error); };
    process.on('uncaughtException', onEscape);
    let lost = 0;
    try {
      listRead.between = async () => {
        // The read's own session: the only one idle inside this snapshot transaction.
        const sessions = (await observer.query<{ pid: number }>(
          `SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND state = 'idle in transaction' AND query LIKE '%coverage_chain_intact%'`,
        )).rows;
        expect(sessions).toHaveLength(1);
        lost = sessions[0]!.pid;
        const reader = [...acquired].find((client) => 'processID' in client && client.processID === lost);
        expect(reader).toBeDefined();
        // Do not install an error listener: the read itself must contain the
        // error. Keep the transaction idle until pg reports the socket end.
        // ES2022 has no Promise.withResolvers.
        const ended = new Promise<void>((resolve) => { reader!.once('end', resolve); });
        const killed = await observer.query<{ killed: boolean }>('SELECT pg_terminate_backend($1) AS killed', [lost]);
        expect(killed.rows[0]!.killed).toBe(true);
        await ended;
      };
      const before = pool.totalCount;
      // The route's own call (500, a fixed message) ...
      const response = await get(URL);
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toMatch(/terminat|connection/i);
      expect(lost).toBeGreaterThan(0);
      expect(pool.totalCount).toBe(before - 1);
      // ... and the read itself: the error is the read's, not that of its ROLLBACK.
      const direct = await readBodyTextBackfillPages({ limit: 100 }).catch((error: unknown) => error);
      expect(direct).toBeInstanceOf(Error);
      expect((direct as Error).message).toMatch(/not queryable|terminated|terminating connection/i);
      listRead.between = null;
      // Every connection the pool still holds works, and the list is read whole.
      const clients: pg.PoolClient[] = [];
      const count = pool.totalCount + 1;
      try {
        for (let i = 0; i < count; i++) clients.push(await pool.connect());
        const pids = await Promise.all(clients.map(async (client) =>
          (await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid));
        expect(pids).not.toContain(lost);
      } finally {
        for (const client of clients) client.release();
      }
      const after = await pages();
      expect(after.items.map((item) => item.pageId)).toEqual([listed]);
      expect(escaped).toEqual([]);
    } finally {
      process.off('uncaughtException', onEscape);
      pool.off('acquire', remember);
      await observer.end();
    }
  });
});

describe.skipIf(!dbAvailable)('both reads share the admin rate limit', () => {
  it.each(['/api/admin/body-text-backfill', '/api/admin/body-text-backfill/pages'])('%s answers 429 beyond the admin limit', async (url) => {
    await setAdminRateLimit(1);
    await get(url);
    expect((await get(url)).statusCode).toBe(429);
  });
});

describe.skipIf(!dbAvailable)('POST /api/admin/body-text-backfill/pass (T3.10, the real app)', () => {
  const URL = '/api/admin/body-text-backfill/pass';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const post = (token: string | null = adminToken) =>
    app.inject({ method: 'POST', url: URL, headers: token === null ? {} : { authorization: `Bearer ${token}` } });

  /** Every audit row of a pass request, oldest first. */
  async function passAudit() {
    return (await query<{ username: string | null; action: string; resource_id: string | null; metadata: Record<string, unknown> }>(
      `SELECT u.username, a.action, a.resource_id, a.metadata
         FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.resource_type = 'body_text_backfill' ORDER BY a.created_at, a.id`,
    )).rows;
  }

  async function storedState(): Promise<Record<string, unknown> | null> {
    const row = (await stateBytes())[0] as { setting_value: string } | undefined;
    return row ? JSON.parse(row.setting_value) as Record<string, unknown> : null;
  }

  /** The pass a request started has ended in this process: its state is at rest and its invocation is over. */
  async function passEnded(pass: number): Promise<void> {
    await expect.poll(async () => {
      const doc = await storedState();
      return doc?.pass === pass && doc.owner === null;
    }, { timeout: 30_000, interval: 20 }).toBe(true);
    await stopBodyTextBackfill();
    armBodyTextBackfill();
  }

  it('401 without a token and 403 for a non-admin: nothing is claimed and no pass request is audited', async () => {
    expect((await post(null)).statusCode).toBe(401);
    expect((await post(await login('member'))).statusCode).toBe(403);
    expect(await stateBytes()).toEqual([]);
    expect(await passAudit()).toEqual([]);
    expect((await query(`SELECT metadata FROM audit_log WHERE action = 'ADMIN_ACCESS_DENIED'`)).rows)
      .toEqual([{ metadata: { decision: 'denied', reason: 'not_admin' } }]);
  });

  it('202 { started, pass }: the request claims a fresh pass in this backend and that pass runs; a request after it has ended starts the next one; each answer is audited', async () => {
    await insertPage();
    const first = await post();
    expect(first.statusCode).toBe(202);
    expect(first.json()).toEqual({ started: true, pass: 1 });
    await passEnded(1);
    expect(await storedState()).toMatchObject({ status: 'done', pass: 1, totals: { owners: 1 } });

    const second = await post();
    expect(second.statusCode).toBe(202);
    expect(second.json()).toEqual({ started: true, pass: 2 });
    await passEnded(2);
    expect(await storedState()).toMatchObject({ status: 'done', pass: 2, totals: { owners: 2 } });

    const audit = await passAudit();
    expect(audit).toEqual([1, 2].map((pass) => ({
      username: expect.stringMatching(/^backfill_admin_/), action: 'ADMIN_ACTION', resource_id: null,
      metadata: { action: 'request_body_text_backfill_pass', requestId: expect.stringMatching(UUID), result: 'started', pass },
    })));
    expect(audit[0]!.metadata.requestId).not.toBe(audit[1]!.metadata.requestId);
  });

  it('an invalid stored state → 409 pass_not_started / state_invalid: the row is byte-identical, the answer is audited and the failed attempt recorded itself', async () => {
    await seedState('{"v":2}');
    const before = await stateBytes();
    const response = await post();
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: 'pass_not_started', reason: 'state_invalid' });
    await stopBodyTextBackfill();
    expect(await stateBytes()).toEqual(before);
    expect((await passAudit()).map((row) => row.metadata)).toEqual([{
      action: 'request_body_text_backfill_pass', requestId: expect.stringMatching(UUID), result: 'not_started', reason: 'state_invalid',
    }]);
    expect((await query('SELECT code, phase FROM body_text_backfill_failed_attempts')).rows)
      .toEqual([{ code: 'state_invalid', phase: 'state' }]);
  });

  it('a job owned under a live lease → 409 pass_not_started / lease_held: nothing is claimed, the state is byte-identical, and neither the answer nor its audit row names a holder or says pass_running', async () => {
    await seedState(JSON.stringify({ ...base, status: 'running', owner: OWNER, lastOwner: null, cursor: 5120 }));
    const before = await stateBytes();
    const response = await post();
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ code: 'pass_not_started', reason: 'lease_held' });
    expect(await stateBytes()).toEqual(before);
    const audit = await passAudit();
    expect(audit.map((row) => row.metadata)).toEqual([{
      action: 'request_body_text_backfill_pass', requestId: expect.stringMatching(UUID), result: 'not_started', reason: 'lease_held',
    }]);
    expect(response.body + JSON.stringify(audit)).not.toMatch(new RegExp(`pass_running|${OWNER}`));
    // The route answers the claim before the invocation finishes closing its
    // witness. Join that refusal before testing a new claim in this process.
    await stopBodyTextBackfill();
    armBodyTextBackfill();
    // Once that lease has run out, a request takes the job over with a fresh pass.
    await query(`UPDATE admin_settings SET updated_at = NOW() - interval '16 minutes' WHERE setting_key = $1`, [BODY_TEXT_BACKFILL_STATE_KEY]);
    const takeover = await post();
    expect(takeover.statusCode).toBe(202);
    expect(takeover.json()).toEqual({ started: true, pass: 3 });
    await passEnded(3);
    expect(await storedState()).toMatchObject({ status: 'done', pass: 3, owner: null });
  });

  it('answers 429 beyond the admin limit, before anything is claimed', async () => {
    await setAdminRateLimit(1);
    await get('/api/admin/body-text-backfill');
    expect((await post()).statusCode).toBe(429);
    expect(await stateBytes()).toEqual([]);
    expect(await passAudit()).toEqual([]);
  });
});
