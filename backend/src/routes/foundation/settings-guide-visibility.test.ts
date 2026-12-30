import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import pg from 'pg';
import type { FastifyInstance, LightMyRequestResponse as Response } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { GuideReceiptSchema, SettingsResponseSchema, type GuideStamp } from '@compendiq/contracts';
import { buildApp } from '../../app.js';
import { closePool } from '../../core/db/postgres.js';
import { generateAccessToken, generateRefreshToken, rotateRefreshToken } from '../../core/plugins/auth.js';
import { encryptPat } from '../../core/utils/crypto.js';
import { addAllowedBaseUrlSilent, removeAllowedBaseUrlSilent, SsrfError, validateUrl } from '../../core/utils/ssrf-guard.js';
import { setupTestDb, teardownTestDb, truncateAllTables, waitWhilePending } from '../../test-db-helper.js';
import { withPostgresWireFault } from '../../test-pg-wire-fault.js';

const url = '/api/settings';
const completedAt = '2026-01-02T03:04:05.000Z';
const graduation = { dismissed: true, completedAt };
const initial = { epoch: 0, order: 0, automatic: false };
const reopened = { epoch: 1, order: 0, automatic: false };
const legacySuccess = { message: 'Settings updated' };
const observer = new pg.Client({ connectionString: process.env.POSTGRES_TEST_URL });
let app: FastifyInstance;
let hold: (() => Promise<void>) | undefined;
let puts = 0;

async function start() {
  app = await buildApp();
  app.addHook('onRequest', async request => {
    if (request.method === 'PUT' && request.url === url) puts++;
  });
  app.addHook('onSend', async (request, _reply, payload) => {
    if (request.headers['x-hold-guide'] && typeof payload === 'string') await hold?.();
    return payload;
  });
  await app.ready();
}

beforeAll(async () => {
  await setupTestDb();
  await observer.connect();
  await start();
});

afterAll(async () => {
  await app?.close();
  await observer.end();
  await teardownTestDb();
});

// Give each scenario its own injected client, not one shared minute bucket.
let client = 0;
beforeEach(async () => {
  client++;
  await truncateAllTables();
});

type User = { userId: string; username: string; token: string };
type Json = Record<string, unknown>;

async function user(state: Json | null = {}, enabled = true): Promise<User> {
  const username = `guide-${randomUUID()}`;
  const { rows } = await observer.query<{ id: string }>(
    `INSERT INTO users (username, password_hash, role) VALUES ($1, 'h', 'user') RETURNING id`, [username],
  );
  const userId = rows[0]!.id;
  if (state !== null) {
    await observer.query('INSERT INTO user_settings (user_id, onboarding_state, confluence_enabled) VALUES ($1,$2,$3)',
      [userId, state, enabled]);
  }
  return { userId, username, token: await generateAccessToken({ sub: userId, username, role: 'user' }) };
}

function choice({ userId }: Pick<User, 'userId'>, order: number, dismissed: boolean, epoch = 0) {
  return { onboardingState: { dismissed, guideAction: { kind: 'choice', expectedUserId: userId, epoch, order } } };
}

function completion({ userId }: Pick<User, 'userId'>, base: GuideStamp, flags: Json = {}) {
  return { onboardingState: { ...graduation, ...flags, guideAction: { kind: 'completion', expectedUserId: userId, base } } };
}

function recovery(userId: string, baseEpoch: number, dismissed: boolean) {
  const attemptId = `${userId}:${baseEpoch}:${Number(dismissed)}:${randomUUID()}`;
  return { onboardingState: { dismissed, guideAction: { kind: 'recover', expectedUserId: userId, baseEpoch, attemptId } } };
}

async function send({ token }: User, payload?: Json | string, held = false) {
  return app.inject({
    method: payload ? 'PUT' : 'GET', url, payload, remoteAddress: `127.0.0.${client}`,
    headers: {
      authorization: `Bearer ${token}`, ...(held && { 'x-hold-guide': '1' }),
      ...(typeof payload === 'string' && { 'content-type': 'application/json' }),
    },
  });
}

function receipt(res: Response, expected: Json) {
  const conflict = ['superseded', 'conflict', 'recovery_stale', 'recovery_displaced'].includes(String(expected.outcome));
  expect(res.statusCode).toBe(conflict ? 409 : 200);
  expect(GuideReceiptSchema.parse(res.json())).toEqual(expected);
}

async function legacy(account: User, onboardingState: Json, siblings: Json = {}) {
  const res = await send(account, { ...siblings, onboardingState });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual(legacySuccess);
}

// Independent connection, including when the app loses its own COMMIT reply.
// Observe *before* GET: its ensure could otherwise conceal a missing row.
async function snapshot({ userId }: User) {
  const result = await observer.query<{
    settings: (Json & { onboarding_state: Json }) | null;
    audits: { action: string; metadata: Json }[];
    grants: string[];
    assignments: Json[];
    revocations: Json[];
  }>(`SELECT (SELECT to_jsonb(s) FROM user_settings s WHERE user_id = $1::uuid) AS settings,
       ARRAY(SELECT jsonb_build_object('action', action, 'metadata', metadata) FROM audit_log
         WHERE user_id = $1::uuid AND action IN ('SETTINGS_CHANGED','PAT_UPDATED') ORDER BY id) AS audits,
       ARRAY(SELECT a.space_key FROM space_role_assignments a JOIN roles r ON a.role_id = r.id
         JOIN spaces s ON s.space_key = a.space_key
         WHERE principal_type = 'user' AND principal_id = $1::uuid::text AND r.name = 'editor' ORDER BY a.space_key) AS grants,
       -- Keep every assignment, including alternate access. JSON preserves
       -- both verification timestamps at database precision, unlike JS Date.
       ARRAY(SELECT to_jsonb(a) FROM space_role_assignments a ORDER BY a.id) AS assignments,
       ARRAY(SELECT to_jsonb(e) FROM audit_log e
         WHERE action IN ('ROLE_REVOKED','SPACE_ACCESS_REVOKED') ORDER BY id) AS revocations`,
  [userId]);
  return result.rows[0]!;
}

async function reload(account: User, state: Json, audits: number) {
  const raw = await snapshot(account);
  expect(raw.settings?.onboarding_state).toEqual(state);
  expect(raw.audits.filter(row => row.action === 'SETTINGS_CHANGED')).toHaveLength(audits);
  const res = await send(account);
  expect(res.statusCode).toBe(200);
  const body = res.json();
  SettingsResponseSchema.parse(body);
  const { guideStamp = initial, ...progress } = state;
  const expected = guideStamp as GuideStamp & { recoveryId?: string };
  expect(body.guideStamp).toEqual({
    userId: account.userId, epoch: expected.epoch, order: expected.order, automatic: expected.automatic,
  });
  expect(res.body).not.toContain('recoveryId');
  if (expected.recoveryId) expect(res.body).not.toContain(expected.recoveryId);
  expect(body.onboardingState).toEqual({
    dismissed: false, completedAt: null, firstAiQueryMade: false,
    shortcutsModalViewed: false, pageCreatedOrEdited: false, ...progress,
  });
  expect(body).toMatchObject({
    confluenceEnabled: raw.settings?.confluence_enabled, hasConfluencePat: !!raw.settings?.confluence_pat,
    confluenceUrl: raw.settings?.confluence_url, theme: raw.settings?.theme, customPrompts: raw.settings?.custom_prompts,
  });
  expect(body.selectedSpaces).toEqual(raw.grants);
  expect(body).not.toHaveProperty('confluencePat');
  const { epoch, order, automatic } = body.guideStamp;
  return { raw, base: { epoch, order, automatic } };
}

async function verify(account: User, state: Json, audits: number) {
  const { raw } = await reload(account, state, audits);
  return raw;
}

// A sequence witnesses execution even when the transaction is rolled back.
// Install and remove on the worker database only; DDL never races a held lock.
async function trigger(when: 'insert' | 'update' | 'commit', body: string, later = 'NULL;') {
  const event = when === 'commit' ? 'CONSTRAINT TRIGGER guide_probe AFTER UPDATE ON user_settings DEFERRABLE INITIALLY DEFERRED'
    : `TRIGGER guide_probe BEFORE ${when === 'insert' ? 'INSERT' : 'UPDATE'} ON user_settings`;
  await observer.query(`CREATE SEQUENCE guide_calls;
    CREATE FUNCTION guide_probe() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF nextval('guide_calls') = 1 THEN ${body} ELSE ${later} END IF;
      RETURN NEW;
    END $$;
    CREATE ${event} FOR EACH ROW EXECUTE FUNCTION guide_probe()`);
  onTestFinished(async () => {
    await observer.query(`DROP TRIGGER guide_probe ON user_settings; DROP FUNCTION guide_probe(); DROP SEQUENCE guide_calls`);
  });
}

// The first INSERT stalls before ON CONFLICT and before the row lock. A
// deferred trigger instead stalls COMMIT while the first writer owns the row.
async function blocked(when: 'insert' | 'commit', run: () => Promise<Response>,
  during: (pid: number) => Promise<void>, afterFirst?: (result: Response) => Promise<void>) {
  const gate = (key: number) => `SET LOCAL lock_timeout = '12s'; PERFORM pg_advisory_xact_lock(2228, ${key});`;
  await trigger(when, gate(1), afterFirst ? gate(2) : undefined);
  await observer.query('SELECT pg_advisory_lock(2228, 1)');
  if (afterFirst) await observer.query('SELECT pg_advisory_lock(2228, 2)');
  const request = run();
  try {
    try {
      let pid = 0;
      await waitWhilePending(request, `guide ${when} barrier`, async () => {
        const { rows } = await observer.query<{ pid: number }>(
          `SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
           AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`,
        );
        pid = rows[0]?.pid ?? 0;
        return pid !== 0;
      });
      await during(pid);
    } finally {
      await observer.query('SELECT pg_advisory_unlock(2228, 1)');
      await request;
    }
    // The second writer can take the row now, but not publish over the
    // first commit before the independent read and authenticated GET.
    if (afterFirst) await afterFirst(await request);
  } finally {
    if (afterFirst) await observer.query('SELECT pg_advisory_unlock(2228, 2)');
  }
  return request;
}

async function delayed(account: User, payload: Json | string | undefined, during: () => Promise<void>) {
  const gate = new EventEmitter();
  let atSend = false;
  hold = async () => {
    atSend = true;
    await once(gate, 'deliver', { signal: AbortSignal.timeout(12_000) });
  };
  const request = send(account, payload, true);
  try {
    await waitWhilePending(request, 'serialized settings reply', async () => atSend);
    await during();
  } finally {
    hold = undefined;
    gate.emit('deliver');
    await request;
  }
  return request;
}

async function wikiFixture() {
  let requests = 0;
  let probes = 0;
  const wiki = createServer((req, res) => {
    requests++;
    if (req.url?.startsWith('/rest/api/space?') && req.headers.authorization) probes++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results: [{ key: 'ENG' }] }));
  });
  wiki.listen(0, '127.0.0.1');
  await once(wiki, 'listening');
  const address = wiki.address();
  if (!address || typeof address === 'string') throw new Error('Missing test wiki port');
  const confluenceUrl = `http://127.0.0.1:${address.port}`;
  onTestFinished(async () => {
    removeAllowedBaseUrlSilent(confluenceUrl);
    wiki.close();
    wiki.closeAllConnections();
    await once(wiki, 'close');
  });
  return { confluenceUrl, probes: () => probes, requests: () => requests };
}

type Observation = { stamp: GuideStamp; dismissed: boolean };
type Generation = { userId: string; generation: number };
type Flight = Generation & { bytes: string };
type Journal = Generation & {
  seen?: Observation;
  ready?: { epoch: number; issued: number };
  pending?: { bytes: string; replaced: boolean };
  queued?: boolean;
  orders: string[];
  earned?: string;
};

function consistent(previous: Observation | undefined, next: Observation) {
  if (!previous) return true;
  const a = previous.stamp;
  const b = next.stamp;
  const movement = b.epoch - a.epoch || b.order - a.order || Number(b.automatic) - Number(a.automatic);
  return movement > 0 || (movement === 0 && previous.dismissed === next.dismissed);
}

// Reference producer, not a storage oracle. Each synchronous persist models
// one atomic journal transaction. A Flight has already left the producer;
// only the transport below can delay, duplicate, or lose its bytes.
class Producer {
  private generation = 0;
  private readonly journals = new Map<string, Journal>();
  writable = true;

  constructor(private userId: string, history?: Journal['ready']) {
    if (history) this.persist({ ...this.ticket(), ready: history, orders: [] });
  }

  ticket(): Generation {
    return { userId: this.userId, generation: this.generation };
  }

  get saved() { return this.journals.get(this.userId); }

  retire(userId = this.userId, erase = true) {
    if (erase) this.journals.delete(this.userId);
    this.generation++;
    this.userId = userId;
  }

  private live(ticket: Generation) {
    return ticket.userId === this.userId && ticket.generation === this.generation;
  }

  private persist(next: Journal) {
    if (!this.live(next) || !this.writable) return false;
    this.journals.set(this.userId, structuredClone(next));
    return true;
  }

  observe(ticket: Generation, status: number, body: unknown, beforeJournal?: () => void) {
    if (!this.live(ticket) || status !== 200) return false;
    const parsed = SettingsResponseSchema.safeParse(body);
    if (!parsed.success || parsed.data.guideStamp?.userId !== ticket.userId) return false;
    const { epoch, order, automatic } = parsed.data.guideStamp;
    const { dismissed, completedAt } = parsed.data.onboardingState;
    if (automatic && (!dismissed || !completedAt)) return false;
    const seen = { stamp: { epoch, order, automatic }, dismissed };
    beforeJournal?.();
    if (!this.live(ticket) || !consistent(this.saved?.seen, seen)) return false;
    const ready = this.saved?.ready;
    return this.persist({
      orders: [], ...this.saved, ...ticket, seen,
      ready: ready?.epoch === epoch ? ready : undefined,
    });
  }

  choose(dismissed: boolean) {
    const journal = this.saved;
    if (!journal?.seen || !this.live(journal)) return;
    if (journal.pending) {
      this.persist({ ...journal, queued: dismissed });
      return;
    }
    const { epoch, order } = journal.seen.stamp;
    if (!journal.ready) {
      if (epoch === Number.MAX_SAFE_INTEGER) return;
      const bytes = JSON.stringify(recovery(this.userId, epoch, dismissed));
      if (this.persist({ ...journal, pending: { bytes, replaced: false }, queued: undefined })) return this.retry();
      return;
    }
    const issued = Math.max(journal.ready.issued, order) + 1;
    if (!Number.isSafeInteger(issued) || issued - order > 1_000_000) return;
    const bytes = JSON.stringify(choice(this.ticket(), issued, dismissed, epoch));
    if (this.persist({ ...journal, ready: { epoch, issued }, orders: [...journal.orders, bytes], queued: undefined })) {
      return { ...this.ticket(), bytes };
    }
  }

  flush() {
    if (this.saved?.queued !== undefined && !this.saved.pending) return this.choose(this.saved.queued);
  }

  retry(): Flight | undefined {
    const journal = this.saved;
    if (journal?.pending && this.live(journal)) return { ...this.ticket(), bytes: journal.pending.bytes };
  }

  earn(flags: Json) {
    const journal = this.saved;
    if (!journal?.seen || !this.live(journal)) return;
    const earned = journal.earned ?? JSON.stringify(completion(this.ticket(), journal.seen.stamp, flags));
    if (this.persist({ ...journal, earned })) return { ...this.ticket(), bytes: earned };
  }

  accept(sent: Flight, status: number, body: unknown) {
    const journal = this.saved;
    if (!journal || !this.live(sent) || !this.live(journal)) return false;
    const parsed = GuideReceiptSchema.safeParse(body);
    if (!parsed.success || parsed.data.userId !== sent.userId) return false;
    const r = parsed.data;
    const seen = { stamp: r.stamp, dismissed: r.dismissed };
    if (!consistent(journal.seen, seen)) return false;
    const { dismissed, guideAction: action } = JSON.parse(sent.bytes).onboardingState;
    if (!('attemptId' in r)) {
      if (!journal.orders.includes(sent.bytes) || status !== 200 || !['applied', 'retry'].includes(r.outcome)
        || r.stamp.epoch !== action.epoch || r.stamp.order !== action.order || dismissed !== r.dismissed) return false;
      return this.persist({ ...journal, seen, orders: journal.orders.filter(bytes => bytes !== sent.bytes) });
    }
    if (journal.pending?.bytes !== sent.bytes || r.attemptId !== action.attemptId) return false;
    if (r.outcome === 'recovered' || r.outcome === 'recovery_retry') {
      return status === 200 && this.persist({
        ...journal, seen, pending: undefined, ready: { epoch: r.stamp.epoch, issued: 0 },
      });
    }
    if (status !== 409) return false;
    if (r.outcome === 'recovery_displaced' || journal.queued !== undefined || journal.pending.replaced
      || r.stamp.epoch === Number.MAX_SAFE_INTEGER) {
      // No promotion. A newer queued intent needs a new public observation.
      return this.persist({ ...journal, seen: undefined, pending: undefined, ready: undefined });
    }
    const bytes = JSON.stringify(recovery(this.userId, r.stamp.epoch, dismissed));
    return this.persist({ ...journal, seen, pending: { bytes, replaced: true } });
  }
}

async function observe(p: Producer, a: User) {
  const ticket = p.ticket();
  const res = await send(a);
  expect(p.observe(ticket, res.statusCode, res.json())).toBe(true);
}

function marked(flight: Flight) {
  const { dismissed, guideAction: { baseEpoch, attemptId } } = JSON.parse(flight.bytes).onboardingState;
  return { dismissed, guideStamp: { ...initial, epoch: baseEpoch + 1, recoveryId: attemptId } };
}

function confirm(res: Response, f: Flight, outcome = 'recovered',
  state: { dismissed: boolean; guideStamp: GuideStamp } = marked(f)) {
  const { dismissed, guideStamp: { epoch, order, automatic } } = state;
  const { attemptId } = JSON.parse(f.bytes).onboardingState.guideAction;
  receipt(res, { userId: f.userId, attemptId, outcome, dismissed, stamp: { epoch, order, automatic } });
}

const prior = { firstAiQueryMade: true, shortcutsModalViewed: true };
const finalStep = { pageCreatedOrEdited: true };
const automatic = { ...initial, automatic: true };
const manual = { ...initial, order: 1 };
const recorded = { outcome: 'completion', completion: 'recorded', hide: 'skipped' };
const replay = { ...recorded, completion: 'already_present' };

for (const enabled of [false, true]) {
  describe(enabled ? 'Confluence' : 'standalone', () => {
    // Model an eligible reader without making PAT or space checks part of completion.
    async function reader(state: Json) {
      const a = await user(state, enabled);
      const other = await user({ dismissed: true }, !enabled);
      // Standalone users can retain credentials and pending grants.
      const wiki = await wikiFixture();
      const pat = encryptPat(randomUUID());
      await observer.query(`UPDATE user_settings SET theme = 'paper', custom_prompts = '{"generate":"keep"}',
        confluence_url = $1, confluence_pat = $2 WHERE user_id = $3`, [wiki.confluenceUrl, pat, a.userId]);
      await observer.query(`INSERT INTO roles (name, display_name, permissions)
          VALUES ('editor','Editor','{read,edit}'), ('viewer','Viewer','{read}');
        INSERT INTO spaces (space_key, space_name) VALUES ('ENG','Engineering'), ('OPS','Operations');
        INSERT INTO groups (name) VALUES ('Readers')`);
      await observer.query(`INSERT INTO group_memberships (group_id, user_id)
        SELECT id, $1 FROM groups WHERE name = 'Readers'`, [a.userId]);
      await observer.query(`INSERT INTO space_role_assignments
          (space_key, principal_type, principal_id, role_id, confluence_verified_at, confluence_unverified_since)
        SELECT 'ENG', 'user', $1, id, '2026-01-01 00:00:00.123456+00'::timestamptz, NOW() FROM roles WHERE name = 'editor'
        UNION ALL SELECT 'OPS', 'user', $1, id, NULL, NULL FROM roles WHERE name = 'editor'
        UNION ALL SELECT 'ENG', 'group', g.id::text, r.id, NULL, NULL
          FROM groups g, roles r WHERE g.name = 'Readers' AND r.name = 'viewer'`, [a.userId]);
      const before = await snapshot(a);
      const untouched = await snapshot(other);
      const keys = [`kb:${a.userId}:pages:tree`, `kb:${a.userId}:spaces:list`, `kb-cache-generation:pages:user:${a.userId}`];
      for (const key of keys) await app.redis.set(key, '7');
      onTestFinished(async () => { await app.redis.del(keys); });
      expect(before.settings?.confluence_enabled).toBe(enabled);
      expect(before.grants).toEqual(['ENG', 'OPS']);
      expect(before.assignments).toHaveLength(3);
      expect(before.revocations).toEqual([]);
      async function check(expected: Json, audits: number, requests = 0) {
        const { raw, base } = await reload(a, expected, audits);
        expect(raw.settings).toEqual({ ...before.settings, onboarding_state: expected, updated_at: raw.settings?.updated_at });
        expect(raw.grants).toEqual(before.grants);
        expect(raw.assignments).toEqual(before.assignments);
        expect(raw.revocations).toEqual(before.revocations);
        expect(await snapshot(other)).toEqual(untouched);
        expect(await app.redis.mGet(keys)).toEqual(keys.map(() => '7'));
        expect(wiki.requests()).toBe(requests);
        expect(raw.audits).toEqual(Array(audits).fill({
          action: 'SETTINGS_CHANGED', metadata: { changedFields: ['onboardingState'] },
        }));
        return { raw, base };
      }
      return { a, check, wiki };
    }

    it('accepts a GET only for its live signed-in generation, including across bearer replacement and switch-back', async () => {
      const { a, check } = await reader({});
      const b = await user({ dismissed: true }, enabled);
      const baseline = await check({}, 0);
      const other = await verify(b, { dismissed: true }, 0);
      const p = new Producer(a.userId);
      const startCount = puts;
      const good = (await send(a)).json();
      const cookie = await generateRefreshToken({ sub: b.userId, username: b.username, role: 'user' });
      b.token = (await rotateRefreshToken(cookie.token)).accessToken;
      const refreshed = await send(b);
      expect(refreshed.json().guideStamp.epoch).toBe(good.guideStamp.epoch);
      for (const invalid of [
        { ...good, guideStamp: undefined }, { ...good, guideStamp: initial }, refreshed.json(),
        { ...good, guideStamp: { ...good.guideStamp, epoch: -1 } },
        { ...good, guideStamp: { ...good.guideStamp, recoveryId: randomUUID() } },
        { ...good, guideStamp: { ...good.guideStamp, automatic: true } },
      ]) {
        expect(p.observe(p.ticket(), 200, invalid)).toBe(false);
        expect(p.choose(false)).toBeUndefined();
        expect(p.saved).toBeUndefined();
      }
      for (const back of [false, true]) {
        const ticket = p.ticket();
        const late = await delayed(a, undefined, async () => {
          p.retire(b.userId);
          if (back) p.retire(a.userId);
        });
        expect(p.observe(ticket, late.statusCode, late.json())).toBe(false);
        expect(p.choose(true)).toBeUndefined();
        expect(p.saved).toBeUndefined();
        if (!back) p.retire(a.userId);
      }
      expect(p.observe(p.ticket(), 200, good, () => p.retire())).toBe(false);
      expect(p.choose(false)).toBeUndefined();
      expect(p.retry()).toBeUndefined();
      expect(p.saved).toBeUndefined();
      expect(await check({}, 0)).toEqual(baseline);
      expect(await verify(b, { dismissed: true }, 0)).toEqual(other);
      expect(puts).toBe(startCount);
      await observe(p, a);
      p.writable = false;
      expect(p.choose(true)).toBeUndefined();
      expect(p.saved?.pending).toBeUndefined();
      p.writable = true;
      const f = p.choose(false)!;
      const mismatch = await send(b, f.bytes);
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json()).toEqual({ code: 'guide_account_mismatch' });
      expect(p.accept(f, mismatch.statusCode, mismatch.json())).toBe(false);
      expect(await verify(b, { dismissed: true }, 0)).toEqual(other);
      expect(await check({}, 0)).toEqual(baseline);
      const late = await delayed(a, f.bytes, async () => {
        await check(marked(f), 1);
        p.retire(b.userId, false);
        expect(p.retry()).toBeUndefined();
        expect(p.saved).toBeUndefined();
        p.retire(a.userId, false);
      });
      confirm(late, f);
      expect(p.accept(f, late.statusCode, late.json())).toBe(false);
      expect(p.saved?.ready).toBeUndefined();
      await observe(p, a);
      const retry = p.retry()!;
      expect(retry.bytes).toBe(f.bytes);
      const reply = await send(a, retry.bytes);
      confirm(reply, retry, 'recovery_retry');
      expect(p.accept(retry, reply.statusCode, reply.json())).toBe(true);
      await check(marked(f), 1);
      expect(puts).toBe(startCount + 3);
    });

    it('does not promote from a malformed, foreign, uncorrelated or unpersisted reply, or a same-value GET', async () => {
      const { a, check } = await reader({});
      const p = new Producer(a.userId);
      await observe(p, a);
      const f = p.choose(false)!;
      const response = await send(a, f.bytes);
      confirm(response, f);
      const saved = await check(marked(f), 1);
      await observe(p, a);
      const reply = response.json();
      const different = recovery(a.userId, 0, false).onboardingState.guideAction.attemptId;
      for (const [status, body] of [
        [409, reply], [500, reply], [200, null], [200, { ...reply, userId: randomUUID() }],
        [200, { ...reply, attemptId: different }], [200, { ...reply, attemptId: undefined }],
        [200, { ...reply, dismissed: true }], [200, { ...reply, stamp: initial }],
        [200, { ...reply, stamp: { ...reopened, userId: a.userId } }],
        [200, { ...reply, stamp: { ...reopened, recoveryId: different } }],
        [200, { ...reply, outcome: 'recovery_stale' }], [409, { ...reply, outcome: 'recovery_stale', attemptId: different }],
        [409, { ...reply, outcome: 'recovery_stale', stamp: { ...reopened, epoch: 2 } }],
      ] as const) {
        expect(p.accept(f, status, body)).toBe(false);
        expect(p.retry()).toEqual(f);
        expect(p.saved?.ready).toBeUndefined();
      }
      p.writable = false;
      expect(p.accept(f, response.statusCode, reply)).toBe(false);
      expect(p.retry()).toEqual(f);
      p.writable = true;
      expect(p.choose(true)).toBeUndefined();
      expect(p.saved?.orders).toEqual([]);
      const retry = await send(a, p.retry()!.bytes);
      confirm(retry, f, 'recovery_retry');
      expect(p.accept(f, retry.statusCode, retry.json())).toBe(true);
      expect(p.saved?.ready).toEqual({ epoch: 1, issued: 0 });
      expect(p.saved?.queued).toBe(true);
      expect(await check(marked(f), 1)).toEqual(saved);
    });

    for (const dismissed of [false, true]) {
      for (const order of [1, 2, 1_000_000]) {
        it.each(['before GET', 'after GET', 'after confirmation'])(
          `wipe then recover dismissed=${dismissed}; release old order ${order} %s`, async release => {
            const state = { dismissed };
            const { a, check } = await reader(state);
            const p = new Producer(a.userId, { epoch: 0, issued: order - 1 });
            await observe(p, a);
            const old = p.choose(!dismissed)!;
            const early = p.ticket();
            const startCount = puts;
            const late = await delayed(a, undefined, async () => {
              p.retire();
              expect(p.choose(dismissed)).toBeUndefined();
              const moved = { ...initial, order };
              const previous = { dismissed: !dismissed, guideStamp: moved };
              const oldPair = { userId: a.userId, dismissed: !dismissed, stamp: moved };
              const releaseFirst = release !== 'after confirmation';
              if (release !== 'before GET') await observe(p, a);
              const recover = async () => {
                if (release === 'before GET') await observe(p, a);
                const f = p.choose(dismissed)!;
                expect(p.saved?.ready).toBeUndefined();
                const res = await send(a, f.bytes);
                confirm(res, f);
                expect(p.accept(f, res.statusCode, res.json())).toBe(true);
                const saved = await check(marked(f), releaseFirst ? 2 : 1);
                for (let i = 0; i < (releaseFirst ? 1 : 2); i++) {
                  const refused = await send(a, old.bytes);
                  receipt(refused, { userId: a.userId, outcome: 'superseded', dismissed, stamp: reopened });
                  expect(p.accept(old, refused.statusCode, refused.json())).toBe(false);
                  expect(await check(marked(f), releaseFirst ? 2 : 1)).toEqual(saved);
                }
              };
              if (releaseFirst) {
                const ack = await delayed(a, old.bytes, async () => {
                  const committed = await check(previous, 1);
                  receipt(await send(a, old.bytes), { ...oldPair, outcome: 'retry' });
                  expect(await check(previous, 1)).toEqual(committed);
                  await recover();
                });
                receipt(ack, { ...oldPair, outcome: 'applied' });
                expect(p.accept(old, ack.statusCode, ack.json())).toBe(false);
              } else await recover();
            });
            expect(p.observe(early, late.statusCode, late.json())).toBe(false);
            const before = p.saved;
            expect(p.observe(p.ticket(), late.statusCode, late.json())).toBe(false);
            const current = (await send(a)).json();
            expect(p.observe(p.ticket(), 200, {
              ...current, onboardingState: { ...current.onboardingState, dismissed: !dismissed },
            })).toBe(false);
            expect(p.saved).toEqual(before);
            p.retire(a.userId, false);
            await observe(p, a);
            expect(p.saved?.seen).toEqual({ stamp: reopened, dismissed });
            expect(p.saved?.ready).toEqual({ epoch: 1, issued: 0 });
            expect(puts).toBe(startCount + (release === 'after confirmation' ? 3 : 4));
          },
        );
      }
    }

    it.each([true, false])('completion commits before recovery = %s; preserve milestone and first time under lock', async first => {
      const { a, check } = await reader({});
      const p = new Producer(a.userId);
      await observe(p, a);
      const earned = p.earn(finalStep)!;
      const f = p.choose(false)!;
      const open = marked(f);
      const pair = { userId: a.userId, dismissed: false, stamp: reopened };
      let second!: Promise<Response>;
      await blocked('commit', () => send(a, first ? earned.bytes : f.bytes), async pid => {
        second = send(a, first ? f.bytes : earned.bytes);
        await waitWhilePending(second, 'guide row held through commit', async () => {
          const result = await observer.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
            AND query LIKE '%user_settings%'`, [pid]);
          return result.rowCount === 1;
        });
        await check({}, 0);
      }, async winner => {
        if (first) {
          receipt(winner, { ...recorded, userId: a.userId, dismissed: true, stamp: automatic, hide: 'applied' });
          await check({ ...finalStep, ...graduation, guideStamp: automatic }, 1);
        } else {
          confirm(winner, f);
          await check(open, 1);
        }
      });
      if (first) confirm(await second, f);
      else receipt(await second, { ...recorded, ...pair });
      const saved = { ...open, ...finalStep, completedAt };
      await check(saved, 2);
      await Promise.all([legacy(a, { firstAiQueryMade: true }), legacy(a, { shortcutsModalViewed: true })]);
      const finished = { ...saved, ...prior };
      const original = await check(finished, 4);
      await observe(p, a);
      expect(p.earn({ completedAt: '2030-01-01T00:00:00Z' })!.bytes).toBe(earned.bytes);
      receipt(await send(a, earned.bytes), { ...replay, ...pair });
      receipt(await send(a, completion(a, reopened, { completedAt: '2030-01-01T00:00:00Z' })), { ...replay, ...pair });
      await legacy(a, graduation);
      confirm(await send(a, f.bytes), f, 'recovery_retry');
      expect(await check(finished, 4)).toEqual(original);
    });

    it('serializes recovery with a queued milestone and holds the active user lock through COMMIT', async () => {
      const { a, check } = await reader({});
      const p = new Producer(a.userId);
      await observe(p, a);
      const f = p.choose(false)!;
      let flag!: Promise<Response>;
      const result = await blocked('commit', () => send(a, f.bytes), async pid => {
        await expect(observer.query('SELECT id FROM users WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [a.userId]))
          .rejects.toMatchObject({ code: '55P03' });
        flag = send(a, { onboardingState: finalStep });
        await waitWhilePending(flag, 'milestone behind recovery', async () => {
          const waiters = await observer.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
            AND query LIKE '%user_settings%'`, [pid]);
          return waiters.rowCount === 1;
        });
        await check({}, 0);
      });
      confirm(result, f);
      expect((await flag).json()).toEqual(legacySuccess);
      const saved = { ...marked(f), ...finalStep };
      await check(saved, 2);
      receipt(await send(a, completion(a, reopened, prior)), {
        ...recorded, userId: a.userId, dismissed: false, stamp: reopened,
      });
      const final = { ...saved, ...prior, completedAt };
      const before = await check(final, 3);
      confirm(await send(a, f.bytes), f, 'recovery_retry');
      expect(await check(final, 3)).toEqual(before);
    });

    it.each([true, false])('two erasures: older A wins = %s; only the live loser can replace once', async aWins => {
      const { a, check } = await reader({});
      const p = new Producer(a.userId);
      await observe(p, a);
      const A = p.choose(true)!;
      p.retire();
      await observe(p, a);
      const B = p.choose(false)!;
      const [winner, loser] = aWins ? [A, B] as const : [B, A] as const;
      const first = marked(winner);
      let stale!: Promise<Response>;
      const won = await blocked('commit', () => send(a, winner.bytes), async pid => {
        stale = send(a, loser.bytes);
        await waitWhilePending(stale, 'competing recovery waiting on settings', async () => {
          const result = await observer.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
            AND query LIKE '%user_settings%FOR UPDATE%'`, [pid]);
          return result.rowCount === 1;
        });
        await check({}, 0);
      });
      confirm(won, winner);
      const original = await check(first, 1);
      const lost = await stale;
      confirm(lost, loser, 'recovery_stale', first);
      expect(lost.body).not.toContain(first.guideStamp.recoveryId);
      expect(p.accept(winner, won.statusCode, won.json())).toBe(!aWins);
      confirm(await send(a, winner.bytes), winner, 'recovery_retry');
      expect(await check(first, 1)).toEqual(original);
      let latest = winner;
      const duplicate = await delayed(a, loser.bytes, async () => {
        expect(await check(first, 1)).toEqual(original);
        expect(p.accept(loser, lost.statusCode, lost.json())).toBe(aWins);
        if (!aWins) {
          expect(p.retry()).toBeUndefined();
          return;
        }
        latest = p.retry()!;
        expect(latest.bytes).not.toBe(B.bytes);
        expect(marked(latest)).toMatchObject({ dismissed: false, guideStamp: { epoch: 2 } });
        const replacement = latest;
        // Commit B2, but don't deliver its response to the producer.
        await delayed(a, replacement.bytes, async () => {
          await check(marked(replacement), 2);
          expect(p.accept(B, lost.statusCode, lost.json())).toBe(false);
          expect(p.retry()).toEqual(replacement);
        });
      });
      confirm(duplicate, loser, 'recovery_stale', first);
      expect(p.accept(loser, duplicate.statusCode, duplicate.json())).toBe(false);
      if (aWins) {
        await app.close();
        await closePool();
        await start();
        p.retire(a.userId, false);
        await observe(p, a);
        const retry = p.retry()!;
        expect(retry.bytes).toBe(latest.bytes);
        const committed = await check(marked(latest), 2);
        for (let i = 0; i < 2; i++) {
          const ack = await send(a, retry.bytes);
          confirm(ack, retry, 'recovery_retry');
          expect(p.accept(retry, ack.statusCode, ack.json())).toBe(i === 0);
          expect(await check(marked(latest), 2)).toEqual(committed);
        }
      }
      expect(p.saved?.seen).toEqual({ dismissed: false, stamp: { ...initial, epoch: aWins ? 2 : 1 } });
      expect(p.retry()).toBeUndefined();
      // C loses even that journal. A and B cannot become C's latest intent.
      const old = p.choose(false)!;
      p.retire();
      await observe(p, a);
      const C = p.choose(true)!;
      const applied = await send(a, C.bytes);
      confirm(applied, C);
      expect(p.accept(C, applied.statusCode, applied.json())).toBe(true);
      const final = marked(C);
      const audits = aWins ? 3 : 2;
      const saved = await check(final, audits);
      for (const packet of [A, B, latest]) {
        const refused = await send(a, packet.bytes);
        const outcome = marked(packet).guideStamp.epoch === final.guideStamp.epoch ? 'recovery_stale' : 'recovery_displaced';
        confirm(refused, packet, outcome, final);
        expect(p.accept(packet, refused.statusCode, refused.json())).toBe(false);
        expect(await check(final, audits)).toEqual(saved);
      }
      const stamp = { ...initial, epoch: final.guideStamp.epoch };
      receipt(await send(a, old.bytes), { outcome: 'superseded', userId: a.userId, dismissed: true, stamp });
      const count = puts;
      await observe(p, a);
      expect(p.saved?.seen).toEqual({ dismissed: true, stamp });
      expect(p.flush()).toBeUndefined();
      expect(puts).toBe(count);
      expect(await check(final, audits)).toEqual(saved);
    });

    it('does not replace a stale intent superseded by a queued choice, even at equal visibility', async () => {
      const { a, check } = await reader({});
      const p = new Producer(a.userId);
      await observe(p, a);
      const A = p.choose(false)!;
      p.retire();
      await observe(p, a);
      const B = p.choose(false)!;
      confirm(await send(a, A.bytes), A);
      const original = await check(marked(A), 1);
      const late = await delayed(a, B.bytes, async () => {
        expect(p.choose(true)).toBeUndefined();
        expect(p.saved?.orders).toEqual([]);
        expect(p.saved?.queued).toBe(true);
      });
      confirm(late, B, 'recovery_stale', marked(A));
      expect(p.accept(B, late.statusCode, late.json())).toBe(true);
      expect(p.retry()).toBeUndefined();
      expect(p.flush()).toBeUndefined();
      expect(await check(marked(A), 1)).toEqual(original);
      await observe(p, a);
      const queued = p.flush()!;
      expect(marked(queued)).toMatchObject({ dismissed: true, guideStamp: { epoch: 2 } });
      expect(p.accept(B, late.statusCode, late.json())).toBe(false);
      const result = await send(a, queued.bytes);
      confirm(result, queued);
      expect(p.accept(queued, result.statusCode, result.json())).toBe(true);
      await check(marked(queued), 2);
    });

    it('coalesces intents until replay after restart; reserves rapid choices before sending 2 then 1', async () => {
      const { a, check } = await reader(prior);
      const p = new Producer(a.userId);
      await observe(p, a);
      const earned = p.earn(finalStep)!;
      const f = p.choose(true)!;
      const chosen = { ...prior, ...marked(f) };
      await delayed(a, f.bytes, async () => {
        await check(chosen, 1);
        for (const value of [false, true, false]) expect(p.choose(value)).toBeUndefined();
        expect(p.saved?.orders).toEqual([]);
        expect(p.saved?.queued).toBe(false);
        expect(p.retry()).toEqual(f);
      });
      await app.close();
      await closePool();
      await start();
      p.retire(a.userId, false);
      await observe(p, a);
      const replayed = p.retry()!;
      expect(replayed.bytes).toBe(f.bytes);
      const original = await check(chosen, 1);
      for (let i = 0; i < 2; i++) {
        const res = await send(a, replayed.bytes);
        confirm(res, replayed, 'recovery_retry');
        expect(p.accept(replayed, res.statusCode, res.json())).toBe(i === 0);
        expect(await check(chosen, 1)).toEqual(original);
      }
      expect(p.saved?.ready).toEqual({ epoch: 1, issued: 0 });
      const one = p.flush()!;
      const two = p.choose(true)!;
      expect(JSON.parse(one.bytes)).toEqual(choice(a, 1, false, 1));
      expect(JSON.parse(two.bytes)).toEqual(choice(a, 2, true, 1));
      expect(p.saved?.orders).toEqual([one.bytes, two.bytes]);
      const pair = { userId: a.userId, dismissed: true, stamp: { ...reopened, order: 2 } };
      const result = await send(a, two.bytes);
      receipt(result, { ...pair, outcome: 'applied' });
      expect(p.accept(two, result.statusCode, result.json())).toBe(true);
      const ordered = { ...prior, dismissed: true, guideStamp: pair.stamp };
      const saved = await check(ordered, 2);
      receipt(await send(a, one.bytes), { ...pair, outcome: 'superseded' });
      receipt(await send(a, two.bytes), { ...pair, outcome: 'retry' });
      receipt(await send(a, choice(a, 2, false, 1)), { ...pair, outcome: 'conflict' });
      confirm(await send(a, f.bytes), f, 'recovery_displaced', ordered);
      expect(await check(ordered, 2)).toEqual(saved);
      expect(p.earn({})!.bytes).toBe(earned.bytes);
      receipt(await send(a, earned.bytes), { ...recorded, ...pair });
      await check({ ...ordered, ...finalStep, completedAt }, 3);
      await observe(p, a);
      expect(p.saved?.ready).toEqual({ epoch: 1, issued: 2 });
    });

    it.each([true, false])('legacy manual displacement (original applied = %s) is unknown, not a stale rebase', async applied => {
      const a = await user({}, enabled);
      const p = new Producer(a.userId);
      await observe(p, a);
      const f = p.choose(false)!;
      if (applied) {
        confirm(await send(a, f.bytes), f);
        await verify(a, marked(f), 1);
        expect((await send(a, { theme: 'paper' })).json()).toEqual(legacySuccess);
        const unchanged = await verify(a, marked(f), 2);
        confirm(await send(a, f.bytes), f, 'recovery_retry');
        expect(await verify(a, marked(f), 2)).toEqual(unchanged);
      }
      await legacy(a, { dismissed: false });
      const current = { dismissed: false, guideStamp: { ...initial, epoch: applied ? 2 : 1 } };
      const saved = await verify(a, current, applied ? 3 : 1);
      const result = await send(a, f.bytes);
      confirm(result, f, 'recovery_displaced', current);
      expect(p.accept(f, result.statusCode, result.json())).toBe(true);
      const count = puts;
      expect(p.retry()).toBeUndefined();
      await observe(p, a);
      expect(p.flush()).toBeUndefined();
      expect(p.saved?.ready).toBeUndefined();
      expect(puts).toBe(count);
      expect(await verify(a, current, applied ? 3 : 1)).toEqual(saved);
    });

    it('does not INSERT on recovery, even when the owner has no row; GET alone initializes without a choice', async () => {
      const { a, check } = await reader({});
      const p = new Producer(a.userId);
      await observe(p, a);
      const f = p.choose(true)!;
      const missing = await user(null);
      const absent = await snapshot(missing);
      await trigger('insert', 'NULL;');
      const denied = await send(missing, recovery(missing.userId, 0, false));
      expect(denied.statusCode).toBe(409);
      expect(denied.json()).toEqual({ code: 'guide_state_invalid' });
      expect(await snapshot(missing)).toEqual(absent);
      await check({}, 0);
      confirm(await send(a, f.bytes), f);
      await check(marked(f), 1);
      expect((await observer.query('SELECT is_called FROM guide_calls')).rows).toEqual([{ is_called: false }]);
      const fresh = new Producer(missing.userId);
      await observe(fresh, missing);
      expect(fresh.saved?.seen).toEqual({ stamp: initial, dismissed: false });
      expect(fresh.retry()).toBeUndefined();
      await verify(missing, {}, 0);
      expect((await observer.query('SELECT is_called FROM guide_calls')).rows).toEqual([{ is_called: true }]);
    });

    it('locks the active user before settings, refusing a concurrent deactivation despite cached authority', async () => {
      const { a, check } = await reader({});
      const before = await check({}, 0);
      await observer.query('BEGIN');
      let request!: Promise<Response>;
      try {
        await observer.query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [a.userId]);
        request = send(a, recovery(a.userId, 0, true));
        await waitWhilePending(request, 'user authority before settings', async () => {
          // pg_stat_activity would cache the first sample for this entire
          // transaction. pg_locks reports the live wait on our user update.
          const result = await observer.query(`SELECT 1 FROM pg_locks
            WHERE NOT granted AND locktype = 'transactionid' AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`);
          return result.rowCount === 1;
        });
        await observer.query('SELECT 1 FROM user_settings WHERE user_id = $1 FOR UPDATE NOWAIT', [a.userId]);
      } finally {
        await observer.query('COMMIT');
      }
      const denied = await request;
      expect(denied.statusCode).toBe(401);
      expect(denied.json().message).toBe('Invalid or expired token');
      expect(await snapshot(a)).toEqual(before.raw);
    });

    it('requires a live matching bearer even with warm deleted, disabled and changed-role entries', async () => {
      const { a, check } = await reader({});
      const original = await check({}, 0);
      const payload = recovery(a.userId, 0, true);
      expect((await app.inject({ method: 'PUT', url, payload })).statusCode).toBe(401);
      for (const warm of [false, true]) {
        for (const change of ['delete', 'disable', 'promote']) {
          const subject = await user({}, enabled);
          if (warm) await verify(subject, {}, 0);
          const sql = change === 'delete' ? 'DELETE FROM users WHERE id = $1'
            : change === 'disable' ? 'UPDATE users SET deactivated_at = NOW() WHERE id = $1'
              : `UPDATE users SET role = 'admin' WHERE id = $1`;
          await observer.query(sql, [subject.userId]);
          const before = await snapshot(subject);
          const denied = await send(subject, recovery(subject.userId, 0, true));
          expect(denied.statusCode).toBe(401);
          expect(denied.json().message).toBe('Invalid or expired token');
          expect(denied.body).not.toContain(subject.userId);
          expect(await snapshot(subject)).toEqual(before);
        }
      }
      expect(await check({}, 0)).toEqual(original);
    });

    it('rejects mixed, malformed, forged and future recoveries before any sibling effects', async () => {
      const { a, check } = await reader(prior);
      const original = await check(prior, 0);
      const request = recovery(a.userId, 0, true);
      const patch = request.onboardingState;
      for (const invalid of [
        { ...request, selectedSpaces: [] }, { ...request, confluencePat: null }, { ...request, unknown: true },
        { ...request, guideStamp: initial }, { ...request, recoveryId: patch.guideAction.attemptId },
        ...[
          { dismissed: false }, { completedAt }, { guideStamp: initial }, finalStep,
          ...[{ order: 1 }, { attemptId: randomUUID() }, { expectedUserId: randomUUID() },
            { baseEpoch: 0.5 }, { baseEpoch: -1 }, { baseEpoch: Number.MAX_SAFE_INTEGER + 1 },
          ].map(fields => ({ guideAction: { ...patch.guideAction, ...fields } })),
        ].map(fields => ({ onboardingState: { ...patch, ...fields } })),
      ]) {
        const result = await send(a, invalid);
        expect(result.statusCode).toBe(400);
        expect(result.body).not.toContain(patch.guideAction.attemptId);
      }
      const future = await send(a, recovery(a.userId, 1, true));
      expect(future.statusCode).toBe(409);
      expect(future.json()).toEqual({ code: 'guide_future' });
      expect(await check(prior, 0)).toEqual(original);
    });

    it('withholds corrupt markers from reads, recovery, ordinary saves and mixed preflight', async () => {
      const { a, check, wiki } = await reader({});
      const request = recovery(a.userId, 0, false);
      const recoveryId = request.onboardingState.guideAction.attemptId;
      const stamp = { ...reopened, recoveryId };
      const before = await check({}, 0);
      for (const state of [
        { guideStamp: stamp }, { dismissed: true, guideStamp: stamp },
        { ...graduation, guideStamp: { ...stamp, automatic: true, recoveryId: recovery(a.userId, 0, true).onboardingState.guideAction.attemptId } },
        ...[
          { epoch: 0 }, { epoch: 2 }, { order: 1 }, { recoveryId: null }, { recoveryId: '' },
          { recoveryId: recoveryId.replace(a.userId, randomUUID()) }, { recoveryId: recoveryId.toUpperCase() },
          { extra: true }, { order: Number.MAX_SAFE_INTEGER + 1 },
        ].map(fields => ({ dismissed: false, guideStamp: { ...stamp, ...fields } })),
      ]) {
        await observer.query('UPDATE user_settings SET onboarding_state = $1 WHERE user_id = $2', [state, a.userId]);
        const corrupt = await snapshot(a);
        const read = await send(a);
        expect(read.statusCode).toBe(200);
        expect(read.json()).not.toHaveProperty('guideStamp');
        expect(read.body).not.toContain('recoveryId');
        for (const payload of [request, choice(a, 1, true, 1), completion(a, initial), mixed]) {
          const result = await send(a, payload);
          expect(result.statusCode).toBe(409);
          expect(result.json()).toEqual({ code: 'guide_state_invalid' });
        }
        expect(await snapshot(a)).toEqual(corrupt);
        expect(corrupt.assignments).toEqual(before.raw.assignments);
        expect(corrupt.audits).toEqual([]);
      }
      expect(wiki.requests()).toBe(0);
    });

    it.each(['epoch', 'order'])('a fractional JSONB %s rounded away by JS cannot prove even an exact retry', async field => {
      const { a, check, wiki } = await reader({});
      const before = await check({}, 0);
      const attempt = recovery(a.userId, 0, false);
      const recoveryId = attempt.onboardingState.guideAction.attemptId;
      // Never pass the fractional value through JS Number on the way in.
      const { rows } = await observer.query(`UPDATE user_settings SET onboarding_state =
        jsonb_build_object('dismissed', false, 'guideStamp', jsonb_build_object(
          'epoch', CASE WHEN $1 = 'epoch' THEN 1.000000000000000000001::numeric ELSE 1 END,
          'order', CASE WHEN $1 = 'order' THEN 1e-400::numeric ELSE 0 END,
          'automatic', false, 'recoveryId', $2::text))
        WHERE user_id = $3 RETURNING onboarding_state, onboarding_state::text AS exact`, [field, recoveryId, a.userId]);
      expect(rows[0].onboarding_state).toEqual({ dismissed: false, guideStamp: { ...reopened, recoveryId } });
      const corrupt = await snapshot(a);
      const read = await send(a);
      expect(read.statusCode).toBe(200);
      expect(read.json()).not.toHaveProperty('guideStamp');
      expect(read.body).not.toContain(recoveryId);
      const p = new Producer(a.userId);
      expect(p.observe(p.ticket(), read.statusCode, read.json())).toBe(false);
      expect(p.choose(true)).toBeUndefined();
      for (const payload of [attempt, recovery(a.userId, 1, true), choice(a, 1, true, 1), mixed]) {
        const denied = await send(a, payload);
        expect(denied.statusCode).toBe(409);
        expect(denied.json()).toEqual({ code: 'guide_state_invalid' });
        expect(await snapshot(a)).toEqual(corrupt);
      }
      const exact = await observer.query(`SELECT onboarding_state::text AS exact,
        (onboarding_state -> 'guideStamp' ->> $1::text)::numeric % 1 <> 0 AS fractional
        FROM user_settings WHERE user_id = $2`, [field, a.userId]);
      expect(exact.rows).toEqual([{ exact: rows[0].exact, fractional: true }]);
      expect(corrupt.assignments).toEqual(before.raw.assignments);
      expect(corrupt.audits).toEqual([]);
      expect(wiki.requests()).toBe(0);
    });

    it('exhausts without wrapping, retaining replay and ordered saves at the last epoch', async () => {
      const max = Number.MAX_SAFE_INTEGER;
      const state = { dismissed: true, guideStamp: { ...initial, epoch: max - 1, order: max } };
      const { a, check } = await reader(state);
      const p = new Producer(a.userId, { epoch: max - 1, issued: max - 1 });
      await observe(p, a);
      expect(p.choose(false)).toBeUndefined();
      p.retire();
      await observe(p, a);
      const f = p.choose(true)!;
      const result = await send(a, f.bytes);
      confirm(result, f);
      expect(p.accept(f, result.statusCode, result.json())).toBe(true);
      const last = marked(f);
      expect(last.guideStamp.epoch).toBe(max);
      const before = await check(last, 1);
      for (const payload of [recovery(a.userId, max, true), { onboardingState: { dismissed: false } }]) {
        const denied = await send(a, payload);
        expect(denied.statusCode).toBe(409);
        expect(denied.json()).toEqual({ code: 'guide_epoch_exhausted' });
      }
      confirm(await send(a, f.bytes), f, 'recovery_retry');
      expect(await check(last, 1)).toEqual(before);
      const choiceAtMax = p.choose(false)!;
      const stamp = { ...manual, epoch: max };
      receipt(await send(a, choiceAtMax.bytes), { userId: a.userId, outcome: 'applied', dismissed: false, stamp });
      await check({ dismissed: false, guideStamp: stamp }, 2);
      p.retire();
      await observe(p, a);
      expect(p.choose(true)).toBeUndefined();
    });

    it.each([
      ['zero rows', 'update', 'RETURN NULL;'],
      ['UPDATE failure', 'update', `RAISE EXCEPTION 'write refused';`],
      ['altered marker', 'update', `NEW.onboarding_state = NEW.onboarding_state #- '{guideStamp,recoveryId}';`],
      ['altered sibling', 'update', `NEW.onboarding_state = NEW.onboarding_state - 'firstAiQueryMade';`],
      ['rounded epoch', 'update', `NEW.onboarding_state = jsonb_set(NEW.onboarding_state, '{guideStamp,epoch}', '1.00000000000000000001');`],
      ['deferred rollback', 'commit', `RAISE EXCEPTION 'commit refused';`],
    ] as const)('recovery: %s cannot confirm, mutate, or cause a fallback', async (_name, when, body) => {
      const { a, check } = await reader(prior);
      const before = await check(prior, 0);
      const p = new Producer(a.userId);
      await observe(p, a);
      const f = p.choose(false)!;
      await trigger(when, body);
      const failed = await send(a, f.bytes);
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).not.toHaveProperty('outcome');
      expect(p.accept(f, failed.statusCode, failed.json())).toBe(false);
      expect((await observer.query('SELECT is_called FROM guide_calls')).rows).toEqual([{ is_called: true }]);
      expect(await check(prior, 0)).toEqual(before);
      expect(p.retry()).toEqual(f);
      confirm(await send(a, p.retry()!.bytes), f);
      await check({ ...prior, ...marked(f) }, 1);
    });

    it('fails closed on a lost GET, authority read, settings lock and unknown commit, without audit backfill', async () => {
      const { a, check } = await reader(prior);
      const before = await check(prior, 0);
      const p = new Producer(a.userId);
      const ticket = p.ticket();
      expect(await withPostgresWireFault({
        kind: 'cut-before-statement', containing: 'SELECT confluence_url, confluence_pat, theme',
      }, async () => {
        const failure = await send(a);
        expect(failure.statusCode).toBe(500);
        expect(p.observe(ticket, failure.statusCode, failure.json())).toBe(false);
        expect(p.choose(true)).toBeUndefined();
      })).toBe(true);
      expect(await check(prior, 0)).toEqual(before);
      await observe(p, a);
      const f = p.choose(true)!;
      for (const containing of ['deactivated_at IS NULL FOR SHARE', 'FROM user_settings WHERE user_id = $1 FOR UPDATE']) {
        expect(await withPostgresWireFault({ kind: 'cut-before-statement', containing }, async () => {
          const failure = await send(a, p.retry()!.bytes);
          expect(failure.statusCode).toBe(500);
          expect(failure.json()).not.toHaveProperty('outcome');
          expect(p.accept(f, failure.statusCode, failure.json())).toBe(false);
        })).toBe(true);
        expect(p.retry()).toEqual(f);
        expect(await check(prior, 0)).toEqual(before);
      }
      expect(await withPostgresWireFault({
        kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'RETURNING onboarding_state',
      }, async () => {
        const failure = await send(a, f.bytes);
        expect(failure.statusCode).toBe(500);
        expect(failure.json()).not.toHaveProperty('outcome');
        expect(p.accept(f, failure.statusCode, failure.json())).toBe(false);
      })).toBe(true);
      const saved = { ...prior, ...marked(f) };
      const committed = await check(saved, 0);
      expect(p.retry()).toEqual(f);
      const res = await send(a, p.retry()!.bytes);
      confirm(res, f, 'recovery_retry');
      expect(p.accept(f, res.statusCode, res.json())).toBe(true);
      expect(await check(saved, 0)).toEqual(committed);
    });

    it('fences two genuinely outstanding orders, including one committed after the recovery GET', async () => {
      const { a, check } = await reader({});
      const p = new Producer(a.userId, { epoch: 0, issued: 0 });
      await observe(p, a);
      const one = p.choose(false)!;
      const two = p.choose(true)!;
      p.retire();
      await observe(p, a);
      const f = p.choose(false)!;
      let recoveryResult!: Promise<Response>;
      const applied = { userId: a.userId, outcome: 'applied', dismissed: false, stamp: manual };
      await blocked('commit', () => send(a, one.bytes), async pid => {
        recoveryResult = send(a, f.bytes);
        await waitWhilePending(recoveryResult, 'recovery behind the old choice', async () => {
          const result = await observer.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
            AND query LIKE '%user_settings%FOR UPDATE%'`, [pid]);
          return result.rowCount === 1;
        });
        await check({}, 0);
      }, async old => {
        receipt(old, applied);
        expect(p.accept(one, old.statusCode, old.json())).toBe(false);
        await check({ dismissed: false, guideStamp: manual }, 1);
      });
      const result = await recoveryResult;
      confirm(result, f);
      expect(p.accept(f, result.statusCode, result.json())).toBe(true);
      const saved = await check(marked(f), 2);
      for (const packet of [two, one, two]) {
        receipt(await send(a, packet.bytes), { ...applied, outcome: 'superseded', stamp: reopened });
        expect(await check(marked(f), 2)).toEqual(saved);
      }
    });

    for (const dismissed of [false, true]) {
      const direction = dismissed ? 'open then dismiss' : 'dismiss then open';
      const one = { ...initial, order: 1 };
      const two = { ...initial, order: 2 };
      const final = { dismissed, guideStamp: two };

      it(`${direction}: second commits its initial value before the first acquires the lock`, async () => {
        const a = await user({ dismissed }, enabled);
        const pair = { userId: a.userId, dismissed, stamp: two };
        await verify(a, { dismissed }, 0);
        const first = await blocked('insert', () => send(a, choice(a, 1, !dismissed)), async () => {
          receipt(await send(a, choice(a, 2, dismissed)), { ...pair, outcome: 'applied' });
          await verify(a, final, 1);
        });
        receipt(first, { ...pair, outcome: 'superseded' });
        await verify(a, final, 1);
      });

      it(`${direction}: deliver second before first committed reply and older equal-value GET`, async () => {
        const a = await user({ dismissed }, enabled);
        const old = await delayed(a, undefined, async () => {
          const first = await delayed(a, choice(a, 1, !dismissed), async () => {
            await verify(a, { dismissed: !dismissed, guideStamp: one }, 1);
            receipt(await send(a, choice(a, 2, dismissed)), { userId: a.userId, outcome: 'applied', dismissed, stamp: two });
            await verify(a, final, 2);
          });
          receipt(first, { userId: a.userId, outcome: 'applied', dismissed: !dismissed, stamp: one });
          await verify(a, final, 2);
        });
        expect(old.json().onboardingState.dismissed).toBe(dismissed);
        expect(old.json().guideStamp).toEqual({ userId: a.userId, ...initial });
        await verify(a, final, 2);
      });
    }

    it('untagged completion hides once without a reopen; drain old traffic before even this first upgrade write', async () => {
      const a = await user({}, enabled);
      // Emulate the old sparse writer on its own session. Finish the write
      // and close that session before admitting any upgraded request.
      const old = new pg.Client({ connectionString: process.env.POSTGRES_TEST_URL });
      await old.connect();
      try {
        const saved = await old.query(`UPDATE user_settings
          SET onboarding_state = onboarding_state || '{"firstAiQueryMade":true}'::jsonb WHERE user_id = $1`, [a.userId]);
        expect(saved.rowCount).toBe(1);
      } finally {
        await old.end();
      }
      await verify(a, { firstAiQueryMade: true }, 0);
      await legacy(a, graduation);
      await verify(a, { firstAiQueryMade: true, ...graduation, guideStamp: { ...initial, automatic: true } }, 1);
      await legacy(a, { dismissed: false });
      const open = { firstAiQueryMade: true, dismissed: false, completedAt, guideStamp: reopened };
      await verify(a, open, 2);
      const stale = await send(a, choice(a, 1, true));
      receipt(stale, { userId: a.userId, outcome: 'superseded', dismissed: false, stamp: reopened });
      await verify(a, open, 2);
      const next = { ...reopened, order: 1 };
      receipt(await send(a, choice(a, 1, false, 1)), { userId: a.userId, outcome: 'applied', dismissed: false, stamp: next });
      await verify(a, { ...open, guideStamp: next }, 3);
    });

    it.each([true, false])('legacy earn before reopen: %s — identical first completion must not hide', async earnFirst => {
      const a = await user({}, enabled);
      const flags = { firstAiQueryMade: true, pageCreatedOrEdited: true, shortcutsModalViewed: true };
      const open = { dismissed: false, guideStamp: reopened };
      if (earnFirst) await legacy(a, flags);
      await legacy(a, { dismissed: false });
      if (!earnFirst) await legacy(a, flags);
      await verify(a, { ...open, ...flags }, 2);
      await legacy(a, graduation);
      await verify(a, { ...open, ...flags, completedAt }, 3);
    });

    it('preserves a pre-stamp open on legacy completion', async () => {
      const a = await user({ dismissed: false }, enabled);
      await legacy(a, graduation);
      await verify(a, { dismissed: false, completedAt }, 1);
    });

    it.each([true, false])('matching base after reload: final milestone before reopen = %s', async earnFirst => {
      const { a, check } = await reader(prior);
      const reopen = choice(a, 1, false);
      const pair = { userId: a.userId, dismissed: false, stamp: manual };
      const open = { ...prior, dismissed: false, guideStamp: manual };
      if (earnFirst) {
        await legacy(a, finalStep);
        await check({ ...prior, ...finalStep }, 1);
      }
      receipt(await send(a, reopen), { ...pair, outcome: 'applied' });
      if (!earnFirst) {
        await check(open, 1);
        await legacy(a, finalStep);
      }
      const { base } = await check({ ...open, ...finalStep }, 2);
      const payload = completion(a, base);
      receipt(await send(a, payload), { ...pair, ...recorded });
      const visible = { ...open, ...finalStep, completedAt };
      const original = await check(visible, 3);
      receipt(await send(a, reopen), { ...pair, outcome: 'retry' });
      expect(await check(visible, 3)).toEqual(original);
      receipt(await send(a, choice(a, 1, true)), { ...pair, outcome: 'conflict' });
      expect(await check(visible, 3)).toEqual(original);
      receipt(await send(a, completion(a, base, { completedAt: '2025-01-01T00:00:00Z' })), { ...pair, ...replay });
      expect(await check(visible, 3)).toEqual(original);
      receipt(await send(a, completion(a, base, { completedAt: '2030-01-01T00:00:00Z' })), { ...pair, ...replay });
      expect(await check(visible, 3)).toEqual(original);
      await legacy(a, { completedAt: null });
      expect(await check(visible, 3)).toEqual(original);
      await legacy(a, graduation);
      expect(await check(visible, 3)).toEqual(original);
    });

    it.each([undefined, false, true])('matching initial base with pre-stamp dismissed = %s', async dismissed => {
      const state = dismissed === undefined ? prior : { ...prior, dismissed };
      const { a, check } = await reader(state);
      const { base } = await check(state, 0);
      const payload = completion(a, base, finalStep);
      const hide = dismissed === undefined;
      const pair = { userId: a.userId, dismissed: hide || dismissed, stamp: hide ? automatic : initial };
      receipt(await send(a, payload), { ...pair, ...recorded, hide: hide ? 'applied' : 'skipped' });
      const expected = { ...state, ...finalStep, completedAt, ...(hide && { dismissed: true, guideStamp: automatic }) };
      const saved = await check(expected, 1);
      receipt(await send(a, payload), { ...pair, ...replay });
      expect(await check(expected, 1)).toEqual(saved);
    });

    it.each([false, true])('tagged completion preserves untagged choice dismissed = %s', async dismissed => {
      const { a, check } = await reader(prior);
      await legacy(a, { dismissed });
      const state = { ...prior, dismissed, guideStamp: reopened };
      const { base } = await check(state, 1);
      receipt(await send(a, completion(a, base, finalStep)), { ...recorded, userId: a.userId, dismissed, stamp: reopened });
      await check({ ...state, ...finalStep, completedAt }, 2);
    });

    for (const dismissed of [false, true]) {
      it.each([false, true])(`locked race with dismissed=${dismissed}: completion commits first = %s`, async earnFirst => {
        const { a, check } = await reader(prior);
        const earned = completion(a, initial, finalStep);
        const action = choice(a, 1, dismissed);
        const pair = { userId: a.userId, dismissed, stamp: manual };
        const chosen = { ...prior, dismissed, guideStamp: manual };
        const applied = { ...pair, outcome: 'applied' };
        let second!: Promise<Response>;
        await blocked('commit', () => send(a, earnFirst ? earned : action), async pid => {
          second = send(a, earnFirst ? action : earned);
          await waitWhilePending(second, 'second guide writer behind first', async () => {
            const waiters = await observer.query(`SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'
                AND $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%user_settings%'`, [pid]);
            return waiters.rowCount === 1;
          });
          await check(prior, 0);
        }, async first => {
          if (earnFirst) {
            receipt(first, { ...recorded, userId: a.userId, dismissed: true, stamp: automatic, hide: 'applied' });
            await check({ ...prior, ...finalStep, ...graduation, guideStamp: automatic }, 1);
          } else {
            receipt(first, applied);
            await check(chosen, 1);
          }
        });
        receipt(await second, earnFirst ? applied : { ...recorded, ...pair });
        const saved = await check({ ...chosen, ...finalStep, completedAt }, 2);
        receipt(await send(a, earned), { ...replay, ...pair });
        expect(await check({ ...chosen, ...finalStep, completedAt }, 2)).toEqual(saved);
        receipt(await send(a, action), { ...pair, outcome: 'retry' });
        expect(await check({ ...chosen, ...finalStep, completedAt }, 2)).toEqual(saved);
      });
    }

    it('leaves a matching manual dismissal at its original order', async () => {
      const { a, check } = await reader(prior);
      const dismiss = choice(a, 1, true);
      const pair = { userId: a.userId, dismissed: true, stamp: manual };
      receipt(await send(a, dismiss), { ...pair, outcome: 'applied' });
      const hidden = { ...prior, dismissed: true, guideStamp: manual };
      const { base } = await check(hidden, 1);
      receipt(await send(a, completion(a, base, finalStep)), { ...pair, ...recorded });
      const finished = { ...hidden, ...finalStep, completedAt };
      const saved = await check(finished, 2);
      receipt(await send(a, dismiss), { ...pair, outcome: 'retry' });
      expect(await check(finished, 2)).toEqual(saved);
    });

    it('merges a delayed older-epoch completion with concurrent milestones and a legacy reopen', async () => {
      const { a, check } = await reader({});
      const result = await blocked('insert', () => send(a, completion(a, initial, finalStep)), async () => {
        await Promise.all([legacy(a, { firstAiQueryMade: true }), legacy(a, { shortcutsModalViewed: true })]);
        await check(prior, 2);
        await legacy(a, { dismissed: false });
        await check({ ...prior, dismissed: false, guideStamp: reopened }, 3);
      });
      receipt(result, { ...recorded, userId: a.userId, dismissed: false, stamp: reopened });
      await check({ ...prior, ...finalStep, dismissed: false, guideStamp: reopened, completedAt }, 4);
    });

    it('reloads without the committed completion reply and retries unchanged before and after reopening', async () => {
      const { a, check } = await reader(prior);
      const payload = completion(a, initial, finalStep);
      const hidden = { ...prior, ...finalStep, ...graduation, guideStamp: automatic };
      const pair = { userId: a.userId, dismissed: true, stamp: automatic };
      const lost = await delayed(a, payload, async () => {
        const committed = await check(hidden, 1);
        receipt(await send(a, payload), { ...pair, ...replay });
        expect(await check(hidden, 1)).toEqual(committed);
        const open = { userId: a.userId, dismissed: false, stamp: manual };
        receipt(await send(a, choice(a, 1, false)), { ...open, outcome: 'applied' });
        const visible = { ...hidden, dismissed: false, guideStamp: manual };
        const saved = await check(visible, 2);
        receipt(await send(a, payload), { ...open, ...replay });
        expect(await check(visible, 2)).toEqual(saved);
      });
      receipt(lost, { ...pair, ...recorded, hide: 'applied' });
    });

    it('retries an unseen skipped hide against the reopened pair, then the newer dismissal', async () => {
      const { a, check } = await reader(prior);
      const open = { userId: a.userId, dismissed: false, stamp: manual };
      receipt(await send(a, choice(a, 1, false)), { ...open, outcome: 'applied' });
      const state = { ...prior, dismissed: false, guideStamp: manual };
      const { base } = await check(state, 1);
      const payload = completion(a, base, finalStep);
      const lost = await delayed(a, payload, async () => {
        const finished = { ...state, ...finalStep, completedAt };
        const visible = await check(finished, 2);
        receipt(await send(a, payload), { ...open, ...replay });
        expect(await check(finished, 2)).toEqual(visible);
        const closed = { userId: a.userId, dismissed: true, stamp: { ...manual, order: 2 } };
        receipt(await send(a, choice(a, 2, true)), { ...closed, outcome: 'applied' });
        const hidden = { ...finished, dismissed: true, guideStamp: closed.stamp };
        const saved = await check(hidden, 3);
        receipt(await send(a, payload), { ...closed, ...replay });
        expect(await check(hidden, 3)).toEqual(saved);
      });
      receipt(lost, { ...open, ...recorded });
    });

    it('recovers completion after PostgreSQL loses the COMMIT acknowledgment', async () => {
      const state = { ...prior, dismissed: false, guideStamp: manual };
      const { a, check } = await reader(state);
      const payload = completion(a, manual, finalStep);
      const lost = await withPostgresWireFault({
        kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'RETURNING onboarding_state',
      }, async () => {
        const failed = await send(a, payload);
        expect(failed.statusCode).toBe(500);
        expect(failed.json()).not.toHaveProperty('outcome');
      });
      expect(lost).toBe(true);
      const expected = { ...state, ...finalStep, completedAt };
      const committed = await check(expected, 0);
      receipt(await send(a, payload), { ...replay, userId: a.userId, dismissed: false, stamp: manual });
      expect(await check(expected, 0)).toEqual(committed);
    });

    it('leaves a missing row absent on INSERT failure; retry creates it with the database default mode', async () => {
      // No row has no mode. Keep an existing mode-bearing account as a control.
      const { check } = await reader(prior);
      const control = await check(prior, 0);
      const a = await user(null);
      const before = await snapshot(a);
      expect(before.settings).toBeNull();
      const payload = completion(a, initial, finalStep);
      await trigger('insert', `RAISE EXCEPTION 'insert refused';`);
      const failed = await send(a, payload);
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).not.toHaveProperty('outcome');
      expect((await observer.query('SELECT is_called FROM guide_calls')).rows).toEqual([{ is_called: true }]);
      expect(await snapshot(a)).toEqual(before);
      const pair = { userId: a.userId, dismissed: true, stamp: automatic };
      receipt(await send(a, payload), { ...pair, ...recorded, hide: 'applied' });
      const saved = await verify(a, { ...finalStep, ...graduation, guideStamp: automatic }, 1);
      expect(saved.settings?.confluence_enabled).toBe(true);
      expect(await check(prior, 0)).toEqual(control);
    });

    it.each([
      ['failed ensure on an existing row', 'insert', `RAISE EXCEPTION 'ensure refused';`],
      ['wrong RETURNING progress', 'update', `NEW.onboarding_state = NEW.onboarding_state - 'pageCreatedOrEdited';`],
      ['zero affected rows', 'update', 'RETURN NULL;'],
      ['failed UPDATE', 'update', `RAISE EXCEPTION 'write refused';`],
      ['deferred failure', 'commit', `RAISE EXCEPTION 'commit refused';`],
    ] as const)('does not confirm completion on %s', async (_name, when, body) => {
      const state = { ...prior, dismissed: false, guideStamp: manual };
      const { a, check } = await reader(state);
      const before = await check(state, 0);
      await trigger(when, body);
      const payload = completion(a, before.base, finalStep);
      const failed = await send(a, payload);
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).not.toHaveProperty('outcome');
      expect((await observer.query('SELECT is_called FROM guide_calls')).rows).toEqual([{ is_called: true }]);
      expect(await check(state, 0)).toEqual(before);
      const pair = { userId: a.userId, dismissed: false, stamp: manual };
      receipt(await send(a, payload), { ...pair, ...recorded });
      const finished = { ...state, ...finalStep, completedAt };
      const saved = await check(finished, 1);
      receipt(await send(a, payload), { ...pair, ...replay });
      expect(await check(finished, 1)).toEqual(saved);
    });

    it('rejects a future automatic bit before and after recording completion, even with new earnings', async () => {
      const state = { dismissed: false, guideStamp: manual };
      const { a, check } = await reader(state);
      const future = completion(a, { ...manual, automatic: true }, finalStep);
      for (const completed of [false, true]) {
        if (completed) {
          receipt(await send(a, completion(a, manual)), { ...recorded, userId: a.userId, dismissed: false, stamp: manual });
        }
        const expected = completed ? { ...state, completedAt } : state;
        const before = await check(expected, Number(completed));
        const denied = await send(a, future);
        expect(denied.statusCode).toBe(409);
        expect(denied.json()).toEqual({ code: 'guide_future' });
        expect(await check(expected, Number(completed))).toEqual(before);
      }
    });

    it('refuses future, wrong-account, malformed, mixed and corrupt completions without side effects', async () => {
      const { a, check, wiki } = await reader(prior);
      const b = await user({ dismissed: true }, enabled);
      const first = await check(prior, 0);
      const other = await verify(b, { dismissed: true }, 0);
      const payload = completion(a, initial, finalStep);
      expect((await app.inject({ method: 'PUT', url, payload })).statusCode).toBe(401);
      const disabled = await user({}, enabled);
      await observer.query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [disabled.userId]);
      const inactive = await snapshot(disabled);
      expect((await send(disabled, completion(disabled, initial))).statusCode).toBe(401);
      expect(await snapshot(disabled)).toEqual(inactive);
      for (const invalid of [completion(a, initial, { firstAiQueryMade: false }), { ...payload, selectedSpaces: [] }]) {
        expect((await send(a, invalid)).statusCode).toBe(400);
        expect(await check(prior, 0)).toEqual(first);
      }
      for (const [subject, request, code] of [
        [a, completion(a, manual, finalStep), 'guide_future'],
        [b, payload, 'guide_account_mismatch'],
      ] as const) {
        const failed = await send(subject, request);
        expect(failed.statusCode).toBe(409);
        expect(failed.json()).toEqual({ code });
        expect(await check(prior, 0)).toEqual(first);
        expect(await verify(b, { dismissed: true }, 0)).toEqual(other);
      }
      await observer.query(`UPDATE user_settings SET onboarding_state = '{"dismissed":"false"}' WHERE user_id = $1`, [a.userId]);
      const corrupt = await snapshot(a);
      const read = await send(a);
      expect(read.statusCode).toBe(200);
      expect(read.json()).not.toHaveProperty('guideStamp');
      const failed = await send(a, payload);
      expect(failed.statusCode).toBe(409);
      expect(failed.json()).toEqual({ code: 'guide_state_invalid' });
      expect(await snapshot(a)).toEqual(corrupt);
      expect(await verify(b, { dismissed: true }, 0)).toEqual(other);
      expect(wiki.requests()).toBe(0);
    });

    it('retains mode and permission denials for mixed legacy saves', async () => {
      const { a, check, wiki } = await reader(prior);
      const before = await check(prior, 0);
      const mixed = { selectedSpaces: ['DENIED'], onboardingState: graduation };
      expect((await send(a, { ...mixed, clientInferenceEnabled: true })).statusCode).toBe(422);
      expect((await send(a, mixed)).statusCode).toBe(enabled ? 403 : 422);
      expect(await check(prior, 0, enabled ? 1 : 0)).toEqual(before);
      if (enabled) {
        expect(wiki.probes()).toBe(1);
        const unconfigured = await user({}, enabled);
        expect((await send(unconfigured, mixed)).statusCode).toBe(400);
        await verify(unconfigured, {}, 0);
      }
    });
  });
}

it('holds the first COMMIT: old pair visible, opposite queued behind its row lock', async () => {
  const a = await user();
  let second!: Promise<Response>;
  const first = await blocked('commit', () => send(a, choice(a, 1, true)), async pid => {
    second = send(a, choice(a, 2, false));
    await waitWhilePending(second, 'second choice behind first', async () => {
      const result = await observer.query(`SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
        AND query LIKE '%user_settings%'`, [pid]);
      return result.rowCount === 1;
    });
    await verify(a, {}, 0);
  });
  receipt(first, { userId: a.userId, dismissed: true, stamp: { ...initial, order: 1 }, outcome: 'applied' });
  const stamp = { ...initial, order: 2 };
  receipt(await second, { userId: a.userId, dismissed: false, stamp, outcome: 'applied' });
  await verify(a, { dismissed: false, guideStamp: stamp }, 2);
});

it('a milestone queued behind a completion cannot replace the committed pair or first timestamp', async () => {
  const a = await user();
  let flag!: Promise<Response>;
  const saved = await blocked('commit', () => send(a, completion(a, initial)), async pid => {
    flag = send(a, { onboardingState: { pageCreatedOrEdited: true } });
    await waitWhilePending(flag, 'milestone waiting for graduation', async () => {
      // ON CONFLICT may already wait on the uncommitted tuple during
      // ensure, before the milestone's sparse UPDATE reaches PostgreSQL.
      const waiters = await observer.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND $1 = ANY(pg_blocking_pids(pid))
          AND (query LIKE 'INSERT INTO user_settings%' OR query LIKE 'UPDATE user_settings%')`, [pid]);
      return waiters.rowCount === 1;
    });
    await verify(a, {}, 0);
  });
  const stamp = { ...initial, automatic: true };
  receipt(saved, { userId: a.userId, outcome: 'completion', completion: 'recorded', hide: 'applied', dismissed: true, stamp });
  expect((await flag).json()).toEqual(legacySuccess);
  await verify(a, { ...graduation, guideStamp: stamp, pageCreatedOrEdited: true }, 2);
});

it('a pending reopen still wins after the first completion hides', async () => {
  const a = await user();
  const pending = await blocked('insert', () => send(a, choice(a, 1, false)), async () => {
    const stamp = { ...initial, automatic: true };
    receipt(await send(a, completion(a, initial)), {
      userId: a.userId, outcome: 'completion', completion: 'recorded', hide: 'applied', dismissed: true, stamp,
    });
    await verify(a, { ...graduation, guideStamp: stamp }, 1);
  });
  const stamp = { ...initial, order: 1 };
  receipt(pending, { userId: a.userId, outcome: 'applied', dismissed: false, stamp });
  await verify(a, { dismissed: false, guideStamp: stamp, completedAt }, 2);
});

it('a delayed earned patch survives concurrent milestones, an ordered reopen and a legacy epoch change', async () => {
  const a = await user();
  const earned = completion(a, initial, { firstAiQueryMade: true });
  const result = await blocked('insert', () => send(a, earned), async () => {
    await Promise.all([legacy(a, { shortcutsModalViewed: true }), legacy(a, { pageCreatedOrEdited: true })]);
    const flags = { shortcutsModalViewed: true, pageCreatedOrEdited: true };
    await verify(a, flags, 2);
    const stamp = { ...initial, order: 1 };
    receipt(await send(a, choice(a, 1, false)), { userId: a.userId, outcome: 'applied', dismissed: false, stamp });
    await verify(a, { ...flags, dismissed: false, guideStamp: stamp }, 3);
    await legacy(a, { dismissed: false });
    await verify(a, { ...flags, dismissed: false, guideStamp: reopened }, 4);
  });
  const pair = { userId: a.userId, outcome: 'completion', hide: 'skipped', dismissed: false, stamp: reopened };
  receipt(result, { ...pair, completion: 'recorded' });
  const state = { firstAiQueryMade: true, shortcutsModalViewed: true, pageCreatedOrEdited: true,
    dismissed: false, guideStamp: reopened, completedAt };
  const before = await verify(a, state, 5);
  receipt(await send(a, earned), { ...pair, completion: 'already_present' });
  expect(await verify(a, state, 5)).toEqual(before);
  await legacy(a, { firstAiQueryMade: false, completedAt: null });
  await verify(a, { ...state, firstAiQueryMade: false }, 6);
});

it('same-epoch stale graduation keeps a reopened guide visible and records the first time only', async () => {
  const a = await user();
  const stamp = { ...initial, order: 1 };
  const result = await blocked('insert', () => send(a, completion(a, initial)), async () => {
    receipt(await send(a, choice(a, 1, false)), { userId: a.userId, outcome: 'applied', dismissed: false, stamp });
    await verify(a, { dismissed: false, guideStamp: stamp }, 1);
  });
  receipt(result, { userId: a.userId, outcome: 'completion', completion: 'recorded', hide: 'skipped', dismissed: false, stamp });
  await verify(a, { dismissed: false, completedAt, guideStamp: stamp }, 2);
  receipt(await send(a, completion(a, stamp, { shortcutsModalViewed: true, completedAt: '2030-01-01T00:00:00Z' })), {
    userId: a.userId, outcome: 'completion', completion: 'already_present', hide: 'skipped', dismissed: false, stamp,
  });
  await verify(a, { dismissed: false, completedAt, shortcutsModalViewed: true, guideStamp: stamp }, 3);
});

it('drops a committed response, retries concurrently and after app restart, then fences all old retries', async () => {
  const a = await user(null);
  const payload = choice(a, 4, true);
  const stamp = { ...initial, order: 4 };
  const pair = { userId: a.userId, dismissed: true, stamp };
  const state = { dismissed: true, guideStamp: stamp };
  // No response body reaches the caller. A different connection proves commit.
  await delayed(a, payload, async () => {
    const committed = await verify(a, state, 1);
    expect(committed.audits).toEqual([{ action: 'SETTINGS_CHANGED', metadata: { changedFields: ['onboardingState'] } }]);
    const retries = await Promise.all([send(a, payload), send(a, payload)]);
    for (const reply of retries) receipt(reply, { ...pair, outcome: 'retry' });
    expect(await verify(a, state, 1)).toEqual(committed);
  });
  const before = await snapshot(a);
  await app.close();
  await closePool();
  await start();
  receipt(await send(a, payload), { ...pair, outcome: 'retry' });
  receipt(await send(a, choice(a, 4, false)), { ...pair, outcome: 'conflict' });
  expect(await verify(a, state, 1)).toEqual(before);
  const next = { ...initial, order: 5 };
  const open = { userId: a.userId, dismissed: false, stamp: next };
  receipt(await send(a, choice(a, 5, false)), { ...open, outcome: 'applied' });
  const final = await verify(a, { dismissed: false, guideStamp: next }, 2);
  for (const reply of await Promise.all([send(a, payload), send(a, payload)])) {
    receipt(reply, { ...open, outcome: 'superseded' });
  }
  expect(await verify(a, { dismissed: false, guideStamp: next }, 2)).toEqual(final);
});

it('two identical in-flight choices have one effect', async () => {
  const a = await user();
  const payload = choice(a, 1, false);
  const pair = { userId: a.userId, dismissed: false, stamp: { ...initial, order: 1 } };
  const retry = await blocked('insert', () => send(a, payload), async () => {
    receipt(await send(a, payload), { ...pair, outcome: 'applied' });
    await verify(a, { dismissed: false, guideStamp: pair.stamp }, 1);
  });
  receipt(retry, { ...pair, outcome: 'retry' });
  await verify(a, { dismissed: false, guideStamp: pair.stamp }, 1);
});

it('loses the genuine PostgreSQL COMMIT acknowledgment, not the write; unchanged retry recovers it', async () => {
  const a = await user();
  const payload = choice(a, 1, true);
  const lost = await withPostgresWireFault({
    kind: 'lose-commit-acknowledgment', onConnectionCarrying: 'RETURNING onboarding_state',
  }, async () => {
    const res = await send(a, payload);
    expect(res.statusCode).toBe(500);
    expect(res.json()).not.toHaveProperty('outcome');
  });
  expect(lost).toBe(true);
  const stamp = { ...initial, order: 1 };
  const before = await verify(a, { dismissed: true, guideStamp: stamp }, 0);
  receipt(await send(a, payload), { userId: a.userId, dismissed: true, stamp, outcome: 'retry' });
  expect(await verify(a, { dismissed: true, guideStamp: stamp }, 0)).toEqual(before);
});

it.each(['legacy', 'ordered'])('%s INSERT fails inside PostgreSQL; no row or audit before independent retry', async kind => {
  const a = await user(null);
  const ordered = kind === 'ordered';
  const payload = ordered ? choice(a, 1, true) : { onboardingState: { dismissed: true } };
  const before = await snapshot(a);
  expect(before.settings).toBeNull();
  await trigger('insert', `RAISE EXCEPTION 'guide insert failed';`);
  const failed = await send(a, payload);
  expect(failed.statusCode).toBe(500);
  expect(failed.json()).not.toHaveProperty('outcome');
  expect((await observer.query('SELECT is_called, last_value FROM guide_calls')).rows)
    .toEqual([{ is_called: true, last_value: '1' }]);
  expect(await snapshot(a)).toEqual(before);
  const stamp = ordered ? { ...initial, order: 1 } : reopened;
  const success = await send(a, payload);
  if (ordered) receipt(success, { userId: a.userId, dismissed: true, stamp, outcome: 'applied' });
  else expect(success.json()).toEqual(legacySuccess);
  await verify(a, { dismissed: true, guideStamp: stamp }, 1);
});

it.each([
  ['zero affected rows', 'update', 'RETURN NULL;'],
  ['failed UPDATE', 'update', `RAISE EXCEPTION 'write refused';`],
  ['wrong RETURNING pair', 'update', `NEW.onboarding_state = jsonb_set(NEW.onboarding_state, '{dismissed}', 'false');`],
  ['deferred failure', 'commit', `RAISE EXCEPTION 'commit refused';`],
] as const)('%s is not a confirmation', async (_name, when, body) => {
  const a = await user({ shortcutsModalViewed: true });
  const before = await snapshot(a);
  await trigger(when, body);
  const failed = await send(a, choice(a, 1, true));
  expect(failed.statusCode).toBe(500);
  expect(failed.json()).not.toHaveProperty('outcome');
  expect((await observer.query('SELECT is_called FROM guide_calls')).rows).toEqual([{ is_called: true }]);
  expect(await verify(a, { shortcutsModalViewed: true }, 0)).toEqual(before);
});

it('rolls back row creation and mixed sibling settings on a failed update', async () => {
  const a = await user(null);
  await trigger('update', `RAISE EXCEPTION 'write refused';`);
  const failed = await send(a, { theme: 'paper', onboardingState: { dismissed: true } });
  expect(failed.statusCode).toBe(500);
  expect((await observer.query('SELECT is_called FROM guide_calls')).rows).toEqual([{ is_called: true }]);
  expect(await snapshot(a)).toEqual({ settings: null, audits: [], grants: [], assignments: [], revocations: [] });
  const read = await send(a);
  expect(read.json().guideStamp).toEqual({ ...initial, userId: a.userId });
  await verify(a, {}, 0);
});

it('GET ensures then rereads the winning row rather than stamping guessed defaults', async () => {
  const a = await user(null);
  const stamp = { ...initial, order: 1 };
  const read = await blocked('insert', () => send(a), async () => {
    receipt(await send(a, choice(a, 1, true)), { userId: a.userId, outcome: 'applied', dismissed: true, stamp });
    await verify(a, { dismissed: true, guideStamp: stamp }, 1);
  });
  expect(read.json().guideStamp).toEqual({ userId: a.userId, ...stamp });
  expect(read.json().onboardingState.dismissed).toBe(true);
});

it('warm deletion is a legacy no-op only; neither GET nor ordered PUT claims a pair', async () => {
  const a = await user();
  await verify(a, {}, 0);
  await observer.query('DELETE FROM users WHERE id = $1', [a.userId]);
  await legacy(a, { dismissed: true });
  const res = await send(a, choice(a, 1, true));
  expect(res.statusCode).toBe(500);
  expect(res.json()).not.toHaveProperty('outcome');
  expect(await snapshot(a)).toEqual({ settings: null, audits: [], grants: [], assignments: [], revocations: [] });
  const read = await send(a);
  expect(read.statusCode).toBe(200);
  expect(read.json()).not.toHaveProperty('guideStamp');
});

it('rejects future bases and excessive gaps without creating a row; safe integer orders never wrap', async () => {
  const a = await user(null);
  for (const [payload, code] of [
    [choice(a, 1, true, 1), 'guide_future'], [choice(a, 1_000_001, true), 'guide_order_gap'],
    [completion(a, { ...initial, automatic: true }), 'guide_future'],
    [completion(a, { ...initial, order: 1 }, { firstAiQueryMade: true }), 'guide_future'],
  ] as const) {
    const refusal = await send(a, payload);
    expect(refusal.statusCode).toBe(409);
    expect(refusal.json()).toEqual({ code });
    expect(await snapshot(a)).toEqual({ settings: null, audits: [], grants: [], assignments: [], revocations: [] });
  }
  const stamp = { ...initial, order: 1_000_000 };
  receipt(await send(a, choice(a, stamp.order, true)), { userId: a.userId, dismissed: true, stamp, outcome: 'applied' });
  await verify(a, { dismissed: true, guideStamp: stamp }, 1);
  const max = { ...initial, order: Number.MAX_SAFE_INTEGER };
  const b = await user({ dismissed: true, guideStamp: { ...max, order: max.order - 1 } });
  receipt(await send(b, choice(b, max.order, false)), { userId: b.userId, dismissed: false, stamp: max, outcome: 'applied' });
  const before = await verify(b, { dismissed: false, guideStamp: max }, 1);
  expect((await send(b, choice(b, max.order + 1, true))).statusCode).toBe(400);
  expect(await verify(b, { dismissed: false, guideStamp: max }, 1)).toEqual(before);
});

it('requires a live bearer and binds both action kinds to the exact account, not the refresh winner', async () => {
  const a = await user();
  const b = await user({ dismissed: true });
  const first = await snapshot(a);
  const second = await snapshot(b);
  const payload = choice(a, 1, true);
  expect((await app.inject({ method: 'PUT', url, payload })).statusCode).toBe(401);
  const disabled = await user();
  await observer.query('UPDATE users SET deactivated_at = NOW() WHERE id = $1', [disabled.userId]);
  expect((await send(disabled, choice(disabled, 1, true))).statusCode).toBe(401);
  expect((await snapshot(disabled)).settings?.onboarding_state).toEqual({});
  for (const unchanged of [payload, completion(a, initial)]) {
    const denied = await send(b, unchanged);
    expect(denied.statusCode).toBe(409);
    expect(denied.json()).toEqual({ code: 'guide_account_mismatch' });
    expect(await verify(a, {}, 0)).toEqual(first);
    expect(await verify(b, { dismissed: true }, 0)).toEqual(second);
  }
  const stamp = { ...initial, order: 1 };
  receipt(await send(a, payload), { userId: a.userId, dismissed: true, stamp, outcome: 'applied' });
  receipt(await send(b, choice(b, 1, false)), { userId: b.userId, dismissed: false, stamp, outcome: 'applied' });
  await verify(a, { dismissed: true, guideStamp: stamp }, 1);
  await verify(b, { dismissed: false, guideStamp: stamp }, 1);
});

it('forbidden overlap: an unaware writer merged false over automatic true; no invented authority or repair', async () => {
  const a = await user();
  await legacy(a, graduation);
  const stamp = { ...initial, automatic: true };
  await verify(a, { ...graduation, guideStamp: stamp }, 1);
  await observer.query(`UPDATE user_settings SET onboarding_state = onboarding_state || '{"dismissed":false}'::jsonb
    WHERE user_id = $1`, [a.userId]);
  const before = await snapshot(a);
  expect(before.settings?.onboarding_state).toEqual({ dismissed: false, completedAt, guideStamp: stamp });
  const read = await send(a);
  expect(read.json()).not.toHaveProperty('guideStamp');
  expect(read.json().onboardingState).not.toHaveProperty('guideStamp');
  for (const payload of [choice(a, 1, true), completion(a, initial), { onboardingState: { dismissed: true } }]) {
    const result = await send(a, payload);
    expect(result.statusCode).toBe(409);
    expect(result.json()).toEqual({ code: 'guide_state_invalid' });
    expect(await snapshot(a)).toEqual(before);
  }
});

it.each([
  { guideStamp: initial }, { dismissed: 'false' }, { dismissed: false, guideStamp: null },
  { dismissed: false, guideStamp: { ...initial, order: -1 } },
  { dismissed: true, guideStamp: { ...initial, automatic: true } },
  { dismissed: true, completedAt: 'yesterday', guideStamp: { ...initial, automatic: true } },
])('malformed storage %j has no authority but unrelated saves remain available', async state => {
  const a = await user(state);
  const before = await snapshot(a);
  expect((await send(a)).json()).not.toHaveProperty('guideStamp');
  expect((await send(a, choice(a, 1, true))).json()).toEqual({ code: 'guide_state_invalid' });
  expect(await snapshot(a)).toEqual(before);
  expect((await send(a, { theme: 'paper' })).statusCode).toBe(200);
  expect((await snapshot(a)).settings).toMatchObject({ theme: 'paper', onboarding_state: state });
  const read = await send(a);
  expect(read.json().theme).toBe('paper');
  expect(read.json()).not.toHaveProperty('guideStamp');
});

it('a delayed hidden GET is older than the confirmed reopen', async () => {
  const a = await user({ dismissed: true });
  const stamp = { ...initial, order: 1 };
  const stale = await delayed(a, undefined, async () => {
    receipt(await send(a, choice(a, 1, false)), { userId: a.userId, outcome: 'applied', dismissed: false, stamp });
    await verify(a, { dismissed: false, guideStamp: stamp }, 1);
  });
  expect(stale.json().onboardingState.dismissed).toBe(true);
  expect(stale.json().guideStamp).toEqual({ userId: a.userId, ...initial });
  await verify(a, { dismissed: false, guideStamp: stamp }, 1);
});

it('records a hidden first completion without advancing the stamp, even across later unrelated settings', async () => {
  const a = await user({ dismissed: true });
  receipt(await send(a, completion(a, initial)), {
    userId: a.userId, outcome: 'completion', completion: 'recorded', hide: 'skipped', dismissed: true, stamp: initial,
  });
  await verify(a, graduation, 1);
  const credentials = { confluencePat: randomUUID(), confluenceUrl: 'https://wiki.example.invalid' };
  onTestFinished(() => { removeAllowedBaseUrlSilent(credentials.confluenceUrl); });
  const save = await send(a, { ...credentials, confluencePatPromptDismissed: true, theme: 'paper',
    customPrompts: { generate: 'keep' }, confluenceEnabled: false });
  expect(save.json()).toEqual(legacySuccess);
  const before = await verify(a, graduation, 2);
  expect(before.settings?.confluence_pat).toBeTruthy();
  expect(before.settings?.confluence_pat).not.toBe(credentials.confluencePat);
  const stamp = { ...initial, order: 1 };
  receipt(await send(a, choice(a, 1, false)), { userId: a.userId, outcome: 'applied', dismissed: false, stamp });
  const open = { completedAt, dismissed: false, guideStamp: stamp };
  const after = await verify(a, open, 3);
  expect(after.settings).toEqual({ ...before.settings, onboarding_state: open, updated_at: after.settings?.updated_at });
  const read = await send(a);
  expect(read.json()).toMatchObject({ confluencePatPromptDismissed: true, hasConfluencePat: true,
    confluenceEnabled: false, confluenceConnected: true, theme: 'paper', customPrompts: { generate: 'keep' } });
  expect(read.body).not.toContain(credentials.confluencePat);
  expect((await send(a, { confluenceEnabled: true })).json()).toEqual(legacySuccess);
  await verify(a, open, 4);
});

// Two private origins let the public guard witness membership, not just set
// size. No network access is needed to check either origin.
const oldUrl = 'https://10.0.0.11:8443';
const newUrl = 'https://10.0.0.12:8443';
const mixed = {
  selectedSpaces: [], confluenceUrl: newUrl, theme: 'paper', confluencePatPromptDismissed: true,
  onboardingState: { dismissed: false, pageCreatedOrEdited: true },
};

async function withGrant(state: Json) {
  const a = await user(state);
  await observer.query(`INSERT INTO roles (name, display_name, permissions) VALUES ('editor','Editor','{read,edit}');
    INSERT INTO spaces (space_key, space_name) VALUES ('ENG','Engineering')`);
  await observer.query(`INSERT INTO space_role_assignments (space_key,principal_type,principal_id,role_id)
    SELECT 'ENG','user',$1,id FROM roles WHERE name = 'editor'`, [a.userId]);
  await observer.query('UPDATE user_settings SET confluence_url = $1 WHERE user_id = $2', [oldUrl, a.userId]);
  addAllowedBaseUrlSilent(oldUrl);
  const keys = [`rbac:spaces:${a.userId}`, `kb:${a.userId}:pages:tree`, `kb:${a.userId}:spaces:list`,
    `kb:${a.userId}:other:key`, `kb-cache-generation:pages:user:${a.userId}`];
  onTestFinished(async () => {
    removeAllowedBaseUrlSilent(oldUrl);
    removeAllowedBaseUrlSilent(newUrl);
    await app.redis.del(keys);
  });
  for (const key of keys) await app.redis.set(key, '1');
  const before = await snapshot(a);
  expect(before.grants).toEqual(['ENG']);
  expect(before.settings?.confluence_url).toBe(oldUrl);
  expect(() => validateUrl(oldUrl)).not.toThrow();
  expect(() => validateUrl(newUrl)).toThrow(SsrfError);
  return { a, keys, before };
}

it.each(['corrupt', 'exhausted', 'read error', 'tagged sibling'])(
  'mixed preflight: %s preserves editor grant, both origins, caches, settings and audit', async fault => {
    const state = fault === 'corrupt' ? { ...graduation, dismissed: false, guideStamp: { ...initial, automatic: true } }
      : fault === 'exhausted' ? { dismissed: false, guideStamp: { ...initial, epoch: Number.MAX_SAFE_INTEGER } } : {};
    const { a, keys, before } = await withGrant(state);
    if (fault === 'read error') {
      const fired = await withPostgresWireFault({
        kind: 'cut-before-statement', containing: 'SELECT onboarding_state,',
      }, async () => {
        const failed = await send(a, mixed);
        expect(failed.statusCode).toBe(500);
        expect(failed.json()).not.toHaveProperty('outcome');
      });
      expect(fired).toBe(true);
    } else if (fault === 'tagged sibling') {
      const failed = await send(a, { ...mixed, confluencePat: null, ...choice(a, 1, false) });
      expect(failed.statusCode).toBe(400);
    } else {
      for (const payload of [
        mixed,
        { selectedSpaces: [], onboardingState: { dismissed: false } },
        { confluenceUrl: newUrl, onboardingState: { dismissed: false } },
        { confluencePat: null, onboardingState: { dismissed: false } },
        { confluencePatPromptDismissed: true, onboardingState: { dismissed: false, completedAt } },
        ...(fault === 'corrupt' ? [{ selectedSpaces: [], onboardingState: { completedAt } }] : []),
      ]) {
        const failed = await send(a, payload);
        expect(failed.statusCode).toBe(409);
        expect(failed.json()).toEqual({ code: fault === 'corrupt' ? 'guide_state_invalid' : 'guide_epoch_exhausted' });
      }
    }
    expect(await snapshot(a)).toEqual(before);
    expect(await app.redis.mGet(keys)).toEqual(keys.map(() => '1'));
    expect(() => validateUrl(oldUrl)).not.toThrow();
    expect(() => validateUrl(newUrl)).toThrow(SsrfError);
    const read = await send(a);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ selectedSpaces: ['ENG'], confluenceUrl: oldUrl });
    if (fault === 'corrupt') expect(read.json()).not.toHaveProperty('guideStamp');
    else await verify(a, state, 0);
  },
);

it('a valid mixed legacy save changes grants, both origins, caches and settings and fences an ordered retry', async () => {
  const { a, keys } = await withGrant({});
  const payload = choice(a, 1, true);
  const stamp = { ...initial, order: 1 };
  receipt(await send(a, payload), { userId: a.userId, outcome: 'applied', dismissed: true, stamp });
  await verify(a, { dismissed: true, guideStamp: stamp }, 1);
  expect((await send(a, mixed)).json()).toEqual(legacySuccess);
  const state = { ...mixed.onboardingState, guideStamp: reopened };
  const saved = await verify(a, state, 2);
  expect(saved.grants).toEqual([]);
  expect(saved.settings).toMatchObject({ confluence_url: newUrl, theme: 'paper' });
  expect(saved.settings?.confluence_pat_prompt_dismissed_at).toBeTruthy();
  const values = await app.redis.mGet(keys);
  expect(values.slice(0, 4)).toEqual([null, null, null, null]);
  expect(Number(values[4])).toBeGreaterThan(1);
  expect(() => validateUrl(oldUrl)).toThrow(SsrfError);
  expect(() => validateUrl(newUrl)).not.toThrow();
  receipt(await send(a, payload), { userId: a.userId, outcome: 'superseded', dismissed: false, stamp: reopened });
  expect(await verify(a, state, 2)).toEqual(saved);
});

it.each([0, Number.MAX_SAFE_INTEGER - 1])('recomputes mixed legacy save under lock after epoch %s advances', async epoch => {
  const a = await user({ dismissed: false, guideStamp: { ...initial, epoch } });
  const pending = { theme: 'paper', onboardingState: { dismissed: false, firstAiQueryMade: true } };
  const intervening = { dismissed: true, shortcutsModalViewed: true, guideStamp: { ...initial, epoch: epoch + 1 } };
  const res = await blocked('insert', () => send(a, pending), async () => {
    await legacy(a, { dismissed: true, shortcutsModalViewed: true });
    await verify(a, intervening, 1);
  });
  if (epoch === 0) {
    expect(res.json()).toEqual(legacySuccess);
    const saved = await verify(a, { ...intervening, ...pending.onboardingState, guideStamp: { ...initial, epoch: 2 } }, 2);
    expect(saved.settings?.theme).toBe('paper');
  } else {
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ code: 'guide_epoch_exhausted' });
    const saved = await verify(a, intervening, 1);
    expect(saved.settings?.theme).not.toBe('paper');
  }
});

it('preserves standalone, missing credential, PAT visibility and admin denials on mixed writes', async () => {
  const a = await user({}, false);
  const payload = { selectedSpaces: ['DENIED'], onboardingState: { dismissed: true } };
  expect((await send(a, payload)).statusCode).toBe(422);
  await verify(a, {}, 0);
  expect((await send(a, { confluenceEnabled: true })).json()).toEqual(legacySuccess);
  expect((await send(a, payload)).statusCode).toBe(400);
  await verify(a, {}, 1);
  const { confluenceUrl, probes } = await wikiFixture();
  expect((await send(a, { confluenceUrl, confluencePat: randomUUID() })).json()).toEqual(legacySuccess);
  const before = await verify(a, {}, 2);
  const forbidden = await send(a, payload);
  expect(probes()).toBe(1);
  expect(forbidden.statusCode).toBe(403);
  expect(forbidden.json().message).toContain('not visible');
  expect((await send(a, { ...payload, clientInferenceEnabled: true })).statusCode).toBe(422);
  expect(await verify(a, {}, 2)).toEqual(before);
});
