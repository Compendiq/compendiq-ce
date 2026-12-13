import { z } from 'zod';
import { PageIconSchema } from './page-icon.js';
import { PagePrimaryKeySchema } from './page-id.js';
import {
  PageFreezeDetailFieldsSchema,
  PageFreezeSummaryFieldsSchema,
  PageRevisionSchema,
} from './page-baselines.js';
import {
  AiPolicyFilterSchema,
  AiPolicyInputSchema,
  AiPolicySchema,
  PageAiPolicyDetailFieldsSchema,
  PageAiPolicyWorkerFieldsSchema,
} from './ai-policy.js';

export const PageTypeEnum = z.enum(['page', 'folder']);
export type PageType = z.infer<typeof PageTypeEnum>;

/**
 * Worker stage statuses. `policy_blocked` is the article-AI-policy outcome
 * (#281, migration 135): the stage was refused by the page's `aiPolicy` or by
 * provider locality and is NOT a failure to retry — the reason sits in
 * `ai_policy_block_reason`. Every status CHECK on `pages` admits it, so the
 * wire enums must too or a blocked page cannot be parsed at all.
 */
export const PageEmbeddingStatusEnum = z.enum(['not_embedded', 'embedding', 'embedded', 'failed', 'policy_blocked']);
export type PageEmbeddingStatus = z.infer<typeof PageEmbeddingStatusEnum>;

export const PageQualityStatusEnum = z.enum(['pending', 'analyzing', 'analyzed', 'failed', 'skipped', 'policy_blocked']);
export type PageQualityStatus = z.infer<typeof PageQualityStatusEnum>;

export const PageSummaryStatusEnum = z.enum(['pending', 'summarizing', 'summarized', 'failed', 'skipped', 'policy_blocked']);
export type PageSummaryStatus = z.infer<typeof PageSummaryStatusEnum>;

export const PageSourceEnum = z.enum(['confluence', 'standalone']);
export type PageSource = z.infer<typeof PageSourceEnum>;

export const PageVisibilityEnum = z.enum(['private', 'shared']);
export type PageVisibility = z.infer<typeof PageVisibilityEnum>;

export const ConnectionReasonSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('explicit_link'),
    direction: z.enum(['incoming', 'outgoing']),
  }).strict(),
  z.object({
    type: z.literal('parent_child'),
    direction: z.enum(['parent', 'child']),
  }).strict(),
  z.object({
    type: z.literal('embedding_similarity'),
    score: z.number().min(0).max(1),
  }).strict(),
  z.object({
    type: z.literal('label_overlap'),
    labels: z.array(z.string().min(1)),
    score: z.number().min(0).max(1),
  }).strict(),
]);
export type ConnectionReason = z.infer<typeof ConnectionReasonSchema>;

export const ConnectionItemSchema = z.object({
  pageId: z.string().regex(/^[1-9]\d*$/),
  title: z.string(),
  reasons: z.array(ConnectionReasonSchema).min(1),
}).strict();
export type ConnectionItem = z.infer<typeof ConnectionItemSchema>;

export const PageConnectionsSchema = z.object({
  linked: z.array(ConnectionItemSchema),
  section: z.array(ConnectionItemSchema),
  related: z.array(ConnectionItemSchema).max(5),
}).strict();
export type PageConnections = z.infer<typeof PageConnectionsSchema>;

const ConnectionVisitSchema = z.object({
  event: z.literal('impression'),
  visitId: z.string().uuid(),
}).strict();

const ConnectionClickSchema = z.object({
  event: z.literal('connection_click'),
  visitId: z.string().uuid(),
  targetPageId: z.string().regex(/^[1-9]\d*$/)
    .refine((id) => PagePrimaryKeySchema.safeParse(id).success, 'Invalid page ID'),
  group: z.enum(['linked', 'section', 'related']),
}).strict();

const ConnectionGraphLaunchSchema = z.object({
  event: z.literal('graph_launch'),
  visitId: z.string().uuid(),
}).strict();

export const ConnectionEventSchema = z.discriminatedUnion('event', [
  ConnectionVisitSchema,
  ConnectionClickSchema,
  ConnectionGraphLaunchSchema,
]);
export type ConnectionEvent = z.infer<typeof ConnectionEventSchema>;

export const PageSummarySchema = z.object({
  id: z.union([z.string(), z.number()]),
  spaceKey: z.string().nullable(),
  title: z.string(),
  pageType: PageTypeEnum.default('page'),
  author: z.string().nullable(),
  lastModifiedAt: z.coerce.date().nullable(),
  lastSynced: z.coerce.date(),
  version: z.number(),
  parentId: z.string().nullable(),
  labels: z.array(z.string()),
  embeddingDirty: z.boolean(),
  embeddingStatus: PageEmbeddingStatusEnum.default('not_embedded'),
  embeddedAt: z.coerce.date().nullable().optional(),
  embeddingError: z.string().nullable().optional(),
  qualityScore: z.number().nullable().optional(),
  qualityStatus: PageQualityStatusEnum.nullable().optional(),
  qualityCompleteness: z.number().nullable().optional(),
  qualityClarity: z.number().nullable().optional(),
  qualityStructure: z.number().nullable().optional(),
  qualityAccuracy: z.number().nullable().optional(),
  qualityReadability: z.number().nullable().optional(),
  qualitySummary: z.string().nullable().optional(),
  qualityAnalyzedAt: z.coerce.date().nullable().optional(),
  qualityError: z.string().nullable().optional(),
  summaryStatus: PageSummaryStatusEnum.default('pending').optional(),
  source: PageSourceEnum.default('confluence'),
  visibility: PageVisibilityEnum.default('shared'),
  createdByUserId: z.union([z.string(), z.number()]).nullable().optional(),
  deletedAt: z.string().nullable().optional(),
  confluenceId: z.string().nullable().optional(),
  icon: PageIconSchema.nullable().optional(),
  ...PageFreezeSummaryFieldsSchema.shape,
  /**
   * Article AI policy on the LIST wire (#283): the stored policy and its
   * revision, so a bulk policy action can send the compare-and-set key for
   * every selected row without a detail round-trip each. Optional: a server
   * that predates the fields sends none, and absent is unknown, never `all`.
   */
  aiPolicy: AiPolicySchema.optional(),
  aiPolicyRevision: z.number().int().nonnegative().optional(),
  /** Worker block reason / blocked stages / recovering (#281/#283). */
  ...PageAiPolicyWorkerFieldsSchema.shape,
});

/**
 * The content an editor's work is based on (#2175): the row's
 * `content_revision` and the SHA-256 of `utf8(title) ‖ 0x00 ‖ utf8(bodyHtml)`
 * of the title and body in the same reply. `GET /pages/:id` and a successful
 * `PUT /pages/:id` answer it; the editor sends it back with its next save. A
 * save is refused only when the revision moved AND the digest differs, so a
 * label, icon or attachment write between read and save is not a conflict.
 * It is an optimistic check and never authority. The revision is a decimal
 * string: a 64-bit counter does not survive a JSON number.
 */
export const PageEditBaseSchema = z.object({
  contentRevision: PageRevisionSchema,
  contentDigest: z.string().regex(/^[a-f0-9]{64}$/, 'Expected a lowercase SHA-256 digest'),
}).strict();
export type PageEditBase = z.infer<typeof PageEditBaseSchema>;

export const PageDetailSchema = PageSummarySchema.extend({
  bodyHtml: z.string(),
  renderedBodyHtml: z.string().nullable(),
  bodyText: z.string(),
  hasChildren: z.boolean().default(false),
  /**
   * The descendants of this page that a trash by THE CALLING USER would move:
   * live, `source = 'standalone'`, created by the caller, the page itself
   * excluded (#1636). It carries every guard `DELETE /api/pages/:id`'s cascade
   * carries, because a count that named rows the request leaves alone is the
   * over-promise this field exists to prevent — Confluence owns a synced row's
   * lifecycle, and another user's article inside the subtree is not the
   * caller's to trash.
   *
   * It is NOT "the rows the tree shows": `hasChildren` is that question, and it
   * can be true with a count of 0 (a Confluence-sourced or another user's
   * subtree). Clients must READ this rather than derive a count from the page
   * tree: the tree is space/visibility filtered, may be mid-load, and cannot
   * know what the server will delete. Optional so a cached payload written
   * before #1636 still parses; treat absent as unknown and promise nothing.
   */
  descendantCount: z.number().int().nonnegative().optional(),
  summaryHtml: z.string().nullable().optional(),
  summaryGeneratedAt: z.coerce.date().nullable().optional(),
  summaryModel: z.string().nullable().optional(),
  summaryError: z.string().nullable().optional(),
  hasDraft: z.boolean().default(false),
  draftUpdatedAt: z.coerce.date().nullable().optional(),
  verifiedAt: z.coerce.date().nullable().optional(),
  collabSessionActive: z.boolean().optional(),
  ...PageFreezeDetailFieldsSchema.omit({
    isFrozen: true,
    baselineId: true,
    frozenVersion: true,
  }).shape,
  /** Describes `title` and `bodyHtml` of this reply (#2175). Absent on a server that predates it. */
  editBase: PageEditBaseSchema.optional(),
  /** Article AI policy (#280): `aiPolicy`, `aiPolicyRevision`, `canChangeAiPolicy`, `aiPolicyActivation`. */
  ...PageAiPolicyDetailFieldsSchema.shape,
});

export const CreatePageSchema = z.object({
  spaceKey: z.string().min(1).optional(),
  title: z.string().min(1).max(500),
  bodyHtml: z.string(),
  parentId: z.union([z.string(), z.number()]).transform(String).optional(),
  pageType: PageTypeEnum.optional().default('page'),
  source: PageSourceEnum.optional(),
  visibility: PageVisibilityEnum.optional().default('shared'),
  /**
   * Labels to apply at creation (#1133). Carried here rather than applied by a
   * follow-up `PUT /pages/:id/labels` because the id this route returns is
   * ambiguous: for a Confluence create it is the *Confluence content id*, which
   * may be numeric, and the labels route treats an in-range numeric id as a
   * database primary key — so the follow-up could silently label a different page.
   *
   * Bounds mirror the Markdown-import route the front-matter comes from.
   */
  labels: z.array(z.string().min(1).max(100)).max(50).optional(),
  /**
   * Explicit article AI policy at creation (#280). Stored in the same
   * transaction as the row; never looser than what `labels` spell out.
   * `no_ai` is accepted as an input alias of `none`.
   */
  aiPolicy: AiPolicyInputSchema.optional(),
});

export const UpdatePageSchema = z.object({
  title: z.string().min(1).max(500),
  bodyHtml: z.string(),
  version: z.number().int().positive().optional(),
  /**
   * The `editBase` the editor's content is based on (#2175). Absent keeps the
   * version fence only, for clients and sessions that predate the field.
   */
  editBase: PageEditBaseSchema.optional(),
  visibility: PageVisibilityEnum.optional(),
  /**
   * Explicit article AI policy change applied in the same transaction as the
   * content write (#280). Requires policy authority. `expectedRevision` is the
   * frozen compare-and-set key shared with `PUT /pages/:id/ai-policy`
   * (`aiPolicyRevision` from the page detail) and is REQUIRED whenever
   * `aiPolicy` is sent — a stale value is 409 `ai_policy_conflict`. Sending
   * one without the other is refused BY THE ROUTE as a 422
   * `ai_policy_revision_required` (not a schema-shape 400), so the pairing
   * is not enforced here; `isAiPolicyUpdatePaired` is the shared predicate.
   */
  aiPolicy: AiPolicyInputSchema.optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
});

/**
 * Reply of a successful `PUT /api/pages/:id`. `editBase` describes the title
 * and body the row holds after the write, which a Confluence save may have
 * normalized; it is the base of the editor's next save (#2175).
 */
export const UpdatePageResponseSchema = z.object({
  id: z.number().int(),
  title: z.string(),
  version: z.number().int().positive(),
  source: PageSourceEnum,
  editBase: PageEditBaseSchema.optional(),
});
export type UpdatePageResponse = z.infer<typeof UpdatePageResponseSchema>;

/** True when `aiPolicy` and `expectedRevision` are both present or both absent. */
export function isAiPolicyUpdatePaired(value: { aiPolicy?: unknown; expectedRevision?: unknown }): boolean {
  return (value.aiPolicy === undefined) === (value.expectedRevision === undefined);
}

/**
 * Body for POST /api/pages/:id/versions/:version/restore.
 *
 * `version` is the optimistic-concurrency guard: the live page version the
 * client believed it was reverting from. If the page has since advanced, the
 * server returns 409 — same contract as {@link UpdatePageSchema}. It is the
 * *current* version, not the target snapshot (which comes from the URL param).
 */
export const RestoreVersionSchema = z.object({
  version: z.number().int().positive().optional(),
});
export type RestoreVersionInput = z.infer<typeof RestoreVersionSchema>;

/** The kinds of Confluence detail a version restore can recover (#2146). */
export const RESTORE_CARRIER_KINDS = ['macro.code', 'macro.status', 'macro.toc', 'link', 'emoticon'] as const;
export type RestoreCarrierKind = (typeof RESTORE_CARRIER_KINDS)[number];

/**
 * Why a version restored to Confluence may be missing details Confluence held
 * for it (#2146): macro parameters, emoticons and link targets that a version
 * saved before v0.10.0 does not carry.
 *
 * - `partial` / `unmatched`: the version's own Confluence storage was read
 *   and some details could not be attached; `details` holds, per kind, how
 *   many were left out.
 * - `unverified`: the restore could not check the version against Confluence
 *   and sent it as saved. `details` is empty: nothing is known about what, if
 *   anything, is missing.
 */
export const RestoreCarrierWarningSchema = z.object({
  status: z.enum(['partial', 'unverified']),
  reason: z.enum([
    'unmatched',
    'no_provenance',
    'provenance_mismatch',
    'evidence_unavailable',
    'evidence_unreadable',
    'too_large',
    'unsupported_content',
  ]),
  details: z.array(z.object({
    kind: z.enum(RESTORE_CARRIER_KINDS),
    count: z.number().int().positive(),
  })).max(RESTORE_CARRIER_KINDS.length),
}).refine(
  (warning) => (warning.status === 'partial'
    ? warning.reason === 'unmatched' && warning.details.length > 0
    : warning.reason !== 'unmatched' && warning.details.length === 0),
  { message: 'A partial warning lists what was left out; an unverified one lists nothing' },
);
export type RestoreCarrierWarning = z.infer<typeof RestoreCarrierWarningSchema>;

/** Response shape of a successful version restore. */
export const RestoreVersionResponseSchema = z.object({
  id: z.number(),
  title: z.string(),
  version: z.number(),
  restoredFrom: z.number(),
  source: PageSourceEnum,
  pushedToConfluence: z.boolean(),
  /** #2146: present only on a restore sent to Confluence that may be missing details. */
  carrierWarning: RestoreCarrierWarningSchema.optional(),
});
export type RestoreVersionResponse = z.infer<typeof RestoreVersionResponseSchema>;

// ── Hybrid / semantic search ──────────────────────────────────────────────────

export const SearchModeEnum = z.enum(['keyword', 'semantic', 'hybrid']);
export type SearchMode = z.infer<typeof SearchModeEnum>;

/** Shared query schema for the GET /api/search endpoint's mode parameter. */
export const SearchHybridQuerySchema = z.object({
  q: z.string().min(1).max(500),
  mode: SearchModeEnum.default('keyword'),
  spaceKey: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(20).default(10),
  /**
   * #283 Library AI-policy filter. Absent = all articles (no filter). This
   * narrows WHICH readable pages come back; it never changes whether a
   * `none`/`local_only` page is readable or lexically findable — an
   * unfiltered search still returns them.
   */
  aiPolicy: AiPolicyFilterSchema.optional(),
});
export type SearchHybridQuery = z.infer<typeof SearchHybridQuerySchema>;

/** Shape of a single search result returned by the hybrid endpoint. */
export const SearchResultItemSchema = z.object({
  id: z.union([z.string(), z.number()]),
  title: z.string(),
  spaceKey: z.string().nullable(),
  excerpt: z.string(),
  score: z.number(),
  icon: PageIconSchema.nullable().optional(),
  ...PageFreezeSummaryFieldsSchema.shape,
});
export type SearchResultItem = z.infer<typeof SearchResultItemSchema>;

/**
 * PostgreSQL-safe calendar dates or qualified timestamps, kept as raw strings.
 * Match microsecond precision and offset/year limits without changing bounds
 * or cache identity; a date-only upper bound remains session-local midnight.
 */
export const PageDateFilterSchema = z.union([
  z.string().date(),
  z.string().datetime({ offset: true })
    .regex(
      /(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/,
      'UTC offset must be between -15:59 and +15:59',
    )
    .refine(
      (value) => !/\.\d{7}/.test(value),
      'Use at most 6 fractional-second digits',
    ),
]).refine(
  (value) => !value.startsWith('0000-'),
  'Year must be between 0001 and 9999',
).refine(
  (value) => !/\s/.test(value),
  'Date filters must not contain whitespace',
);

export const PageListQuerySchema = z.object({
  spaceKey: z.string().optional(),
  search: z.string().optional(),
  author: z.string().optional(),
  labels: z.string().optional(), // comma-separated label names
  freshness: z.enum(['fresh', 'recent', 'aging', 'stale']).optional(),
  embeddingStatus: z.enum(['pending', 'done']).optional(),
  qualityMin: z.coerce.number().int().min(0).max(100).optional(),
  qualityMax: z.coerce.number().int().min(0).max(100).optional(),
  qualityStatus: PageQualityStatusEnum.optional(),
  source: PageSourceEnum.optional(),
  visibility: PageVisibilityEnum.optional(),
  /** #283 — see SearchHybridQuerySchema.aiPolicy. Absent means no filter. */
  aiPolicy: AiPolicyFilterSchema.optional(),
  dateFrom: PageDateFilterSchema.optional(),
  dateTo: PageDateFilterSchema.optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  sort: z.enum(['title', 'modified', 'author', 'quality', 'relevance']).default('title'),
});

export type PageSummary = z.infer<typeof PageSummarySchema>;
export type PageDetail = z.infer<typeof PageDetailSchema>;
export type CreatePageInput = z.infer<typeof CreatePageSchema>;
export type UpdatePageInput = z.infer<typeof UpdatePageSchema>;
export const PageTreeItemSchema = z.object({
  id: z.union([z.string(), z.number()]),
  spaceKey: z.string().nullable(),
  title: z.string(),
  pageType: PageTypeEnum.default('page'),
  parentId: z.string().nullable(),
  labels: z.array(z.string()),
  lastModifiedAt: z.coerce.date().nullable(),
  icon: PageIconSchema.nullable().optional(),
  ...PageFreezeSummaryFieldsSchema.shape,
});

export const PageTreeQuerySchema = z.object({
  spaceKey: z.string().optional(),
});

export const SaveDraftSchema = z.object({
  title: z.string().min(1).max(500),
  bodyHtml: z.string(),
});

export const PublishDraftSchema = z.object({
  title: z.string().min(1).max(500).optional(),
  bodyHtml: z.string().optional(),
});

// ── Trash (GET /api/pages/trash) ──────────────────────────────────────────────

/**
 * One soft-deleted standalone article as it crosses the wire. The backend
 * stringifies the integer PK and serializes all dates to ISO strings
 * (same convention as {@link PageVersionSummarySchema} responses).
 * `autoPurgeAt` = `deletedAt` + the standalone-trash retention window, so the
 * Trash UI shows the same date the maintenance purge acts on.
 */
export const TrashItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  source: PageSourceEnum,
  visibility: PageVisibilityEnum,
  spaceKey: z.string().nullable(),
  spaceMissing: z.boolean(),
  deletedAt: z.string(),
  createdAt: z.string(),
  deletedBy: z.string(),
  autoPurgeAt: z.string(),
});
export type TrashItem = z.infer<typeof TrashItemSchema>;

/** Response shape of GET /api/pages/trash. */
export const TrashListResponseSchema = z.object({
  items: z.array(TrashItemSchema),
  total: z.number().int().nonnegative(),
});
export type TrashListResponse = z.infer<typeof TrashListResponseSchema>;

/** Optional caller-chosen destination when a trashed page's stored space is gone. */
export const RestorePageBodySchema = z.object({
  targetSpaceKey: z.string().min(1).optional(),
});
export type RestorePageBody = z.infer<typeof RestorePageBodySchema>;

// -- Relocate between a local space and Confluence (Issue #1123) --

/** Which system the article ends up in after the relocate. */
export const RelocateTargetEnum = z.enum(['confluence', 'local']);
export type RelocateTarget = z.infer<typeof RelocateTargetEnum>;

/**
 * A principal that gains or loses access as a result of a relocate. `label` is
 * display text (username / group name); `kind` distinguishes the well-known
 * pseudo-principals from real rows so the UI can render them differently.
 */
export const RelocatePrincipalSchema = z.object({
  kind: z.enum(['user', 'group', 'everyone', 'owner']),
  label: z.string(),
});
export type RelocatePrincipal = z.infer<typeof RelocatePrincipalSchema>;

/**
 * Who can read the article before vs. after the move (product decision 4 on
 * #1123: the access-model change is warned, then the target model applies —
 * no hybrid state). `gains`/`loses` are the resolved difference, capped by
 * `truncated` when a space has more assignments than the preview enumerates.
 */
export const RelocateAccessChangeSchema = z.object({
  from: z.string(),
  to: z.string(),
  gains: z.array(RelocatePrincipalSchema),
  loses: z.array(RelocatePrincipalSchema),
  truncated: z.boolean().default(false),
});

/**
 * Query for `GET /api/pages/:id/relocate/preview`. Both are optional: the
 * dialog fetches the preview once to render the counts, then re-fetches with
 * the user's chosen destination so `accessChange` names real principals rather
 * than describing the target model generically.
 */
export const RelocatePreviewQuerySchema = z.object({
  spaceKey: z.string().min(1).optional(),
  visibility: PageVisibilityEnum.optional(),
});
export type RelocatePreviewQuery = z.infer<typeof RelocatePreviewQuerySchema>;

/**
 * Response of `GET /api/pages/:id/relocate/preview` — everything the
 * confirmation dialog must state before the user commits.
 *
 * `localVersionCount` is the exact number of `page_versions` rows destroyed by
 * a move to Confluence; the caller must echo it back as
 * `acknowledgeDiscardedVersions`, so a generic "history will be lost" warning
 * cannot satisfy the confirmation.
 */
export const RelocatePreviewSchema = z.object({
  pageId: z.number().int().positive(),
  title: z.string(),
  source: PageSourceEnum,
  spaceKey: z.string().nullable(),
  confluenceId: z.string().nullable(),
  /** The only direction this page can move in, derived from its current source. */
  target: RelocateTargetEnum,
  /**
   * Direct children whose `parent_id` the move rewrites so the parent link
   * survives. The children themselves are **not** moved.
   */
  childCount: z.number().int().nonnegative(),
  /**
   * What the move does to the subtree, when `childCount > 0` (null otherwise).
   *
   * Children keep their own `source`, `space_key` and `path` while their
   * `parent_id` now points across the boundary — so they stay in the origin
   * space's tree with their parent no longer in it. A bare count cannot convey
   * that, and the confirmation dialog has no other way to learn it.
   */
  subtreeEffect: z
    .object({
      /** Space the children remain in after the move. */
      childrenRemainInSpaceKey: z.string().nullable(),
      /** Space the page itself ends up in. */
      pageMovesToSpaceKey: z.string().nullable(),
      /** True when those differ, i.e. the children visibly detach in the origin tree. */
      childrenDetachFromOriginTree: z.boolean(),
    })
    .nullable(),
  /** Attachments migrated between the two attachment stores. */
  attachmentCount: z.number().int().nonnegative(),
  /** Exact count to echo back in `acknowledgeDiscardedVersions`. 0 for a move to local. */
  localVersionCount: z.number().int().nonnegative(),
  accessChange: RelocateAccessChangeSchema,
  /** Confluence page deleted upstream by this move. Null for a move to Confluence. */
  upstreamDeletion: z
    .object({
      confluenceId: z.string(),
      spaceKey: z.string(),
      title: z.string(),
    })
    .nullable(),
});
export type RelocatePreview = z.infer<typeof RelocatePreviewSchema>;

/**
 * Body of `POST /api/pages/:id/relocate`.
 *
 * Every acknowledgement is a required, non-defaulted field: `z.literal(true)`
 * cannot be omitted, and the two echo-back fields are verified against live
 * state server-side (409 on mismatch). A client cannot blind-confirm a move
 * without naming what it destroys.
 */
export const RelocatePageSchema = z.discriminatedUnion('target', [
  z.object({
    target: z.literal('confluence'),
    /** Confluence space the article is published into. Chosen from a picker. */
    spaceKey: z.string().min(1),
    /**
     * Standalone `private`/`shared` visibility has no Confluence analogue —
     * after the move the space's RBAC governs access, which can widen it.
     */
    acknowledgeAccessChange: z.literal(true),
    /**
     * Exact `page_versions` count that will be discarded (decision 3). Verified
     * against the live count; a stale or guessed number is rejected with 409.
     */
    acknowledgeDiscardedVersions: z.number().int().nonnegative(),
  }),
  z.object({
    target: z.literal('local'),
    /** Target local space, or null for a space-less standalone article. */
    spaceKey: z.string().min(1).nullable().default(null),
    /**
     * Required, never inherited: Confluence has no visibility analogue, so the
     * caller must choose the standalone access model explicitly (decision 4).
     */
    visibility: PageVisibilityEnum,
    acknowledgeAccessChange: z.literal(true),
    /**
     * The Confluence page and space deleted upstream (decision 1). Both are
     * matched against the live row, so the confirmation names exactly what is
     * being destroyed rather than asserting a bare boolean.
     */
    confirmDeleteConfluencePage: z.object({
      confluenceId: z.string().min(1),
      /**
       * Deliberately NOT `.min(1)`: `pages.space_key` is nullable (migration
       * 029) and both the preview and the route encode that NULL as `''`, so
       * an empty string here is the no-space encoding rather than an omission.
       * A `.min(1)` rejects the body before the route can compare it, which
       * makes a space-less Confluence row impossible to relocate at all. The
       * confirmation's force comes from matching the live row, not from
       * non-emptiness.
       */
      spaceKey: z.string(),
    }),
  }),
]);
export type RelocatePageInput = z.infer<typeof RelocatePageSchema>;

/** Response of a successful `POST /api/pages/:id/relocate`. */
export const RelocatePageResponseSchema = z.object({
  pageId: z.number().int().positive(),
  source: PageSourceEnum,
  spaceKey: z.string().nullable(),
  confluenceId: z.string().nullable(),
  childrenRepointed: z.number().int().nonnegative(),
  versionsDiscarded: z.number().int().nonnegative(),
  attachmentsMigrated: z.number().int().nonnegative(),
  /**
   * False when the local side committed but the upstream Confluence delete
   * could not be confirmed. The article is safe either way; the Confluence
   * page may still exist and be re-imported by the next sync as a new row.
   */
  upstreamDeleted: z.boolean(),
  warnings: z.array(z.string()).default([]),
});
export type RelocatePageResponse = z.infer<typeof RelocatePageResponseSchema>;

// -- Duplicates & Export validation schemas (Issue #580) --

export const DuplicatesQuerySchema = z.object({
  threshold: z.coerce.number().min(0).max(1).default(0.15),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export const AdminDuplicatesQuerySchema = z.object({
  threshold: z.coerce.number().min(0).max(1).default(0.15),
});

export const BatchExportBodySchema = z.object({
  pageIds: z.array(PagePrimaryKeySchema).min(1).max(50),
});

export type DuplicatesQuery = z.infer<typeof DuplicatesQuerySchema>;
export type AdminDuplicatesQuery = z.infer<typeof AdminDuplicatesQuerySchema>;
export type BatchExportBody = z.infer<typeof BatchExportBodySchema>;

export type PageListQuery = z.infer<typeof PageListQuerySchema>;
export type PageTreeItem = z.infer<typeof PageTreeItemSchema>;
export type SaveDraftInput = z.infer<typeof SaveDraftSchema>;
export type PublishDraftInput = z.infer<typeof PublishDraftSchema>;
