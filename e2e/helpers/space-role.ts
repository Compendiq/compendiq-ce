import { request, test as base, type APIRequestContext, type APIResponse } from '@playwright/test';
import { bearerHeaders, loginUser } from './auth';
import { ciEnvironment, isLoopbackHttpOrigin } from './ci-setup';

export interface TemporarySpaceRole {
  /**
   * Assign the role once. Rejects on any failed or ambiguous outcome (no
   * response, non-201, unreadable body, missing id); the assignment may still
   * exist then, and `release()` settles it.
   */
  grant(): Promise<void>;
  /**
   * Settle this fixture's assignment whatever `grant()` did. Rejects, naming
   * the space, user, role and assignment, when authority may remain.
   */
  release(): Promise<void>;
}

type AssignmentRow = { id: number; principalType: string; principalId: string; roleId: number };

async function requireStatus(response: APIResponse, status: number, action: string): Promise<void> {
  if (response.status() !== status) {
    throw new Error(`${action} failed: HTTP ${response.status()} ${await response.text()}`);
  }
}

/**
 * First line of an error, with bearer tokens redacted: Playwright appends a
 * call log with request headers, including the admin's `Authorization`.
 */
function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\nCall log:')[0]!.replace(/Bearer\s+\S+/g, 'Bearer <redacted>');
}

/** Run one request; a transport failure or timeout names the action it interrupted. */
async function labelled<T>(action: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new Error(`${action} failed: ${messageOf(error)}`);
  }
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
 * A built-in role for one fixture-owned user in one fixture-owned space, held
 * for the duration of a test. Validates the target immediately, without I/O,
 * so the caller holds this cleanup handle before any write is issued.
 *
 * Settlement after an ambiguous grant goes through the real list/delete API:
 * only an assignment of this principal in this space with this role that did
 * not exist before the grant is deleted, and the grant is never repeated. If
 * no such row is seen, the write may never have committed or may still be in
 * flight; the helper then deletes the fixture principal (a throwaway account
 * it was given), so any assignment that lands later belongs to no account.
 */
export function temporarySpaceRole(options: {
  baseURL: string | undefined;
  spaceKey: string;
  userId: string;
  role: string;
  /** Cap for each settlement call in `release()`. */
  operationTimeoutMs?: number;
}): TemporarySpaceRole {
  const { username, password } = privilegedFixtureCredentials(options.baseURL);
  const { spaceKey, userId, role } = options;
  const timeout = options.operationTimeoutMs ?? SETTLEMENT_BUDGET.operationMs;
  const assignmentsPath = `/api/spaces/${encodeURIComponent(spaceKey)}/roles`;
  let api: APIRequestContext | undefined;
  let headers: { Authorization: string } | undefined;
  let roleId: number | undefined;
  let posted = false;
  let assignmentId: number | undefined;
  const identity = () =>
    `space ${spaceKey}, user ${userId}, role ${role}${roleId === undefined ? '' : ` #${roleId}`}, assignment ${assignmentId === undefined ? 'unknown' : `#${assignmentId}`}`;

  async function principalRows(context: APIRequestContext, callTimeout?: number): Promise<AssignmentRow[]> {
    const listed = await labelled(`Listing assignments of ${spaceKey}`,
      () => context.get(assignmentsPath, { headers, timeout: callTimeout }));
    await requireStatus(listed, 200, `Listing assignments of ${spaceKey}`);
    const rows: unknown = await listed.json();
    if (!Array.isArray(rows)) throw new Error(`The assignment list of ${spaceKey} is not an array.`);
    return rows.filter((row): row is AssignmentRow =>
      row?.principalType === 'user' && row?.principalId === userId && Number.isSafeInteger(row?.id));
  }

  return {
    async grant() {
      if (api) throw new Error(`grant() runs once per fixture (${identity()}).`);
      // Own cookie jar: an admin login through the page's context would replace
      // the browser's refresh cookie with the admin's.
      const context = await request.newContext({ baseURL: options.baseURL, maxRedirects: 0 });
      api = context;
      try {
        headers = bearerHeaders(await loginUser(context, username, password));
        const rolesResponse = await context.get('/api/roles', { headers });
        await requireStatus(rolesResponse, 200, 'Listing roles');
        const roles: unknown = await rolesResponse.json();
        const found = Array.isArray(roles)
          ? roles.find((candidate: { name?: unknown }) => candidate?.name === role)
          : undefined;
        if (!Number.isSafeInteger(found?.id)) throw new Error(`Built-in role ${role} was not found.`);
        roleId = found.id;
        // The space allows one assignment per principal, so a fixture-owned
        // principal holds none here yet; anything else is not this fixture's to manage.
        if ((await principalRows(context)).length > 0) {
          throw new Error('Refusing to grant: the fixture principal already holds an assignment.');
        }
      } catch (error) {
        throw new Error(`Preparing to grant ${role} failed before any write (${identity()}): ${messageOf(error)}`);
      }
      posted = true;
      try {
        const granted = await context.post(assignmentsPath, {
          headers,
          data: { principalType: 'user', principalId: userId, roleId },
        });
        await requireStatus(granted, 201, 'The grant');
        const assignment: unknown = await granted.json();
        const id = typeof assignment === 'object' && assignment !== null && 'id' in assignment ? assignment.id : undefined;
        if (typeof id !== 'number' || !Number.isSafeInteger(id)) throw new Error('The grant response has no assignment id.');
        assignmentId = id;
      } catch (error) {
        throw new Error(`Granting ${role} has an unknown outcome until release() settles it (${identity()}): ${messageOf(error)}`);
      }
    },

    async release() {
      const context = api;
      if (!context) return;
      try {
        if (assignmentId !== undefined) {
          try {
            const removed = await context.delete(`${assignmentsPath}/${assignmentId}`, { headers, timeout });
            await requireStatus(removed, 200, 'The revoke');
          } catch (error) {
            throw new Error(`Revoking ${role} failed (${identity()}): ${messageOf(error)}`);
          }
          return;
        }
        if (!posted) return;
        const failures: unknown[] = [];
        let settled = false;
        try {
          const rows = await principalRows(context, timeout);
          for (const row of rows) {
            if (row.roleId !== roleId) {
              failures.push(new Error(`Assignment #${row.id} of the fixture principal has role #${row.roleId}, not ${role}; left in place.`));
              continue;
            }
            assignmentId = row.id;
            const removed = await labelled(`Revoking reconciled assignment #${row.id}`,
              () => context.delete(`${assignmentsPath}/${row.id}`, { headers, timeout }));
            await requireStatus(removed, 200, `Revoking reconciled assignment #${row.id}`);
          }
          settled = rows.length > 0 && failures.length === 0 && (await principalRows(context, timeout)).length === 0;
        } catch (error) {
          failures.push(error);
        }
        if (!settled) {
          // No committed row was seen and removed: the write may still land.
          // Remove the principal so any such assignment belongs to no account.
          try {
            const deleted = await labelled(`Deleting the fixture principal ${userId}`,
              () => context.delete(`/api/admin/users/${encodeURIComponent(userId)}`, { headers, timeout }));
            await requireStatus(deleted, 204, `Deleting the fixture principal ${userId}`);
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length > 0) {
          // Name every failure in the message itself (sanitised; no raw causes).
          throw new Error(
            `Settling an ambiguous grant left work for a human (${identity()}):\n${failures.map((failure) => `- ${messageOf(failure)}`).join('\n')}`,
          );
        }
      } finally {
        await context.dispose();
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
