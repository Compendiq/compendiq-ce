import { GuideStampSchema, UpdateSettingsSchema, type GuideStamp } from '@compendiq/contracts';

/** randomUUID and Web Locks are unavailable on plain HTTP. */
export function guideNonce() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  return Array.from(bytes, (byte, i) => `${[4, 6, 8, 10].includes(i) ? '-' : ''}${byte.toString(16).padStart(2, '0')}`).join('');
}

// The transaction is a mutex, not a timed lease. Its request callback runs
// synchronously through localStorage publication and fetch entry. Never hold
// either lock while waiting for a response, including a stalled response.
function exclusive<T>(key: string, work: () => T): Promise<T> {
  if (navigator.locks) return navigator.locks.request(key, work);
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  const open = indexedDB.open('compendiq-guide-lock', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('mutex');
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    try {
      const tx = db.transaction('mutex', 'readwrite');
      tx.onabort = () => reject(tx.error);
      const request = tx.objectStore('mutex').get(key);
      request.onsuccess = () => {
        try { resolve(work()); } catch (error) { reject(error); }
      };
    } catch (error) {
      reject(error);
    } finally {
      db.close();
    }
  };
  return promise;
}

// Only the fence is portable. Pending bytes can be retried by the live
// originating intent, never reconstructed from storage after a reload.
function recordFor(raw: string | null, userId: string) {
  if (!raw) return;
  let record;
  try { record = JSON.parse(raw); } catch { return; }
  if (record?.userId !== userId || typeof record.producer !== 'string') return;
  const fence = GuideStampSchema.safeParse(record.fence);
  return {
    producer: record.producer as string,
    pending: typeof record.pending === 'string' ? record.pending as string : undefined,
    replaces: typeof record.replaces === 'string' ? record.replaces as string : undefined,
    fence: fence.success && !fence.data.automatic ? fence.data : undefined,
  };
}

// Parse only when a predecessor's record changes. Never send stored bytes.
function pendingChoice(raw: string) {
  let value;
  try { value = JSON.parse(raw); } catch { return; }
  const patch = UpdateSettingsSchema.safeParse(value).data?.onboardingState;
  if (patch?.guideAction && patch.guideAction.kind !== 'completion') {
    return { action: patch.guideAction, dismissed: patch.dismissed };
  }
}

export class GuideSuperseded extends Error {}

export interface GuideSlot {
  verify: () => void;
  verifyStorage: () => void;
  readonly fence: GuideStamp | undefined;
  run<T>(work: (save: (next: GuideStamp | undefined, pending?: string, replaces?: string) => void) => T): Promise<T>;
}

// Capture at selection, before any queue, route or dialog can defer work.
// Surface blocked storage via the ordinary async save failure, not an event
// handler exception. An unreadable slot must never be treated as an empty one.
export function guideSlot(userId: string, producer: string, check: () => void): GuideSlot {
  const key = `compendiq-guide:u:${userId}`;
  let snapshot: string | null | undefined;
  try { snapshot = localStorage.getItem(key); } catch { snapshot = undefined; }
  let fence = recordFor(snapshot ?? null, userId)?.fence;
  function verifyStorage() {
    if (snapshot === undefined) throw new Error('Guide storage unavailable');
    const latest = localStorage.getItem(key);
    if (latest === snapshot) return;
    const previous = recordFor(snapshot, userId);
    const next = recordFor(latest, userId);
    // A predecessor may acknowledge its packet or replace one proven
    // recovery loss. A matching producer alone never proves continuity.
    if (!previous?.pending || previous.producer === producer || !next ||
        next.producer !== previous.producer) throw new GuideSuperseded();
    const before = pendingChoice(previous.pending);
    if (!before || before.action.expectedUserId !== userId) throw new GuideSuperseded();
    if (next.pending) {
      const after = pendingChoice(next.pending);
      if (before.action.kind !== 'recover' || after?.action.kind !== 'recover' ||
          previous.replaces || next.replaces !== before.action.attemptId || after.action.expectedUserId !== userId ||
          after.action.baseEpoch !== before.action.baseEpoch + 1 || before.dismissed !== after.dismissed) {
        throw new GuideSuperseded();
      }
    } else {
      // A completed *different* choice from the same producer is also a
      // takeover. Match the acknowledgement to the original issued tuple
      // or to its one identified recovery replacement.
      if (!next.fence) throw new Error('Guide confirmation lost its ordering fence');
      const action = before.action;
      const acknowledged = action.kind === 'choice'
        ? next.fence.epoch === action.epoch && next.fence.order === action.order
        : next.fence.order === 0 && next.fence.epoch === action.baseEpoch + (next.replaces === action.attemptId ? 2 : 1);
      if (!acknowledged) throw new GuideSuperseded();
    }
    snapshot = latest;
    fence = next.fence;
  }
  function verify() {
    check();
    verifyStorage();
  }
  return {
    verify,
    verifyStorage,
    get fence() { return fence; },
    run(work) {
      return exclusive(key, () => {
        verify();
        return work((next, pending, replaces) => {
          verify();
          const raw = JSON.stringify({ userId, producer, fence: next, pending, replaces });
          localStorage.setItem(key, raw);
          snapshot = raw;
          fence = next;
          verify();
        });
      });
    },
  };
}
