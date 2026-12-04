/**
 * #2134: the real backend entrypoint, signalled with SIGTERM while a browser
 * holds a presence stream open.
 *
 * Spawns `src/index.ts` against the test PostgreSQL/Redis, waits for its IPC
 * readiness notification (sent after the SIGTERM handler is installed, which
 * happens only once worker startup finished), opens a presence stream over a
 * real socket, then signals. Before the fix `app.close()` waited for that
 * stream until `SHUTDOWN_TIMEOUT_MS` fired and the process exited 1, without
 * the pool and telemetry steps.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from 'redis';
import { afterEach, describe, expect, it } from 'vitest';
import { isDbAvailable, setupTestDb, truncateAllTables } from './test-db-helper.js';
import { isRedisAvailable } from './test-redis-helper.js';
import { query } from './core/db/postgres.js';
import { generateAccessToken } from './core/plugins/auth.js';

const canRun = (await isDbAvailable()) && (await isRedisAvailable());
const backendDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Short deadline inside the child so the red run (the stream holds close())
// fails in seconds. A healthy shutdown never comes near it.
const CHILD_SHUTDOWN_TIMEOUT_MS = 8_000;

// The real entrypoint starts BullMQ workers and schedulers. The child uses this
// worker's own Redis database (REDIS_URL, already rewritten to the slot the
// test setup allocated and owns); no other database is touched. Only the keys
// the child created are removed afterwards, and only once it became ready.
const childRedisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

async function redisKeys(): Promise<Set<string>> {
  const redis = createClient({ url: childRedisUrl });
  redis.on('error', () => undefined);
  await redis.connect();
  try {
    const keys = new Set<string>();
    for await (const batch of redis.scanIterator({ COUNT: 500 })) {
      for (const key of batch) keys.add(key);
    }
    return keys;
  } finally {
    await redis.quit();
  }
}

async function deleteKeysCreatedSince(before: Set<string>): Promise<void> {
  const redis = createClient({ url: childRedisUrl });
  redis.on('error', () => undefined);
  await redis.connect();
  try {
    const created: string[] = [];
    for await (const batch of redis.scanIterator({ COUNT: 500 })) {
      for (const key of batch) if (!before.has(key)) created.push(key);
    }
    if (created.length > 0) await redis.del(created);
  } finally {
    await redis.quit();
  }
}

interface ReadyMessage {
  type: 'shutdown-handlers-ready';
  port: number;
}

function isReady(message: unknown): message is ReadyMessage {
  return typeof message === 'object' && message !== null
    && 'type' in message && message.type === 'shutdown-handlers-ready';
}

describe.skipIf(!canRun)('real process: SIGTERM with an open presence stream (#2134)', () => {
  let child: ChildProcess | null = null;
  let keysBefore: Set<string> | null = null;
  let childReady = false;

  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
    child = null;
    if (childReady && keysBefore) await deleteKeysCreatedSince(keysBefore);
    childReady = false;
    keysBefore = null;
  });

  it('ends the stream cleanly and exits 0 after every shutdown step', async () => {
    await setupTestDb();
    await truncateAllTables();
    const user = await query<{ id: string }>(
      `INSERT INTO users (username, password_hash, role)
       VALUES ('sigterm_reader', 'fakehash', 'user') RETURNING id`,
    );
    const userId = user.rows[0]!.id;
    await query('INSERT INTO user_settings (user_id) VALUES ($1)', [userId]);
    const page = await query<{ id: number }>(
      `INSERT INTO pages (
          confluence_id, space_key, title, body_storage, body_html, body_text,
          version, source, visibility, last_synced
       ) VALUES ('cf-sigterm', 'SIGT', 'Test', '<p></p>', '<p></p>', '', 1, 'confluence', 'shared', NOW())
       RETURNING id`,
    );
    await query(
      `INSERT INTO roles (name, display_name, is_system, permissions)
       VALUES ('sigterm_test_reader', 'Sigterm Test Reader', FALSE, ARRAY['read'])
       ON CONFLICT (name) DO NOTHING`,
    );
    const role = await query<{ id: number }>("SELECT id FROM roles WHERE name = 'sigterm_test_reader'");
    await query(
      `INSERT INTO space_role_assignments (space_key, principal_type, principal_id, role_id)
       VALUES ('SIGT', 'user', $1, $2)`,
      [userId, role.rows[0]!.id],
    );
    const token = await generateAccessToken({ sub: userId, username: 'sigterm_reader', role: 'user' });

    keysBefore = await redisKeys();
    const spawned = fork(resolve(backendDir, 'src/index.ts'), [], {
      cwd: backendDir,
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        BACKEND_PORT: '0',
        SHUTDOWN_TIMEOUT_MS: String(CHILD_SHUTDOWN_TIMEOUT_MS),
      },
    });
    child = spawned;
    let output = '';
    spawned.stdout!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    spawned.stderr!.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
      spawned.once('exit', (code, signal) => done({ code, signal }));
    });

    // Readiness: handlers installed, listening. A child that dies first fails here with its output.
    const ready = await Promise.race([
      new Promise<ReadyMessage>((done) => {
        spawned.on('message', (message) => { if (isReady(message)) done(message); });
      }),
      exited.then(({ code, signal }) => {
        throw new Error(`child exited before it was ready (code ${code}, signal ${signal}):\n${output}`);
      }),
    ]);

    childReady = true;
    const res = await fetch(`http://127.0.0.1:${ready.port}/api/pages/${page.rows[0]!.id}/presence`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    // An open stream: the initial snapshot frame has arrived.
    while (!text.includes('\n\n')) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`stream ended before its first frame:\n${output}`);
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain('event: presence');

    const startedAt = performance.now();
    spawned.kill('SIGTERM');

    // Clean end of stream: the read resolves `done`; a reset socket rejects.
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
    const { code, signal } = await exited;
    const elapsedMs = Math.round(performance.now() - startedAt);
    console.warn(`#2134 real-process shutdown: exit code ${code}, ${elapsedMs} ms from SIGTERM to exit`);

    expect(signal).toBeNull();
    expect(code).toBe(0);
    expect(output).not.toContain('Graceful shutdown timed out');
    expect(output).not.toContain('Shutdown step failed');
  }, 60_000);
});
