import { describe, expect, it } from 'vitest';
import {
  ClientSpellcheckLanguageSchema,
  GuideReceiptSchema,
  GuideRefusalSchema,
  OnboardingStatePatchSchema,
  InlineCompletionModeSchema,
  SettingsResponseSchema,
  UpdateSettingsSchema,
} from './settings.js';

describe('inline completion settings', () => {
  it('accepts word and full as completion modes', () => {
    expect(InlineCompletionModeSchema.parse('word')).toBe('word');
    expect(InlineCompletionModeSchema.parse('full')).toBe('full');
  });

  it('rejects an unknown completion mode on settings updates', () => {
    expect(() => UpdateSettingsSchema.parse({ inlineCompletionMode: 'paragraph' })).toThrow();
  });
});

describe('client inference / spellcheck settings (#1418)', () => {
  it('does not default omitted client flags on a patch (siblings must survive)', () => {
    const parsed = UpdateSettingsSchema.parse({ inlineCompletionEnabled: false });
    expect(parsed).toEqual({ inlineCompletionEnabled: false });
    expect('clientInferenceEnabled' in parsed).toBe(false);
    expect('clientInferenceWithoutServer' in parsed).toBe(false);
    expect('clientSpellcheckEnabled' in parsed).toBe(false);
    expect('clientSpellcheckLanguages' in parsed).toBe(false);
  });

  it('accepts the closed spellcheck language pair and rejects others', () => {
    expect(ClientSpellcheckLanguageSchema.parse('en_US')).toBe('en_US');
    expect(ClientSpellcheckLanguageSchema.parse('de_DE')).toBe('de_DE');
    expect(() => ClientSpellcheckLanguageSchema.parse('fr_FR')).toThrow();
    expect(UpdateSettingsSchema.parse({
      clientSpellcheckLanguages: ['de_DE'],
    }).clientSpellcheckLanguages).toEqual(['de_DE']);
  });

  it('requires the dual-opt-in and spellcheck fields on the read schema', () => {
    const base = {
      confluenceUrl: null,
      hasConfluencePat: false,
      selectedSpaces: [],
      theme: 'graphite',
      syncIntervalMin: 15,
      confluenceConnected: false,
      confluenceEnabled: true,
      showSpaceHomeContent: true,
      customPrompts: {},
      confluencePatPromptDismissed: false,
      inlineCompletionEnabled: true,
      inlineCompletionDelay: 'balanced',
      inlineCompletionMode: 'full',
      inlineCompletionCodeOnly: false,
      clientInferenceEnabled: false,
      clientInferenceWithoutServer: true,
      clientInferenceAdminEnabled: false,
      clientSpellcheckEnabled: false,
      clientSpellcheckLanguages: ['en_US', 'de_DE'],
      onboardingState: {},
    };
    expect(SettingsResponseSchema.parse(base).clientInferenceWithoutServer).toBe(true);
    expect(SettingsResponseSchema.parse(base)).not.toHaveProperty('guideStamp');
    const guideStamp = { userId: 'ff2a62be-f2bf-4a84-acbd-b9a653285502', epoch: 1, order: 0, automatic: false };
    expect(SettingsResponseSchema.parse({ ...base, guideStamp }).guideStamp).toEqual(guideStamp);
    expect(SettingsResponseSchema.safeParse({ ...base, guideStamp: { ...guideStamp, order: -1 } }).success).toBe(false);
    expect(SettingsResponseSchema.safeParse({ ...base, guideStamp: { ...guideStamp, userId: 'user' } }).success).toBe(false);
    expect(SettingsResponseSchema.safeParse({ ...base, guideStamp: { ...guideStamp, recoveryId: 'private' } }).success).toBe(false);
    const { clientInferenceEnabled: _drop, ...without } = base;
    expect(() => SettingsResponseSchema.parse(without)).toThrow();
  });
});

describe('Confluence integration toggle (#1623)', () => {
  it('requires confluenceEnabled on the read schema', () => {
    // A client that cannot see the flag would keep showing connect prompts to
    // a standalone user, so the response carries it unconditionally — even
    // for a user row that predates migration 119.
    const base = {
      confluenceUrl: null,
      hasConfluencePat: false,
      selectedSpaces: [],
      theme: 'graphite',
      syncIntervalMin: 15,
      confluenceConnected: false,
      confluenceEnabled: false,
      showSpaceHomeContent: true,
      customPrompts: {},
      confluencePatPromptDismissed: false,
      inlineCompletionEnabled: true,
      inlineCompletionDelay: 'balanced',
      inlineCompletionMode: 'full',
      inlineCompletionCodeOnly: false,
      clientInferenceEnabled: false,
      clientInferenceWithoutServer: true,
      clientInferenceAdminEnabled: false,
      clientSpellcheckEnabled: false,
      clientSpellcheckLanguages: ['en_US', 'de_DE'],
      onboardingState: {},
    };
    expect(SettingsResponseSchema.parse(base).confluenceEnabled).toBe(false);
    const { confluenceEnabled: _drop, ...without } = base;
    expect(() => SettingsResponseSchema.parse(without)).toThrow();
  });

  it('carries confluenceEnabled through a patch without materialising siblings', () => {
    // The route parses the body with this schema and a non-strict z.object
    // STRIPS unknown keys, so an unmodelled toggle write would silently
    // no-op. This is the case that catches that.
    const parsed = UpdateSettingsSchema.parse({ confluenceEnabled: false });
    expect(parsed).toEqual({ confluenceEnabled: false });
    expect('confluenceUrl' in parsed).toBe(false);
    expect('confluencePat' in parsed).toBe(false);
  });
});

describe('UpdateSettingsSchema customPrompts omission (#1436)', () => {
  it('does not materialise customPrompts when the key is absent', () => {
    const parsed = UpdateSettingsSchema.parse({ theme: 'polar-slate' });
    expect(parsed).toEqual({ theme: 'polar-slate' });
    expect(parsed.customPrompts).toBeUndefined();
  });

  it('still accepts an explicit customPrompts object', () => {
    const parsed = UpdateSettingsSchema.parse({
      customPrompts: { improve_grammar: 'keep me' },
    });
    expect(parsed.customPrompts).toEqual({ improve_grammar: 'keep me' });
  });
});

describe('ordered guide saves', () => {
  const userId = 'ff2a62be-f2bf-4a84-acbd-b9a653285502';
  const stamp = { epoch: 0, order: 1, automatic: false };
  const guideAction = { kind: 'choice', expectedUserId: userId, epoch: 0, order: 1 };
  const choice = { dismissed: false, guideAction };
  const completion = {
    dismissed: true, completedAt: '2026-01-01T00:00:00Z', pageCreatedOrEdited: true,
    guideAction: { kind: 'completion', expectedUserId: userId, base: stamp },
  };
  const pair = { stamp, dismissed: false, userId };
  const nonce = '2f936fa5-746f-49be-bb89-f456744b79b5';
  const attemptId = `${userId}:0:0:${nonce}`;
  const recover = { kind: 'recover', expectedUserId: userId, baseEpoch: 0, attemptId };
  const recovery = { dismissed: false, guideAction: recover };

  it('binds one closed recovery to the canonical owner, base, choice and UUIDv4 nonce', () => {
    const payload = { onboardingState: recovery };
    expect(UpdateSettingsSchema.parse(payload)).toEqual(payload);
    expect(OnboardingStatePatchSchema.safeParse(recovery).success).toBe(false);
    for (const sibling of ['theme', 'unknown', 'recoveryId', 'selectedSpaces']) {
      expect(UpdateSettingsSchema.safeParse({ ...payload, [sibling]: null }).success).toBe(false);
    }
    for (const invalid of [
      { dismissed: true }, { dismissed: undefined }, { completedAt: null }, { shortcutsModalViewed: true },
      { recoveryId: attemptId }, { guideStamp: stamp },
      ...[
        { order: 1 }, { recoveryId: attemptId }, { baseEpoch: 1 }, { baseEpoch: -1 }, { baseEpoch: 0.1 },
        { baseEpoch: Number.MAX_SAFE_INTEGER + 1 }, { baseEpoch: '0' }, { expectedUserId: nonce },
        ...[undefined, '', `${userId}:00:0:${nonce}`, `${userId}:0:1:${nonce}`, `${userId}:0:0:${nonce.toUpperCase()}`,
          attemptId.replace('-49be', '-19be'), attemptId.replace('-bb89', '-7b89'), `${attemptId}:extra`,
        ].map(attemptId => ({ attemptId })),
      ].map(fields => ({ guideAction: { ...recover, ...fields } })),
    ]) expect(UpdateSettingsSchema.safeParse({ onboardingState: { ...recovery, ...invalid } }).success).toBe(false);
  });

  it('requires the exact successor and choice for recovery confirmation, not for a displaced attempt', () => {
    const successor = { epoch: 1, order: 0, automatic: false };
    const success = { ...pair, stamp: successor, attemptId, outcome: 'recovered' };
    const stale = { ...success, outcome: 'recovery_stale', dismissed: true };
    const displaced = { ...stale, outcome: 'recovery_displaced', stamp: { ...successor, epoch: 2, order: 3 } };
    for (const valid of [success, { ...success, outcome: 'recovery_retry' }, stale, displaced]) {
      expect(GuideReceiptSchema.parse(valid)).toEqual(valid);
    }
    for (const invalid of [
      { ...success, dismissed: true }, { ...success, attemptId: null }, { ...success, userId: nonce },
      { ...success, attemptId: attemptId.toUpperCase() }, { ...success, recoveryId: attemptId },
      { ...success, stamp: { ...successor, userId } }, { ...success, stamp: { ...successor, recoveryId: attemptId } },
      { ...stale, stamp: { ...successor, automatic: true } }, { ...stale, stamp: displaced.stamp },
      { ...displaced, stamp }, { ...success, outcome: 'retry' }, { ...success, stamp: { ...successor, order: 1 } },
    ]) expect(GuideReceiptSchema.safeParse(invalid).success).toBe(false);
  });

  it('keeps sparse legacy writes and both strict payloads; an old strict patch rejects the tag', () => {
    for (const onboardingState of [choice, completion, { completedAt: null }, { dismissed: false }]) {
      expect(UpdateSettingsSchema.parse({ onboardingState })).toEqual({ onboardingState });
    }
    expect(OnboardingStatePatchSchema.safeParse(choice).success).toBe(false);
    const legacy = { theme: 'paper', onboardingState: { firstAiQueryMade: false } };
    expect(UpdateSettingsSchema.parse({ ...legacy, unknown: 1 })).toEqual(legacy);
  });

  it.each(['unknown', 'theme', 'confluencePat', 'selectedSpaces', 'guideStamp', 'guideAction'])(
    'rejects a tagged sibling before stripping: %s', key => {
      expect(UpdateSettingsSchema.safeParse({ onboardingState: choice, [key]: null }).success).toBe(false);
    },
  );

  it('rejects missing, contradictory and forged controls, including false earned flags', () => {
    for (const onboardingState of [
      { guideAction }, { ...choice, guideAction: null }, { ...choice, guideStamp: stamp },
      { ...choice, completedAt: null }, { ...choice, firstAiQueryMade: true },
      { ...choice, guideAction: { ...guideAction, automatic: false } },
      { ...choice, guideAction: { ...guideAction, expectedUserId: 'user' } },
      { ...choice, guideAction: { ...guideAction, order: 0 } },
      { ...completion, completedAt: null }, { ...completion, completedAt: 'invalid' },
      { ...completion, dismissed: false }, { ...completion, pageCreatedOrEdited: false },
      { ...completion, guideAction: { ...completion.guideAction, base: { ...stamp, extra: 1 } } },
      { ...completion, guideAction: { ...completion.guideAction, base: { ...stamp, automatic: 0 } } },
    ]) expect(UpdateSettingsSchema.safeParse({ onboardingState }).success).toBe(false);
  });

  it('accepts only safe nonnegative integer counters on requests and receipts', () => {
    for (const key of ['epoch', 'order']) {
      for (const value of [-1, null, '1', 1.5, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER]) {
        const valid = value === Number.MAX_SAFE_INTEGER;
        const base = { ...stamp, [key]: value };
        for (const onboardingState of [
          { ...choice, guideAction: { ...guideAction, [key]: value } },
          { ...completion, guideAction: { ...completion.guideAction, base } },
        ]) expect(UpdateSettingsSchema.safeParse({ onboardingState }).success).toBe(valid);
        expect(GuideReceiptSchema.safeParse({ ...pair, outcome: 'retry', stamp: base }).success).toBe(valid);
      }
    }
  });

  it('keeps receipts closed and account refusal separate from current-state evidence', () => {
    const receipt = { ...pair, outcome: 'applied' };
    const recorded = { ...pair, outcome: 'completion', completion: 'recorded', hide: 'skipped' };
    for (const valid of [receipt, recorded]) expect(GuideReceiptSchema.parse(valid)).toEqual(valid);
    for (const invalid of [
      pair, { ...receipt, theme: 'paper' }, { ...receipt, userId: null }, { ...receipt, dismissed: 0 },
      { ...receipt, stamp: { ...stamp, order: 0 } }, { ...receipt, stamp: { ...stamp, automatic: true } },
      { ...recorded, hide: 'applied' }, { ...recorded, completion: 'unknown' },
      { ...recorded, hide: 'applied', completion: 'already_present', dismissed: true, stamp: { ...stamp, automatic: true } },
    ]) expect(GuideReceiptSchema.safeParse(invalid).success).toBe(false);
    const refusal = { code: 'guide_account_mismatch' };
    expect(GuideRefusalSchema.parse(refusal)).toEqual(refusal);
    expect(GuideRefusalSchema.safeParse({ ...refusal, ...pair }).success).toBe(false);
    expect(GuideReceiptSchema.safeParse(refusal).success).toBe(false);
    expect(GuideReceiptSchema.safeParse({
      ...recorded, dismissed: true, stamp: { ...stamp, automatic: true },
    }).success).toBe(false);
  });
});
