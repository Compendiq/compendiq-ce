import { vi } from 'vitest';
import type { GuidePatch, SettingsResponse } from '@compendiq/contracts';

export const guideUser = '00000000-0000-4000-8000-000000000001';
export const initialStamp = { userId: guideUser, epoch: 0, order: 0, automatic: false };

export function guideFixture(dismissed = true): SettingsResponse {
  return {
    guideStamp: { ...initialStamp }, confluenceUrl: null, hasConfluencePat: false, selectedSpaces: [], theme: 'paper',
    syncIntervalMin: 15, confluenceEnabled: false, confluenceConnected: false, showSpaceHomeContent: true,
    inlineCompletionEnabled: false, inlineCompletionDelay: 'balanced', inlineCompletionMode: 'word',
    inlineCompletionCodeOnly: false, clientInferenceEnabled: false, clientInferenceWithoutServer: false,
    clientInferenceAdminEnabled: false, clientSpellcheckEnabled: false, clientSpellcheckLanguages: [],
    confluencePatPromptDismissed: false, customPrompts: {}, onboardingState: { dismissed,
      completedAt: null, firstAiQueryMade: false, pageCreatedOrEdited: false, shortcutsModalViewed: false },
  };
}

/** jsdom has no Web Locks. Tests can hold admission separately from the wire. */
export function installGuideLocks(request = async (_key: string, work: () => unknown) => work()) {
  vi.stubGlobal('navigator', new Proxy(navigator, {
    get: (target, key) => key === 'locks' ? { request } : Reflect.get(target, key),
  }));
}

/** Keep component tests' existing settings endpoint at the fetch boundary. */
export function serveGuide(endpoint: (path: string, init: RequestInit) => unknown) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (url !== '/api/settings') throw new Error('Unexpected guide URL');
    const result = await endpoint('/settings', init ?? {});
    return result instanceof Response ? result : Response.json(result);
  });
}

export function applyGuidePatch(settings: SettingsResponse, body: string) {
  const { guideAction, ...patch }: GuidePatch = JSON.parse(body).onboardingState;
  const state = settings.onboardingState;
  const { userId, ...stamp } = settings.guideStamp!;
  if (!guideAction) {
    Object.assign(state, patch);
    return { message: 'Settings updated' };
  }
  if (guideAction.kind === 'completion') {
    state.completedAt = patch.completedAt!;
    const hide = !stamp.epoch && !stamp.order && !state.dismissed;
    if (hide) state.dismissed = stamp.automatic = true;
    settings.guideStamp = { userId, ...stamp };
    return { outcome: 'completion', userId, stamp, dismissed: state.dismissed,
      completion: 'recorded', hide: hide ? 'applied' : 'skipped' };
  }
  const dismissed = state.dismissed = patch.dismissed!;
  stamp.automatic = false;
  if (guideAction.kind === 'recover') {
    stamp.epoch = guideAction.baseEpoch + 1;
    stamp.order = 0;
    settings.guideStamp = { userId, ...stamp };
    return { outcome: 'recovered', userId, stamp, dismissed, attemptId: guideAction.attemptId };
  }
  stamp.order = guideAction.order;
  settings.guideStamp = { userId, ...stamp };
  return { outcome: 'applied', userId, stamp, dismissed };
}
