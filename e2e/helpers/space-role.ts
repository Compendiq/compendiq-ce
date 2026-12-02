import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { Agent, request as httpRequest, type ClientRequestArgs } from 'node:http';
import { isIP } from 'node:net';
import { test as base } from '@playwright/test';
import { ciEnvironment, isLoopbackHttpOrigin } from './ci-setup';

export interface TemporarySpaceRole {
  /**
   * Assign the role once. Rejects on any failed or ambiguous outcome (no
   * response, non-201, unreadable body, an id or identity that does not match
   * the request); the assignment may still exist then, and `release()`
   * settles it.
   */
  grant(): Promise<void>;
  /**
   * Settle this fixture's assignment whatever `grant()` did. Rejects, naming
   * the space, user, role and assignment, when authority may remain.
   */
  release(): Promise<void>;
}

type AssignmentRow = { id: number; principalType: string; principalId: string; roleId: number };

type FailureKind = 'timeout' | 'connection failure' | 'unexpected status' | 'malformed response' | 'cancelled by release';

/**
 * A privileged failure. Its message is built only from allowlisted parts: the
 * action, the failure kind, the expected and actual status and the fixture's
 * non-secret identity. Response bodies, parser messages and transport errors
 * are never copied, and no raw error is attached as `cause`.
 */
class PrivilegedRequestError extends Error {
  constructor(action: string, kind: FailureKind, status?: { expected: number; actual: number }) {
    super(`${action} failed: ${kind}${status ? ` (expected HTTP ${status.expected}, got ${status.actual})` : ''}`);
  }
}

function messageOf(error: unknown): string {
  // Every error this module raises is built from allowlisted parts; anything
  // else is reduced to a fixed text rather than copied.
  return error instanceof PrivilegedRequestError || error instanceof FixtureError
    ? error.message
    : 'unexpected internal failure';
}

/** A non-transport failure of the fixture, built from allowlisted parts only. */
class FixtureError extends Error {}

/** Largest privileged response body read; anything larger is a malformed response. */
const MAX_RESPONSE_BYTES = 1024 * 1024;

function isLoopbackAddress(address: string): boolean {
  const v4 = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
  return (isIP(v4) === 4 && v4.startsWith('127.')) || address === '::1';
}

/**
 * Name resolution for privileged requests: every address a hostname resolves
 * to must be loopback, so a `localhost` entry pointing elsewhere is refused
 * instead of followed. (Node connects to IP literals without calling it.)
 */
export const loopbackOnlyLookup: NonNullable<ClientRequestArgs['lookup']> = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, '', 0);
    if (addresses.length === 0 || !addresses.every(({ address }) => isLoopbackAddress(address))) {
      return callback(Object.assign(new Error('non-loopback resolution'), { code: 'ENOTLOOPBACK' }), '', 0);
    }
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

class DeadlineExceeded extends Error {}

/**
 * Privileged HTTP for this fixture only. Kept off Playwright's recorder (no
 * `APIRequestContext`, `request` fixture or page, whose requests, bodies,
 * headers and cookies traces record) and off every process-wide route: a
 * dedicated `http.Agent` without proxy configuration, not the global `fetch`
 * dispatcher or `http.globalAgent`, which Node's environment-proxy mode
 * (`NODE_USE_ENV_PROXY`, `HTTP_PROXY`) can send through another host even for
 * a loopback URL. Bound to one validated origin, resolved to loopback only; a
 * redirect is a failure and is not followed; one deadline covers the request
 * and the whole body; nothing is logged; no cookie jar. Calls marked
 * `cancellable` are aborted when `lifecycle` aborts.
 */
function privilegedClient(origin: string, lifecycle: AbortSignal) {
  const base = new URL(origin);
  // Own agent: never `http.globalAgent`, and created without `proxyEnv`.
  const agent = new Agent({ keepAlive: false });
  return async function call(action: string, init: {
    method: 'GET' | 'POST' | 'DELETE';
    path: string;
    bearer?: string;
    body?: unknown;
    expected: number;
    timeoutMs: number;
    readJson?: boolean;
    cancellable?: boolean;
  }): Promise<unknown> {
    const url = new URL(init.path, base);
    if (url.origin !== base.origin) throw new PrivilegedRequestError(action, 'connection failure');
    if (init.cancellable && lifecycle.aborted) throw new PrivilegedRequestError(action, 'cancelled by release');
    const payload = init.body === undefined ? undefined : Buffer.from(JSON.stringify(init.body));
    let deadlineHit = false;
    let timer: NodeJS.Timeout | undefined;
    let response: { status: number; body: Buffer };
    try {
      response = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
        // Dispatched synchronously within this call: no `await` precedes it.
        const req = httpRequest(url, {
          method: init.method,
          agent,
          lookup: loopbackOnlyLookup,
          signal: init.cancellable ? lifecycle : undefined,
          headers: {
            ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
            ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
          },
        }, (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_RESPONSE_BYTES) req.destroy(new RangeError('response too large'));
            else chunks.push(chunk);
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
          res.on('error', reject);
        });
        timer = setTimeout(() => {
          deadlineHit = true;
          req.destroy(new DeadlineExceeded());
        }, init.timeoutMs);
        req.on('error', reject);
        req.end(payload);
      });
    } catch (error) {
      throw new PrivilegedRequestError(action,
        deadlineHit ? 'timeout'
        : init.cancellable && lifecycle.aborted ? 'cancelled by release'
        : error instanceof RangeError ? 'malformed response'
        : 'connection failure');
    } finally {
      clearTimeout(timer);
    }
    if (response.status !== init.expected) {
      throw new PrivilegedRequestError(action, 'unexpected status', { expected: init.expected, actual: response.status });
    }
    if (!init.readJson) return undefined;
    try {
      return JSON.parse(response.body.toString('utf8'));
    } catch {
      throw new PrivilegedRequestError(action, 'malformed response');
    }
  };
}

/**
 * Admin credentials for privileged fixture setup, released only for a
 * validated disposable target. Performs no I/O. With `E2E_CI=1` the target is
 * the loopback origin and `kb_e2e` database `ciEnvironment()` already checks;
 * otherwise it must be a loopback HTTP origin with explicitly provided
 * credentials. Anything else fails here, before admin credentials are sent.
 */
export function privilegedFixtureCredentials(baseURL: string | undefined): { username: string; password: string } {
  if (process.env.E2E_CI === '1') {
    const ci = ciEnvironment();
    if (baseURL !== ci.baseURL) {
      throw new Error('Refusing privileged fixture setup: the target must be the validated E2E_BASE_URL.');
    }
    return { username: ci.username, password: ci.password };
  }
  const username = process.env.COLLAB_E2E_ADMIN;
  const password = process.env.COLLAB_E2E_PASSWORD;
  if (!username || !password) {
    throw new Error('Privileged fixture setup requires COLLAB_E2E_ADMIN and COLLAB_E2E_PASSWORD of a disposable loopback instance.');
  }
  if (!baseURL || !isLoopbackHttpOrigin(baseURL)) {
    throw new Error('Refusing privileged fixture setup: outside E2E_CI=1 the target must be a loopback HTTP origin (http://localhost, 127.0.0.1 or [::1]).');
  }
  return { username, password };
}

/**
 * Settlement budget, independent of the test's own and after-hooks deadlines.
 * `release()` makes at most four admin calls (list, delete the one row the
 * space's unique principal constraint allows, read-back, principal delete),
 * each capped at `operationMs`: 4 × 5 s = 20 s, inside the fixture's own 30 s
 * teardown slot, so the last call and the identity-bearing error both finish
 * before Playwright abandons the fixture.
 */
export const SETTLEMENT_BUDGET = { operationMs: 5_000, fixtureMs: 30_000 } as const;

/**
 * Deadline of each grant-phase call (login, roles, snapshot, POST), which runs
 * under the test's own budget. The pre-write calls are also aborted at once
 * when `release()` starts, so teardown never waits for these deadlines.
 */
const GRANT_OPERATION_MS = 30_000;

/**
 * A built-in role for one fixture-owned user in one fixture-owned space, held
 * for the duration of a test. Captures and validates the target immediately,
 * without I/O, so the caller holds this cleanup handle before any write is
 * issued; later changes to `options` have no effect.
 *
 * A grant counts as confirmed only when the 201 names a positive id and the
 * requested principal, space and role. Settlement after an ambiguous grant goes
 * through the real list/delete API: only an assignment of this principal in
 * this space with this role that did not exist before the grant is deleted,
 * and the grant is never repeated. If no such row is seen, the write may never
 * have committed or may still be in flight; the helper then deletes the
 * fixture principal (a throwaway account it was given), so any assignment that
 * lands later belongs to no account. A confirmed id is deleted only after the
 * list shows it for this principal and role.
 *
 * `release()` is terminal: its first, synchronous step closes the handle and
 * aborts every outstanding pre-write request. After that no continuation
 * accepts a token, keeps a credential or dispatches a privileged write; the
 * closed check sits immediately before the grant POST with no `await` between
 * them. A POST already dispatched when `release()` starts is settled as above.
 */
export function temporarySpaceRole(options: {
  baseURL: string | undefined;
  spaceKey: string;
  userId: string;
  role: string;
  /** Cap for each settlement call in `release()`. */
  operationTimeoutMs?: number;
}): TemporarySpaceRole {
  const { baseURL, spaceKey, userId, role } = options;
  const timeout = options.operationTimeoutMs ?? SETTLEMENT_BUDGET.operationMs;
  let credentials: { username: string; password: string } | undefined = privilegedFixtureCredentials(baseURL);
  const lifecycle = new AbortController();
  let closed = false;
  // `privilegedFixtureCredentials` accepted exactly this captured value.
  const call = privilegedClient(baseURL!, lifecycle.signal);
  const assignmentsPath = `/api/spaces/${encodeURIComponent(spaceKey)}/roles`;
  let started = false;
  let bearer: string | undefined;
  let roleId: number | undefined;
  let posted = false;
  let assignmentId: number | undefined;
  const cancelled = (action: string) => new PrivilegedRequestError(action, 'cancelled by release');
  const identity = () =>
    `space ${spaceKey}, user ${userId}, role ${role}${roleId === undefined ? '' : ` #${roleId}`}, assignment ${assignmentId === undefined ? 'unknown' : `#${assignmentId}`}`;

  async function principalRows(callTimeout: number, cancellable = false): Promise<AssignmentRow[]> {
    const rows = await call(`Listing assignments of ${spaceKey}`, {
      method: 'GET', path: assignmentsPath, bearer, expected: 200, timeoutMs: callTimeout, readJson: true, cancellable,
    });
    if (!Array.isArray(rows)) throw new PrivilegedRequestError(`Listing assignments of ${spaceKey}`, 'malformed response');
    return rows.filter((row): row is AssignmentRow =>
      row?.principalType === 'user' && row?.principalId === userId
      && Number.isSafeInteger(row?.id) && Number.isSafeInteger(row?.roleId));
  }

  async function deleteAssignment(id: number, action: string): Promise<void> {
    await call(action, { method: 'DELETE', path: `${assignmentsPath}/${id}`, bearer, expected: 200, timeoutMs: timeout });
  }

  return {
    async grant() {
      if (closed) throw new FixtureError(`grant() after release() is refused (${identity()}).`);
      if (started) throw new FixtureError(`grant() runs once per fixture (${identity()}).`);
      started = true;
      try {
        const loginPending = call('Admin login', {
          method: 'POST', path: '/api/auth/login', body: credentials, expected: 200, timeoutMs: GRANT_OPERATION_MS, readJson: true, cancellable: true,
        });
        // The body was serialised when the call was dispatched; drop the password now.
        credentials = undefined;
        const login = await loginPending;
        if (closed) throw cancelled('Admin login');
        const token = typeof login === 'object' && login !== null && 'accessToken' in login ? login.accessToken : undefined;
        if (typeof token !== 'string' || token === '') throw new PrivilegedRequestError('Admin login', 'malformed response');
        bearer = token;
        const roles = await call('Listing roles', {
          method: 'GET', path: '/api/roles', bearer, expected: 200, timeoutMs: GRANT_OPERATION_MS, readJson: true, cancellable: true,
        });
        if (closed) throw cancelled('Listing roles');
        const found = Array.isArray(roles)
          ? roles.find((candidate: { name?: unknown }) => candidate?.name === role)
          : undefined;
        if (!Number.isSafeInteger(found?.id)) throw new FixtureError(`Built-in role ${role} was not found.`);
        roleId = found.id;
        // The space allows one assignment per principal, so a fixture-owned
        // principal holds none here yet; anything else is not this fixture's to manage.
        const existing = await principalRows(GRANT_OPERATION_MS, true);
        if (closed) throw cancelled(`Listing assignments of ${spaceKey}`);
        if (existing.length > 0) {
          throw new FixtureError('Refusing to grant: the fixture principal already holds an assignment.');
        }
      } catch (error) {
        credentials = undefined;
        if (closed) bearer = undefined;
        throw new FixtureError(`Preparing to grant ${role} failed before any write (${identity()}): ${messageOf(error)}`);
      }
      // Terminal-release fence: no `await` between this check and the dispatch below.
      if (closed) {
        bearer = undefined;
        throw new FixtureError(`Preparing to grant ${role} failed before any write (${identity()}): ${messageOf(cancelled('The grant'))}`);
      }
      posted = true;
      try {
        const assignment = await call('The grant', {
          method: 'POST',
          path: assignmentsPath,
          bearer,
          body: { principalType: 'user', principalId: userId, roleId },
          expected: 201,
          timeoutMs: GRANT_OPERATION_MS,
          readJson: true,
        });
        // A late answer after release() never changes what release() settled.
        if (closed) throw new FixtureError('release() settled this grant while its POST was in flight.');
        const confirmed = typeof assignment === 'object' && assignment !== null ? assignment as Record<string, unknown> : {};
        const id = confirmed.id;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0
          || confirmed.principalType !== 'user' || confirmed.principalId !== userId
          || confirmed.spaceKey !== spaceKey || confirmed.roleId !== roleId) {
          throw new FixtureError('The grant response does not confirm this principal, space, role and a positive id.');
        }
        assignmentId = id;
      } catch (error) {
        throw new FixtureError(`Granting ${role} has an unknown outcome until release() settles it (${identity()}): ${messageOf(error)}`);
      }
    },

    async release() {
      // First and synchronous: close, cancel every pre-write request, drop the password.
      closed = true;
      lifecycle.abort();
      credentials = undefined;
      try {
        if (!posted) return;
        if (assignmentId !== undefined) {
          // Confirmed by the grant response; still delete only what the list
          // shows for exactly this principal and role.
          const confirmedId = assignmentId;
          try {
            const rows = await principalRows(timeout);
            if (!rows.some((row) => row.id === confirmedId && row.roleId === roleId)) {
              throw new FixtureError(`assignment #${confirmedId} is not listed for this principal and role; nothing deleted`);
            }
            await deleteAssignment(confirmedId, 'The revoke');
          } catch (error) {
            throw new FixtureError(`Revoking ${role} failed (${identity()}): ${messageOf(error)}`);
          }
          return;
        }
        const failures: unknown[] = [];
        let settled = false;
        try {
          const rows = await principalRows(timeout);
          for (const row of rows) {
            if (row.roleId !== roleId) {
              failures.push(new FixtureError(`Assignment #${row.id} of the fixture principal has role #${row.roleId}, not ${role}; left in place.`));
              continue;
            }
            assignmentId = row.id;
            await deleteAssignment(row.id, `Revoking reconciled assignment #${row.id}`);
          }
          settled = rows.length > 0 && failures.length === 0 && (await principalRows(timeout)).length === 0;
        } catch (error) {
          failures.push(error);
        }
        if (!settled) {
          // No committed row was seen and removed: the write may still land.
          // Remove the principal so any such assignment belongs to no account.
          try {
            await call(`Deleting the fixture principal ${userId}`, {
              method: 'DELETE', path: `/api/admin/users/${encodeURIComponent(userId)}`, bearer, expected: 204, timeoutMs: timeout,
            });
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length > 0) {
          // Name every failure in the message itself (allowlisted parts only).
          throw new FixtureError(
            `Settling an ambiguous grant left work for a human (${identity()}):\n${failures.map((failure) => `- ${messageOf(failure)}`).join('\n')}`,
          );
        }
      } finally {
        bearer = undefined;
        credentials = undefined;
      }
    },
  };
}

export interface TemporarySpaceRoles {
  /** The test's one temporary role; its settlement runs in this fixture's own teardown slot. */
  create(options: { baseURL: string | undefined; spaceKey: string; userId: string; role: string }): TemporarySpaceRole;
}

/**
 * `test` with a `temporarySpaceRoles` fixture. Its teardown settles the
 * test's role in a slot of its own (`budget.fixtureMs`): it is not charged
 * to the test's deadline nor to the after-hooks slot that `afterEach` and the
 * other test fixtures share, so a stalled article cleanup cannot spend it.
 * Playwright tears test fixtures down after `afterEach`, so settlement still
 * follows article cleanup. Its failure is reported as a fixture teardown error
 * next to the test's own.
 */
export function spaceRoleTest(budget: { operationMs: number; fixtureMs: number } = SETTLEMENT_BUDGET) {
  return base.extend<{ temporarySpaceRoles: TemporarySpaceRoles }>({
    temporarySpaceRoles: [async ({}, use) => {
      let role: TemporarySpaceRole | undefined;
      await use({
        create(options) {
          // One role per test keeps the settlement arithmetic exact.
          if (role) throw new Error('A test holds at most one temporary space role.');
          role = temporarySpaceRole({ ...options, operationTimeoutMs: budget.operationMs });
          return role;
        },
      });
      await role?.release();
    }, { timeout: budget.fixtureMs }],
  });
}
