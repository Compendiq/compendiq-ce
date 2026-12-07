import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '../../stores/auth-store';
import {
  beginDraftEdit,
  discardDraftsOnSignOut,
  persistDraft,
  purgeLegacyDrafts,
  readDraft,
  SIGN_OUT_EPOCH_KEY,
  signOutEpochAccount,
} from './editor-drafts';

const ALICE = { id: 'alice-id', username: 'alice', role: 'user' as const };
const BOB = { id: 'bob-id', username: 'bob', role: 'user' as const };
const CAROL = { id: 'carol-id', username: 'carol', role: 'user' as const };

function signIn(user: typeof ALICE) {
  useAuthStore.getState().setAuth(`jwt-${user.id}`, user);
}

function writeDraftAs(user: typeof ALICE, draftKey: string, html: string) {
  signIn(user);
  const pending = beginDraftEdit(draftKey);
  if (!pending) throw new Error('expected a signed-in draft scope');
  persistDraft(pending, () => html);
}

/**
 * A second tab: fresh module instances sharing this origin's storage, whose
 * store rehydrates the persisted auth blob. Static imports cannot give a
 * second instance of the same module, hence the dynamic import.
 */
async function openSecondTab() {
  vi.resetModules();
  return import('./editor-drafts');
}

function storedValuesContaining(text: string): string[] {
  const hits: string[] = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && localStorage.getItem(key)?.includes(text)) hits.push(key);
  }
  return hits;
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  useAuthStore.getState().clearAuth();
  localStorage.clear();
});

describe('editor drafts', () => {
  it('neither reads nor writes a draft while nobody is signed in', () => {
    writeDraftAs(ALICE, 'page-1', '<p>alice</p>');
    useAuthStore.getState().clearAuth();

    expect(readDraft('page-1')).toBeNull();
    expect(beginDraftEdit('page-1')).toBeNull();
  });

  it('drops a pending edit once a different account is signed in, in either scope', () => {
    signIn(ALICE);
    const pending = beginDraftEdit('page-2');
    if (!pending) throw new Error('expected a signed-in draft scope');

    signIn(BOB);
    persistDraft(pending, () => '<p>alice edit</p>');
    expect(readDraft('page-2')).toBeNull();
    signIn(ALICE);
    expect(readDraft('page-2')).toBeNull();
  });

  it("keeps other accounts' drafts when one account signs out", () => {
    writeDraftAs(CAROL, 'page-3', '<p>carol</p>');
    writeDraftAs(ALICE, 'page-3', '<p>alice</p>');

    discardDraftsOnSignOut(ALICE.id);
    useAuthStore.getState().clearAuth();

    signIn(ALICE);
    expect(readDraft('page-3')).toBeNull();
    signIn(CAROL);
    expect(readDraft('page-3')).toBe('<p>carol</p>');
  });

  it("fences this tab's pending autosave when another tab signs out", async () => {
    signIn(ALICE);
    const pending = beginDraftEdit('page-4');
    if (!pending) throw new Error('expected a signed-in draft scope');

    const otherTab = await openSecondTab();
    otherTab.discardDraftsOnSignOut(ALICE.id);

    // This tab has not processed the logout yet: Alice is still signed in here.
    persistDraft(pending, () => '<p>resurrected</p>');
    expect(readDraft('page-4')).toBeNull();
  });

  it('refuses an edit a tab starts after another tab signed the same user out', async () => {
    signIn(ALICE);
    const otherTab = await openSecondTab();
    otherTab.discardDraftsOnSignOut(ALICE.id);

    // This tab has not processed the logout yet, so Alice still types here…
    const pending = beginDraftEdit('page-6');
    // …then the logout message arrives and the editor unmounts and flushes.
    useAuthStore.getState().clearAuth();
    if (pending) persistDraft(pending, () => '<p>late keystroke</p>');

    expect(storedValuesContaining('late keystroke')).toEqual([]);
  });

  it('keeps drafts again once the signed-out user signs back in', async () => {
    signIn(ALICE);
    const otherTab = await openSecondTab();
    otherTab.discardDraftsOnSignOut(ALICE.id);
    useAuthStore.getState().clearAuth();

    writeDraftAs(ALICE, 'page-7', '<p>after sign-in</p>');
    expect(readDraft('page-7')).toBe('<p>after sign-in</p>');
  });

  it("keeps drafts again once the signed-out user's live session refreshes its token", async () => {
    signIn(ALICE);
    const otherTab = await openSecondTab();
    // The other tab's logout request never reached the server, so Alice's
    // session stays live; this tab has not processed that logout yet.
    otherTab.discardDraftsOnSignOut(ALICE.id);

    // Token refresh while Alice is still authenticated here.
    signIn(ALICE);
    const pending = beginDraftEdit('page-8');
    expect(pending).not.toBeNull();
    if (pending) persistDraft(pending, () => '<p>after refresh</p>');
    expect(readDraft('page-8')).toBe('<p>after refresh</p>');
  });

  it('purges legacy unscoped drafts and nothing else', () => {
    writeDraftAs(ALICE, 'page-5', '<p>scoped</p>');
    localStorage.setItem('draft:page-5', '<p>legacy page</p>');
    localStorage.setItem('draft:new-page', '<p>legacy new page</p>');
    localStorage.setItem('editor-header-numbering', 'true');

    purgeLegacyDrafts();

    expect(localStorage.getItem('draft:page-5')).toBeNull();
    expect(localStorage.getItem('draft:new-page')).toBeNull();
    expect(localStorage.getItem('editor-header-numbering')).toBe('true');
    expect(readDraft('page-5')).toBe('<p>scoped</p>');
  });
});

// #2179 F3: the existing epoch key, with a value that names the account.
describe('sign-out epoch value', () => {
  it('names the signing-out account for an updated sender and stays a bare nonce without one', () => {
    discardDraftsOnSignOut(ALICE.id);
    const named = localStorage.getItem(SIGN_OUT_EPOCH_KEY)!;
    expect(named).toMatch(/^v2:alice-id:\d+\.\d/);
    expect(signOutEpochAccount(named)).toBe(ALICE.id);

    discardDraftsOnSignOut(null);
    const unnamed = localStorage.getItem(SIGN_OUT_EPOCH_KEY)!;
    expect(unnamed).toMatch(/^\d+\.\d/);
    expect(signOutEpochAccount(unnamed)).toBeNull();
  });

  it.each([
    ['a legacy value', '1733500000000.0.5'],
    ['an empty account', 'v2::nonce'],
    ['a missing nonce', 'v2:alice-id:'],
    ['an undecodable account', 'v2:%E0%A4%A:nonce'],
  ])('names nobody for %s', (_label, value) => {
    expect(signOutEpochAccount(value)).toBeNull();
  });

  it.each([
    ['an epoch naming another account', `v2:${BOB.id}:1.2`],
    ['an epoch naming the same account', `v2:${ALICE.id}:1.2`],
    ['a legacy epoch', '1.2'],
  ])('still drops a pending autosave on %s, comparing the whole value', (_label, value) => {
    signIn(ALICE);
    const pending = beginDraftEdit('page-9');
    if (!pending) throw new Error('expected a signed-in draft scope');
    // Another tab's sign-out, as it reaches this tab's storage.
    localStorage.setItem(SIGN_OUT_EPOCH_KEY, value);
    persistDraft(pending, () => '<p>dropped once</p>');
    expect(readDraft('page-9')).toBeNull();
  });
});
