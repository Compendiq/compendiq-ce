import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { get, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, pipeline, type Readable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import Fastify from 'fastify';
import { createClient, type RedisClientType } from 'redis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildApp } from '../../app.js';
import { getPool, query } from '../../core/db/postgres.js';
import { createBackupExportTicket } from '../../core/services/backup-export-ticket.js';
import { BackupDumpError, BackupLockError, createEncryptedBackupStream } from '../../core/services/backup-service.js';
import type * as BackupService from '../../core/services/backup-service.js';
import { setRedisClient } from '../../core/services/redis-cache.js';
import { logger } from '../../core/utils/logger.js';
import { isDbAvailable, setupTestDb } from '../../test-db-helper.js';
import { isRedisAvailable } from '../../test-redis-helper.js';
import { backupDownloadRoutes } from './backup-download.js';

vi.mock('../../core/services/backup-service.js', async (importOriginal) => ({
  ...await importOriginal<typeof BackupService>(),
  createEncryptedBackupStream: vi.fn(),
}));
const actual = await vi.importActual<typeof BackupService>(
  '../../core/services/backup-service.js',
);
const factory = vi.mocked(createEncryptedBackupStream);
const available = await isDbAvailable() && await isRedisAvailable();
const STDERR = 'synthetic-stderr-credential-2004';

function controlledDump() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = new EventEmitter();
  function exit(code: number | null) {
    stderr.end(STDERR);
    stdout.end();
    setImmediate(() => child.emit('close', code, code === null ? 'SIGTERM' : null));
  }
  const kill = vi.fn(() => { exit(null); return true; });
  const process = Object.assign(child, { stdout, stderr, kill }) as unknown as ChildProcess;
  return { stdout, exit, kill, spawnFn: (() => process) as typeof spawn };
}

function fixtureStream(ready: Promise<void> = Promise.resolve()) {
  return { stream: new PassThrough(), filename: 'backup.enc', ready, release: vi.fn(async () => {}) };
}

interface ResponseHooks {
  onRequest?: (response: ServerResponse) => void;
  afterHandlerStarts?: (response: ServerResponse) => void;
}

async function routeApp(hooks: ResponseHooks = {}) {
  const app = Fastify();
  app.setErrorHandler((_err, _request, reply) => {
    reply.code(500).send({ statusCode: 500, message: 'instance handler' });
  });
  if (hooks.onRequest) {
    app.addHook('onRequest', async (_request, reply) => hooks.onRequest!(reply.raw));
  }
  if (hooks.afterHandlerStarts) {
    app.addHook('preHandler', (_request, reply, done) => {
      done(); // The route is now suspended on its first Redis await.
      hooks.afterHandlerStarts!(reply.raw);
    });
  }
  await app.register(backupDownloadRoutes, { prefix: '/api' });
  onTestFinished(() => app.close());
  return app;
}

describe.skipIf(!available)('ticketed backup downloads', () => {
  let redis: RedisClientType;
  let userId: string;
  let ticket: string;
  let url: string;
  let attachmentsRoot: string;

  beforeAll(async () => {
    await setupTestDb();
    redis = createClient({ url: process.env.REDIS_URL }) as RedisClientType;
    await redis.connect();
    setRedisClient(redis);
  });
  afterAll(async () => {
    setRedisClient(null);
    await redis?.quit();
  });
  beforeEach(async () => {
    const user = await query<{ id: string }>(
      `INSERT INTO users (username, display_name, password_hash, role)
       VALUES ($1, 'Backup Admin', 'x', 'admin') RETURNING id`, [randomUUID()],
    );
    userId = user.rows[0]!.id;
    ticket = await createBackupExportTicket({ userId, secret: { kind: 'passphrase', passphrase: 'test export passphrase' } });
    url = `/api/backup/download/${ticket}`;
    attachmentsRoot = await mkdtemp(path.join(os.tmpdir(), 'backup-download-'));
    factory.mockReset();
  });
  afterEach(async () => {
    await rm(attachmentsRoot, { recursive: true, force: true });
    await redis.del(`backup:export-ticket:${ticket}`);
    await query('DELETE FROM audit_log WHERE user_id = $1', [userId]);
    await query('DELETE FROM users WHERE id = $1', [userId]);
  });

  async function audits() {
    return (await query<{ action: string; metadata: Record<string, unknown> }>(
      `SELECT action, metadata FROM audit_log WHERE user_id = $1 AND resource_type = 'backup'`, [userId],
    )).rows;
  }

  async function expectOneAudit(action: string, metadata?: Record<string, unknown>) {
    await vi.waitFor(async () => {
      const rows = await audits();
      expect(rows).toEqual([{ action, metadata: expect.objectContaining(metadata ?? {}) }]);
      expect(JSON.stringify(rows)).not.toContain(STDERR);
    });
  }

  it('does not consume a ticket on HEAD or audit requests without a redeemed ticket', async () => {
    const app = await routeApp();
    const redeem = vi.spyOn(redis, 'eval');
    onTestFinished(() => redeem.mockRestore());
    expect((await app.inject({ method: 'HEAD', url })).statusCode).toBe(404);
    expect((await app.inject('/api/backup/download/not-a-ticket')).statusCode).toBe(404);
    expect(redeem).not.toHaveBeenCalled();
    expect(await redis.exists(`backup:export-ticket:${ticket}`)).toBe(1);
    const unknown = await app.inject(`/api/backup/download/${'0'.repeat(64)}`);
    expect(redeem).toHaveBeenCalledOnce();
    expect(unknown.statusCode).toBe(404);
    expect(unknown.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
    expect(factory).not.toHaveBeenCalled();
    expect(await audits()).toEqual([]);
  });

  it('streams a ticket once and audits success only after the download finishes', async () => {
    const backup = fixtureStream();
    factory.mockResolvedValueOnce(backup);
    const handoff = Promise.withResolvers<void>();
    const app = await routeApp({ onRequest: (res) => res.once('pipe', handoff.resolve) });
    const pending = app.inject({ url }).then(response => response);
    await handoff.promise;
    expect(await audits()).toEqual([]);
    backup.stream.end('encrypted-backup');
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('encrypted-backup');
    expect(response.headers).toMatchObject({
      'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="backup.enc"',
      'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    });
    expect((await app.inject(url)).statusCode).toBe(404);
    await expectOneAudit('BACKUP_EXPORTED', { filename: 'backup.enc' });
  });

  it('audits a disconnect after source end but before response finish as failed', async () => {
    const backup = fixtureStream();
    factory.mockResolvedValueOnce(backup);
    const app = await routeApp({ onRequest: (res) => {
      const end = res.end;
      res.end = function (...args: unknown[]) {
        res.emit('close');
        return Reflect.apply(end, res, args);
      } as typeof end;
    } });
    backup.stream.end('backup');
    await expect(app.inject(url)).rejects.toThrow('response destroyed before completion');
    await expectOneAudit('BACKUP_EXPORT_FAILED');
  });

  it.each([
    [new BackupLockError(), 409], [new BackupDumpError('Snapshot unavailable'), 503],
    [new Error('Unexpected setup failure'), 500],
  ] as const)('persists the creation failure before answering (%s)', async (error, status) => {
    factory.mockRejectedValueOnce(error);
    const app = await routeApp();
    const response = await app.inject(url);
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(await audits()).toEqual([{ action: 'BACKUP_EXPORT_FAILED', metadata: { error: error.message } }]);
  });

  it.each([
    { exit: 23, message: 'pg_dump exited with status 23 before producing output' },
    { exit: null, message: 'pg_dump was terminated before producing output' },
  ])('keeps stderr and cleanup errors out of a pre-output 503 ($exit)', async ({ exit, message }) => {
    const child = controlledDump();
    const cleanupError = new Error('cleanup failed');
    const logged = vi.spyOn(logger, 'error');
    onTestFinished(() => logged.mockRestore());
    factory.mockImplementationOnce(async (secret) => {
      const backup = await actual.createEncryptedBackupStream(secret, {
        attachmentsRoot, spawnFn: child.spawnFn,
        snapshotPool: {
          async connect() {
            const client = await getPool().connect();
            const release = client.release.bind(client);
            client.release = (err) => { release(err); throw cleanupError; };
            return client;
          },
        },
      });
      child.exit(exit);
      // Exercise a source which has already errored before the route sees it.
      await once(backup.stream, 'error');
      return backup;
    });
    const app = await routeApp();
    const response = await app.inject(url);
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'Service Unavailable', message, statusCode: 503 });
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.headers).toMatchObject({
      'content-type': expect.stringMatching(/^application\/json/),
      'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    });
    expect(response.body).not.toContain(STDERR);
    await expectOneAudit('BACKUP_EXPORT_FAILED', { error: message });
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith({ err: cleanupError }, 'Failed to release backup resources'));
    await nextTurn();
    expect(logged.mock.calls.filter(([, message]) => message === 'Failed to release backup resources')).toHaveLength(1);
  });

  it.each(['ready rejection', 'source error', 'premature close'])('handles %s before dump readiness', async (fault) => {
    const gate = Promise.withResolvers<void>();
    const backup = fixtureStream(gate.promise);
    factory.mockResolvedValueOnce(backup);
    const app = await routeApp();
    const pending = app.inject({ url }).then(response => response);
    await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
    if (fault === 'ready rejection') gate.reject(new Error('unexpected'));
    else backup.stream.destroy(fault === 'source error' ? new Error('source failed') : undefined);
    const response = await pending;
    expect(response.statusCode).toBe(500);
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(backup.stream.destroyed).toBe(true);
    await expectOneAudit('BACKUP_EXPORT_FAILED');
  });

  it.each(['creation', 'readiness'])('logs the original %s failure when the client disconnects', async (phase) => {
    const fault = new Error(`${phase} failed`);
    const failure = Promise.withResolvers<never>();
    const factoryCalled = Promise.withResolvers<void>();
    const logged = vi.spyOn(logger, 'error');
    onTestFinished(() => logged.mockRestore());
    factory.mockImplementationOnce(async () => {
      factoryCalled.resolve();
      return phase === 'creation' ? failure.promise : fixtureStream(failure.promise);
    });
    // Reject before the close latch fires in the same event dispatch. The route
    // gets the original failure, but the response is gone when its catch runs.
    const app = await routeApp({ onRequest: (res) => res.once('close', () => failure.reject(fault)) });
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new AbortController();
    const pending = fetch(addr + url, { signal: client.signal });
    await factoryCalled.promise;
    client.abort();
    await expect(pending).rejects.toThrow();
    await expectOneAudit('BACKUP_EXPORT_FAILED', { error: 'Download client disconnected' });
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith({ err: fault }, expect.any(String)));
  });

  it('does not start the factory when the response closes during redemption', async () => {
    const app = await routeApp({ afterHandlerStarts: (res) => res.destroy() });
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    await expect(fetch(addr + url)).rejects.toThrow();
    await expectOneAudit('BACKUP_EXPORT_FAILED');
    expect(await redis.exists(`backup:export-ticket:${ticket}`)).toBe(0);
    expect(factory).not.toHaveBeenCalled();
  });

  it.each(['during creation', 'while waiting for stdout'])('cancels a silent child on disconnect %s', async (when) => {
    const child = controlledDump();
    const created = Promise.withResolvers<BackupService.EncryptedBackupStream>();
    const handoff = Promise.withResolvers<void>();
    factory.mockImplementationOnce(async (secret) => {
      const backup = await actual.createEncryptedBackupStream(secret, { attachmentsRoot, spawnFn: child.spawnFn });
      created.resolve(backup);
      if (when === 'during creation') await handoff.promise;
      return backup;
    });
    const closed = Promise.withResolvers<void>();
    const app = await routeApp({ onRequest: (res) => res.once('close', closed.resolve) });
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const pending = fetch(addr + url, { signal: controller.signal });
    const backup = await created.promise;
    controller.abort();
    await expect(pending).rejects.toThrow();
    await closed.promise;
    handoff.resolve();
    await expectOneAudit('BACKUP_EXPORT_FAILED');
    await vi.waitFor(async () => expect(await redis.exists('worker:lock:backup')).toBe(0));
    expect(backup.stream.destroyed).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it.each(['dump failure', 'generic error', 'premature close'])('serializes a phase-B %s without attachment headers', async (fault) => {
    const child = controlledDump();
    if (fault === 'dump failure') {
      factory.mockImplementationOnce(async (secret) => {
        const backup = await actual.createEncryptedBackupStream(secret, { attachmentsRoot, spawnFn: child.spawnFn });
        // Hold encrypted bytes, not child stdout or source errors. Fastify
        // must attach to this output before we fail the real dump below.
        const held = new PassThrough();
        held.cork();
        pipeline(backup.stream, held, () => {});
        child.stdout.write('first dump byte');
        return { ...backup, stream: held };
      });
    } else {
      factory.mockResolvedValueOnce(fixtureStream());
    }
    const app = await routeApp({ onRequest: (res) => {
      // sendStream copies headers to the raw response before connecting its source.
      res.once('pipe', (source: Readable) => {
        expect(res.getHeader('content-disposition')).toMatch(/^attachment;/);
        expect(res.headersSent).toBe(false);
        if (fault === 'dump failure') child.exit(7);
        else source.destroy(fault === 'generic error' ? new Error('other stream error') : undefined);
      });
    } });
    const response = await app.inject(url);
    expect(response.headers['content-disposition']).toBeUndefined();
    expect(response.headers['content-type']).toMatch(/^application\/json/);
    expect(response.body).not.toContain(STDERR);
    if (fault === 'dump failure') {
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({
        error: 'Service Unavailable', message: 'pg_dump failed during export', statusCode: 503,
      });
      await expectOneAudit('BACKUP_EXPORT_FAILED', { error: 'pg_dump failed during export' });
    } else {
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({ statusCode: 500, message: 'instance handler' });
      await expectOneAudit('BACKUP_EXPORT_FAILED');
    }
  });

  it('aborts a committed response after a real client receives data', async () => {
    const escaped: unknown[] = [];
    const capture = (err: unknown) => { escaped.push(err); };
    process.on('uncaughtException', capture);
    process.on('unhandledRejection', capture);
    onTestFinished(() => {
      process.off('uncaughtException', capture);
      process.off('unhandledRejection', capture);
    });
    const child = controlledDump();
    factory.mockImplementationOnce(async (secret) => {
      const backup = await actual.createEncryptedBackupStream(secret, { attachmentsRoot, spawnFn: child.spawnFn });
      child.stdout.write(randomBytes(64 * 1024));
      return backup;
    });
    const app = await routeApp();
    const addr = await app.listen({ host: '127.0.0.1', port: 0 });
    const received = Promise.withResolvers<IncomingMessage>();
    get(addr + url, received.resolve).once('error', received.reject);
    const response = await received.promise;
    const closed = Promise.withResolvers<void>();
    response.once('close', closed.resolve);
    response.on('error', () => {});
    expect(response.statusCode).toBe(200);
    await once(response, 'data');
    child.exit(1);
    await closed.promise;
    expect(response.complete).toBe(false);
    await expectOneAudit('BACKUP_EXPORT_FAILED');
    await vi.waitFor(async () => expect(await redis.exists('worker:lock:backup')).toBe(0));
    await nextTurn();
    expect(escaped).toEqual([]);
  });

  it('answers a missing binary through the production serializer and releases all resources', async () => {
    const app = await buildApp();
    let childClosed = false;
    let snapshotReleased = false;
    await writeFile(path.join(attachmentsRoot, 'listed.png'), 'file');
    const spawnMissing = (_cmd: string, args: readonly string[], options: SpawnOptions) => {
      const child = spawn(path.join(attachmentsRoot, 'no-pg_dump'), args, options);
      child.once('close', () => { childClosed = true; });
      return child;
    };
    factory.mockImplementationOnce((secret) => actual.createEncryptedBackupStream(secret, {
      attachmentsRoot, spawnFn: spawnMissing as typeof spawn,
      snapshotPool: {
        async connect() {
          const client = await getPool().connect();
          const release = client.release.bind(client);
          client.release = (err) => { release(err); snapshotReleased = true; };
          return client;
        },
      },
    }));
    try {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode, response.body).toBe(503);
      expect(response.json()).toEqual({
        error: 'Service Unavailable', message: 'pg_dump could not be started (ENOENT)', statusCode: 503,
      });
      expect(response.headers['content-disposition']).toBeUndefined();
      expect(response.headers['content-type']).toMatch(/^application\/json/);
      expect(await redis.exists(`backup:export-ticket:${ticket}`)).toBe(0);
      await vi.waitFor(async () => {
        expect(await redis.exists('worker:lock:backup')).toBe(0);
        expect(snapshotReleased && childClosed).toBe(true);
        expect(await audits()).toEqual([{ action: 'BACKUP_EXPORT_FAILED', metadata: expect.objectContaining({
          error: 'pg_dump could not be started (ENOENT)',
        }) }]);
      });
    } finally {
      await app.close();
    }
  });
});
