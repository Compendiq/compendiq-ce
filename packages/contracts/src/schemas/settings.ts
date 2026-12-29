import { z } from 'zod';

/** Valid keys for custom system prompt overrides. */
export const CUSTOM_PROMPT_KEYS = [
  'improve_grammar',
  'improve_structure',
  'improve_clarity',
  'improve_technical',
  'improve_completeness',
  'generate',
  'generate_spec',
  'generate_guide',
  'generate_notes',
  'generate_postmortem',
  'generate_architecture',
  'generate_runbook',
  'generate_howto',
  'generate_troubleshooting',
] as const;
export type CustomPromptKey = (typeof CUSTOM_PROMPT_KEYS)[number];

// #1402 (review r1): the shape shared by the read side (defaulted, below) and
// the write side (NOT defaulted — see CustomPromptsSchema's comment for why a
// defaulted shape can't be reused for PUT).
const customPromptsShape = Object.fromEntries(
  CUSTOM_PROMPT_KEYS.map((k) => [k, z.string().max(5000).optional()]),
) as { [K in CustomPromptKey]: z.ZodOptional<z.ZodString> };

export const CustomPromptsSchema = z.object(customPromptsShape).strict().default({});
export type CustomPrompts = Partial<Record<CustomPromptKey, string>>;

// #1402 (review r1) / #1436: the write-side counterpart, deliberately NOT
// `CustomPromptsSchema` and NOT `CustomPromptsSchema.optional()`. In zod v4,
// wrapping a schema in `.optional()` does not strip that schema's OWN
// `.default({})` — `UpdateSettingsSchema.parse({ onboardingState: {...} })`
// (no `customPrompts` key in the input) resolved to
// `{ customPrompts: {}, onboardingState: {...} }`, so
// `body.customPrompts !== undefined` was true on EVERY PUT, including one
// that only meant to patch `onboardingState`, and the route then overwrote
// `custom_prompts` with `'{}'` — silently wiping every saved custom prompt.
// This schema has no field-level default, so an absent key resolves to
// `undefined` and `JSON.stringify` (and thus the `!== undefined` guard in
// settings.ts) correctly treats it as "not sent". Verified via probe: parsing
// `{ onboardingState: {...} }` through this schema keeps `customPrompts`
// absent from the result, where the old `CustomPromptsSchema.optional()`
// materialised it.
export const CustomPromptsPatchSchema = z.object(customPromptsShape).strict();

export const InlineCompletionDelaySchema = z.enum([
  'fast',
  'balanced',
  'deliberate',
  'manual',
]);
export type InlineCompletionDelay = z.infer<typeof InlineCompletionDelaySchema>;

export const InlineCompletionModeSchema = z.enum(['word', 'full']);
export type InlineCompletionMode = z.infer<typeof InlineCompletionModeSchema>;

/** Hunspell language ids served from /app/data/client-models/hunspell/ (#1418). */
export const ClientSpellcheckLanguageSchema = z.enum(['en_US', 'de_DE']);
export type ClientSpellcheckLanguage = z.infer<typeof ClientSpellcheckLanguageSchema>;
export const ClientSpellcheckLanguagesSchema = z.array(ClientSpellcheckLanguageSchema);

// #1402 (phase 1/3): per-user onboarding checklist state. Deliberately
// narrower than the issue's literal draft — `patConfigured` and
// `spacesSelected` are NOT persisted here because both are safely derivable
// client-side from `hasConfluencePat` / `selectedSpaces.length > 0` (already
// on SettingsResponseSchema below). A stored boolean for either would drift
// from the truth the moment a user disconnects their PAT (precedent: merged
// PR #1142, "remove derived, fabricated and unreadable UI from the app
// surfaces").
export const OnboardingStateSchema = z.object({
  firstAiQueryMade: z.boolean().default(false),
  shortcutsModalViewed: z.boolean().default(false),
  pageCreatedOrEdited: z.boolean().default(false),
  dismissed: z.boolean().default(false),
  completedAt: z.string().datetime().nullable().default(null),
});
export type OnboardingState = z.infer<typeof OnboardingStateSchema>;

// #1402: the write-side counterpart, deliberately NOT `OnboardingStateSchema.partial()`.
// In zod v4, `.partial()` only wraps each field in `.optional()` — it does not
// strip a field's own `.default()` — so a missing key still resolves through
// that default and reappears in the parsed object (verified: parsing `{ a:
// true }` through `z.object({ a: z.boolean().default(false), b:
// z.boolean().default(false) }).partial()` yields `{ a: true, b: false }`, not
// `{ a: true }`). Stringifying that into `PUT /settings`'s JSONB merge would
// write every OTHER flag back to its default on every single-key patch —
// exactly the overwrite bug the merge operator exists to prevent. Plain
// `.optional()` with no field-level default is the schema that actually drops
// unset keys, so JSON.stringify omits them and the JSONB `||` merge leaves
// sibling keys untouched.
export const OnboardingStatePatchSchema = z.object({
  firstAiQueryMade: z.boolean().optional(),
  shortcutsModalViewed: z.boolean().optional(),
  pageCreatedOrEdited: z.boolean().optional(),
  dismissed: z.boolean().optional(),
  completedAt: z.string().datetime().nullable().optional(),
}).strict();
export type OnboardingStatePatch = z.infer<typeof OnboardingStatePatchSchema>;

const counter = z.int().nonnegative();
export const GuideStampSchema = z.strictObject({
  epoch: counter,
  order: counter,
  automatic: z.boolean(),
});
export type GuideStamp = z.infer<typeof GuideStampSchema>;

// Correlation, never authority. The decimal and bit have one spelling; each
// attempt (including a replacement after a proven loss) has a fresh nonce.
const attemptId = z.string().max(92).regex(
  /^[0-9a-f-]{36}:(0|[1-9][0-9]{0,15}):[01]:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
);

const guideAction = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('choice'),
    expectedUserId: z.uuid(),
    epoch: counter,
    order: counter.positive(),
  }),
  z.strictObject({
    kind: z.literal('completion'),
    expectedUserId: z.uuid(),
    base: GuideStampSchema,
  }),
  z.strictObject({
    kind: z.literal('recover'),
    expectedUserId: z.uuid(),
    baseEpoch: counter,
    attemptId,
  }),
]);

// Keep the tag inside the historically strict patch: an older server must
// reject it, not silently turn an ordered choice into an unordered one.
const guidePatch = OnboardingStatePatchSchema.extend({
  guideAction: guideAction.optional(),
}).refine(({ guideAction: action, dismissed, completedAt, ...flags }) => {
  if (!action) return true;
  if (action.kind !== 'completion') {
    if (dismissed === undefined || completedAt !== undefined || Object.keys(flags).length) return false;
    return action.kind === 'choice'
      || action.attemptId.startsWith(`${action.expectedUserId}:${action.baseEpoch}:${Number(dismissed)}:`);
  }
  return dismissed === true && completedAt != null && Object.values(flags).every(value => value === true);
}, 'Invalid guide action fields');
export type GuidePatch = z.infer<typeof guidePatch>;

const pair = { userId: z.uuid(), dismissed: z.boolean(), stamp: GuideStampSchema };
export const GuideReceiptSchema = z.union([
  z.strictObject({ ...pair, outcome: z.enum(['applied', 'retry', 'conflict']) })
    .refine(r => !r.stamp.automatic && r.stamp.order > 0),
  z.strictObject({ ...pair, outcome: z.literal('superseded') }),
  z.strictObject({
    ...pair, attemptId,
    outcome: z.enum(['recovered', 'recovery_retry', 'recovery_stale', 'recovery_displaced']),
  }).refine(r => {
    const [owner, base, bit] = r.attemptId.split(':');
    if (owner !== r.userId || !(Number(base) < r.stamp.epoch)) return false;
    if (r.outcome === 'recovery_displaced') return true;
    if (r.stamp.epoch - 1 !== Number(base) || r.stamp.order !== 0 || r.stamp.automatic) return false;
    return r.outcome === 'recovery_stale' || r.dismissed === (bit === '1');
  }),
  z.strictObject({
    ...pair,
    outcome: z.literal('completion'),
    completion: z.enum(['recorded', 'already_present']),
    hide: z.enum(['applied', 'skipped']),
  }).refine(r => r.completion === 'recorded' ? (r.hide === 'applied') === r.stamp.automatic : r.hide === 'skipped'),
]).refine(r => !r.stamp.automatic || r.dismissed);
export type GuideReceipt = z.infer<typeof GuideReceiptSchema>;

export const GuideRefusalSchema = z.strictObject({
  code: z.enum(['guide_account_mismatch', 'guide_state_invalid', 'guide_epoch_exhausted',
    'guide_future', 'guide_order_gap']),
});
export type GuideRefusal = z.infer<typeof GuideRefusalSchema>;

export const UserSettingsSchema = z.object({
  confluenceUrl: z.string().url().nullable(),
  // #1623: FALSE = standalone mode. Not a credential state — the URL/PAT
  // above are retained across a toggle, and `confluenceConnected` on the
  // response schema still reports whether credentials exist.
  confluenceEnabled: z.boolean(),
  confluencePat: z.string().nullable(), // Only sent on update, never returned
  selectedSpaces: z.array(z.string()),
  theme: z.string(),
  syncIntervalMin: z.number().int().min(1).max(1440),
  showSpaceHomeContent: z.boolean(),
  customPrompts: CustomPromptsSchema.optional(),
  inlineCompletionEnabled: z.boolean(),
  inlineCompletionDelay: InlineCompletionDelaySchema,
  inlineCompletionMode: InlineCompletionModeSchema,
  inlineCompletionCodeOnly: z.boolean(),
  // #1418 — on-device WebGPU + Hunspell. Defaults live on the columns, not
  // here: a field-level default on the patch schema would wipe siblings.
  clientInferenceEnabled: z.boolean(),
  clientInferenceWithoutServer: z.boolean(),
  clientSpellcheckEnabled: z.boolean(),
  clientSpellcheckLanguages: ClientSpellcheckLanguagesSchema,
  onboardingState: OnboardingStateSchema,
});

// Inspect the original envelope before the legacy object strips unknown
// settings. Even an unrecognised sibling must not ride along on a tagged PUT.
export const UpdateSettingsSchema = z.preprocess((input, ctx) => {
  if (input && typeof input === 'object') {
    const patch = 'onboardingState' in input && input.onboardingState;
    const tagged = patch && typeof patch === 'object' && 'guideAction' in patch;
    if ('guideStamp' in input || 'guideAction' in input || (tagged && Object.keys(input).length !== 1)) {
      ctx.addIssue({ code: 'custom', message: 'Invalid guide save envelope' });
    }
  }
  return input;
}, z.object({
  confluenceUrl: z.string().url().nullable().optional(),
  confluencePat: z.string().nullable().optional(),
  // #1623: the toggle. Optional like every other key here — an omitted key
  // must leave the column alone.
  confluenceEnabled: z.boolean().optional(),
  selectedSpaces: z.array(z.string()).optional(),
  theme: z.string().optional(),
  syncIntervalMin: z.number().int().min(1).max(1440).optional(),
  showSpaceHomeContent: z.boolean().optional(),
  // #1402 (review r1) / #1436: CustomPromptsPatchSchema, not CustomPromptsSchema — see
  // its comment above for why the defaulted schema silently wipes every
  // saved custom prompt on a PUT that never sent this key.
  customPrompts: CustomPromptsPatchSchema.optional(),
  inlineCompletionEnabled: z.boolean().optional(),
  inlineCompletionDelay: InlineCompletionDelaySchema.optional(),
  inlineCompletionMode: InlineCompletionModeSchema.optional(),
  inlineCompletionCodeOnly: z.boolean().optional(),
  // #1418: no field-level defaults — an omitted key must stay absent so a
  // PUT of an unrelated editor pref cannot reset these columns.
  clientInferenceEnabled: z.boolean().optional(),
  clientInferenceWithoutServer: z.boolean().optional(),
  clientSpellcheckEnabled: z.boolean().optional(),
  clientSpellcheckLanguages: ClientSpellcheckLanguagesSchema.optional(),
  // #771: true → record dismissal of the Confluence-PAT onboarding banner
  // (server stores NOW() in user_settings.confluence_pat_prompt_dismissed_at);
  // false → clear the dismissal so the banner can reappear.
  confluencePatPromptDismissed: z.boolean().optional(),
  // #1402: partial-patch semantics — a caller sends the one key it wants to
  // flip (e.g. { firstAiQueryMade: true }), never the whole object. The route
  // merges this at the top level (Postgres JSONB `||`), never overwrites.
  // OnboardingStatePatchSchema, not OnboardingStateSchema.partial() — see the
  // comment on OnboardingStatePatchSchema above for why the latter reintroduces
  // the overwrite bug this field exists to avoid.
  onboardingState: guidePatch.optional(),
}));

export const SettingsResponseSchema = z.object({
  confluenceUrl: z.string().url().nullable(),
  hasConfluencePat: z.boolean(), // Never expose the actual PAT
  selectedSpaces: z.array(z.string()),
  theme: z.string(),
  syncIntervalMin: z.number(),
  confluenceConnected: z.boolean(),
  // #1623: whether the Confluence integration is on for this user. FALSE is
  // standalone mode: every feature keeps working on the local corpus, nothing
  // syncs. Independent of `confluenceConnected` above, which only says
  // whether credentials are stored — a user can be connected and disabled.
  confluenceEnabled: z.boolean(),
  showSpaceHomeContent: z.boolean(),
  customPrompts: CustomPromptsSchema,
  inlineCompletionEnabled: z.boolean(),
  inlineCompletionDelay: InlineCompletionDelaySchema,
  inlineCompletionMode: InlineCompletionModeSchema,
  inlineCompletionCodeOnly: z.boolean(),
  clientInferenceEnabled: z.boolean(),
  clientInferenceWithoutServer: z.boolean(),
  /**
   * Read-only copy of `admin_settings.client_inference_enabled`. Authors
   * cannot turn the worker on against a disabled admin flag (SPEC-001).
   */
  clientInferenceAdminEnabled: z.boolean(),
  clientSpellcheckEnabled: z.boolean(),
  clientSpellcheckLanguages: ClientSpellcheckLanguagesSchema,
  // #771: whether the user dismissed the Confluence-PAT onboarding banner.
  // Derived server-side from confluence_pat_prompt_dismissed_at IS NOT NULL —
  // the timestamp itself is never exposed.
  confluencePatPromptDismissed: z.boolean(),
  // #1402: always fully defaulted, including for a row that predates this
  // migration or predates a given flag — the route parses the stored `{}` (or
  // partial object) through OnboardingStateSchema on every read.
  onboardingState: OnboardingStateSchema,
  guideStamp: GuideStampSchema.extend({ userId: z.uuid() }).optional(),
});

export const SyncProgressSchema = z.object({
  current: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  space: z.string().optional(),
});

export const UserSyncStatusSchema = z.object({
  userId: z.string(),
  status: z.enum(['idle', 'syncing', 'embedding', 'error']),
  progress: SyncProgressSchema.optional(),
  lastSynced: z.string().datetime().optional(),
  error: z.string().optional(),
});

export const AssetSyncCountsSchema = z.object({
  expected: z.number().int().nonnegative(),
  cached: z.number().int().nonnegative(),
  missing: z.number().int().nonnegative(),
});

export const SyncOverviewSpaceSchema = z.object({
  spaceKey: z.string(),
  spaceName: z.string(),
  status: z.enum(['not_synced', 'syncing', 'healthy', 'degraded']),
  lastSynced: z.string().datetime().nullable(),
  pageCount: z.number().int().nonnegative(),
  pagesWithAssets: z.number().int().nonnegative(),
  pagesWithIssues: z.number().int().nonnegative(),
  images: AssetSyncCountsSchema,
  drawio: AssetSyncCountsSchema,
});

export const SyncOverviewIssueSchema = z.object({
  pageId: z.string(),
  pageTitle: z.string(),
  spaceKey: z.string(),
  missingImages: z.number().int().nonnegative(),
  missingDrawio: z.number().int().nonnegative(),
  missingFiles: z.array(z.string()),
});

export const SyncOverviewResponseSchema = z.object({
  sync: UserSyncStatusSchema,
  totals: z.object({
    selectedSpaces: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
    pagesWithAssets: z.number().int().nonnegative(),
    pagesWithIssues: z.number().int().nonnegative(),
    healthyPages: z.number().int().nonnegative(),
    images: AssetSyncCountsSchema,
    drawio: AssetSyncCountsSchema,
  }),
  spaces: z.array(SyncOverviewSpaceSchema),
  issues: z.array(SyncOverviewIssueSchema),
});

export const TestConfluenceSchema = z.object({
  url: z.string().url(),
  // Optional: if omitted the backend uses the stored encrypted PAT
  pat: z.string().min(1).optional(),
});

export type UserSettings = z.infer<typeof UserSettingsSchema>;
export type UpdateSettingsInput = z.infer<typeof UpdateSettingsSchema>;
export type SettingsResponse = z.infer<typeof SettingsResponseSchema>;
export type TestConfluenceInput = z.infer<typeof TestConfluenceSchema>;
export type UserSyncStatus = z.infer<typeof UserSyncStatusSchema>;
export type AssetSyncCounts = z.infer<typeof AssetSyncCountsSchema>;
export type SyncOverviewSpace = z.infer<typeof SyncOverviewSpaceSchema>;
export type SyncOverviewIssue = z.infer<typeof SyncOverviewIssueSchema>;
export type SyncOverviewResponse = z.infer<typeof SyncOverviewResponseSchema>;
