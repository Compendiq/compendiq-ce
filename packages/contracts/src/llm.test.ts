import { describe, it, expect } from 'vitest';
import {
  LlmUsecaseSchema,
  LlmProviderInputSchema,
  UsecaseAssignmentsSchema,
  UsecaseDefaultSchema,
  UsecaseDefaultResponseSchema,
  UsecaseUnassignedSchema,
  UsecaseLocalitySchema,
  VisionCapabilityDetailSchema,
  usecaseAdmitsLocalOnly,
} from './llm.js';
import {
  AskRequestSchema,
  ImproveRequestSchema,
  GenerateRequestSchema,
  SummarizeRequestSchema,
  GenerateDiagramRequestSchema,
  AnalyzeQualityRequestSchema,
  InlineCompletionRequestSchema,
  InlineCompletionResponseSchema,
} from './schemas/llm.js';

describe('LlmUsecaseSchema', () => {
  it('accepts embedding as a valid use case', () => {
    expect(() => LlmUsecaseSchema.parse('embedding')).not.toThrow();
  });
  it('rejects unknown use cases', () => {
    expect(() => LlmUsecaseSchema.parse('bogus')).toThrow();
  });
  // #1618 stage 2 — the legacy image-embedding use case is retired: migration
  // 118 narrowed the DB CHECK, so an assignment row naming it is unreachable
  // from the API as well as from the table.
  it('rejects image_embedding — retired with the legacy image space (#1618)', () => {
    expect(LlmUsecaseSchema.options).not.toContain('image_embedding');
    expect(() => LlmUsecaseSchema.parse('image_embedding')).toThrow();
  });
  it('accepts inline_completion (#1417)', () => {
    expect(() => LlmUsecaseSchema.parse('inline_completion')).not.toThrow();
  });
  it('rejects client_inference — the browser model is not an ADR-021 use case (#1418 SPEC-010)', () => {
    expect(LlmUsecaseSchema.options).not.toContain('client_inference');
    expect(() => LlmUsecaseSchema.parse('client_inference')).toThrow();
  });
});

describe('LlmProviderInputSchema', () => {
  it('accepts a minimal valid input', () => {
    const parsed = LlmProviderInputSchema.parse({
      name: 'GPU Box',
      baseUrl: 'http://gpu:11434/v1',
      authType: 'bearer',
      verifySsl: true,
    });
    expect(parsed.name).toBe('GPU Box');
  });
  it('rejects empty names', () => {
    expect(() =>
      LlmProviderInputSchema.parse({ name: '', baseUrl: 'http://x/v1', authType: 'none', verifySsl: true }),
    ).toThrow();
  });
  it('rejects non-http(s) baseUrl', () => {
    expect(() =>
      LlmProviderInputSchema.parse({ name: 'x', baseUrl: 'ftp://x', authType: 'none', verifySsl: true }),
    ).toThrow();
  });
});

// #929: the six streaming LLM routes resolve the model server-side per
// ADR-021 (resolveUsecase) and ignore any `model` in the request body. The
// contract must therefore NOT require it — omitting `model` is valid.
describe('streaming request schemas treat model as optional (#929)', () => {
  it('AskRequestSchema parses without model', () => {
    const parsed = AskRequestSchema.parse({ question: 'hi' });
    expect(parsed.question).toBe('hi');
    expect(parsed.model).toBeUndefined();
  });
  it('ImproveRequestSchema parses without model', () => {
    expect(() =>
      ImproveRequestSchema.parse({ content: 'text', type: 'grammar' }),
    ).not.toThrow();
  });
  it('GenerateRequestSchema parses without model', () => {
    expect(() => GenerateRequestSchema.parse({ prompt: 'draft a runbook' })).not.toThrow();
  });
  it('SummarizeRequestSchema parses without model', () => {
    expect(() => SummarizeRequestSchema.parse({ content: 'text' })).not.toThrow();
  });
  it('GenerateDiagramRequestSchema parses without model', () => {
    expect(() => GenerateDiagramRequestSchema.parse({ content: 'text' })).not.toThrow();
  });
  it('AnalyzeQualityRequestSchema parses without model', () => {
    expect(() => AnalyzeQualityRequestSchema.parse({ content: 'text' })).not.toThrow();
  });
  it('still accepts a model when provided (back-compat)', () => {
    const parsed = AskRequestSchema.parse({ question: 'hi', model: 'llama3' });
    expect(parsed.model).toBe('llama3');
  });
  it('AskRequestSchema accepts imageHandle', () => {
    const parsed = AskRequestSchema.parse({ question: 'hi', imageHandle: 'a'.repeat(64) });
    expect(parsed.imageHandle).toBe('a'.repeat(64));
  });
  it('AskRequestSchema accepts extracted reference text up to 200K characters', () => {
    const referenceText = 'a'.repeat(200_000);
    const parsed = AskRequestSchema.parse({ question: 'hi', referenceText });
    expect(parsed.referenceText).toBe(referenceText);
    expect(() => AskRequestSchema.parse({ question: 'hi', referenceText: `${referenceText}a` })).toThrow();
  });
  it('GenerateDiagramRequestSchema accepts an optional instruction up to 10K characters', () => {
    const instruction = 'a'.repeat(10_000);
    const parsed = GenerateDiagramRequestSchema.parse({ content: 'text', instruction });
    expect(parsed.instruction).toBe(instruction);
    expect(() => GenerateDiagramRequestSchema.parse({ content: 'text', instruction: `${instruction}a` })).toThrow();
  });
});

describe('UsecaseAssignmentsSchema', () => {
  it('allows null providerId + null model (inherit)', () => {
    // NOTE: plan snippet used 'p1' here, but the schema requires
    // resolved.providerId to be a UUID. Substituting a valid UUID.
    const p1 = '00000000-0000-4000-8000-000000000001';
    const parsed = UsecaseAssignmentsSchema.parse({
      chat: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
      summary: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
      quality: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
      auto_tag: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
      embedding: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
      rerank: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
      inline_completion: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
      image_analysis: { providerId: null, model: null, resolved: { providerId: p1, providerName: 'X', model: 'm' } },
    });
    expect(parsed.embedding).toBeDefined();
    expect(parsed.inline_completion).toBeDefined();
    expect(parsed.image_analysis).toBeDefined();
  });
});

describe('inline completion contracts (#1417)', () => {
  it('defaults maxTokens to 48 and accepts bounded context metadata', () => {
    expect(InlineCompletionRequestSchema.parse({
      pageId: 42,
      spaceKey: 'ENG',
      title: 'Runbook',
      prefix: 'Rotate the ',
      suffix: ' before expiry.',
      language: 'en',
    })).toEqual({
      pageId: 42,
      spaceKey: 'ENG',
      title: 'Runbook',
      prefix: 'Rotate the ',
      suffix: ' before expiry.',
      language: 'en',
      maxTokens: 48,
    });
  });

  it('enforces context and token ceilings', () => {
    expect(InlineCompletionRequestSchema.safeParse({ prefix: 'x'.repeat(8_001) }).success).toBe(false);
    expect(InlineCompletionRequestSchema.safeParse({ prefix: '', suffix: 'x'.repeat(2_001) }).success).toBe(false);
    expect(InlineCompletionRequestSchema.safeParse({ prefix: '', maxTokens: 65 }).success).toBe(false);
  });

  it('parses the provider response and optional usage', () => {
    const parsed = InlineCompletionResponseSchema.parse({
      completion: 'access token before expiry.',
      model: 'qwen2.5-coder:7b',
      provider: 'Local GPU',
      usage: { promptTokens: 32, completionTokens: 5 },
    });
    expect(parsed.usage?.completionTokens).toBe(5);
  });
});

describe('UsecaseDefaultSchema vision tri-state (#1154)', () => {
  const base = {
    usecase: 'chat' as const,
    // NOTE: brief used '...0000000001', but zod v4's z.string().uuid() only
    // special-cases the all-zero nil UUID, not a trailing-1 variant of it, so
    // that literal fails validation for reasons unrelated to `vision`.
    // Substituting a properly-formed v4 UUID, matching the convention already
    // used above in UsecaseAssignmentsSchema's tests.
    providerId: '00000000-0000-4000-8000-000000000001',
    providerName: 'local',
    model: 'qwen2.5vl',
  };

  it.each([true, false, null])('accepts vision: %j', (vision) => {
    expect(() => UsecaseDefaultSchema.parse({ ...base, vision })).not.toThrow();
  });

  /**
   * #283 — declared locality has its OWN non-admin route and schema rather
   * than widening `UsecaseDefaultSchema`, whose exact key set is the pinned
   * non-admin leak boundary (#1184). Nullable like `vision`: null is "could
   * not read", never `local`; a consumer fails closed on null and on a
   * missing row alike.
   */
  it('UsecaseLocalitySchema carries declared locality and its confirmation; unknown never admits local_only', () => {
    const row = { usecase: 'chat' as const, providerId: base.providerId, providerName: 'local' };
    expect(() => UsecaseLocalitySchema.parse({ ...row, locality: 'local', localityConfirmed: true })).not.toThrow();
    expect(() => UsecaseLocalitySchema.parse({ ...row, locality: null, localityConfirmed: false })).not.toThrow();
    expect(() => UsecaseLocalitySchema.parse({ ...row, locality: 'verified', localityConfirmed: true })).toThrow();
    expect(() => UsecaseLocalitySchema.parse({ ...row, locality: 'local' })).toThrow();
    // Strict: an endpoint, a key or a probe body can never ride along.
    expect(() => UsecaseLocalitySchema.parse({ ...row, locality: 'local', localityConfirmed: true, baseUrl: 'http://x' })).toThrow();
    // And the default row stays exactly as pinned — no locality keys.
    expect(Object.keys(UsecaseDefaultSchema.parse({ ...base, vision: null })).sort()).toEqual(['model', 'providerId', 'providerName', 'usecase', 'vision']);

    expect(usecaseAdmitsLocalOnly({ locality: 'local', localityConfirmed: true })).toBe(true);
    // A declaration left behind by an endpoint edit is not admission.
    expect(usecaseAdmitsLocalOnly({ locality: 'local', localityConfirmed: false })).toBe(false);
    expect(usecaseAdmitsLocalOnly({ locality: 'external', localityConfirmed: true })).toBe(false);
    expect(usecaseAdmitsLocalOnly({ locality: null, localityConfirmed: false })).toBe(false);
    expect(usecaseAdmitsLocalOnly({})).toBe(false);
    expect(usecaseAdmitsLocalOnly(null)).toBe(false);
    expect(usecaseAdmitsLocalOnly(undefined)).toBe(false);
  });

  // null is a real verdict ("probed, couldn't tell") that the composer renders
  // with different copy from false, so it must not collapse with "absent".
  it('rejects vision being absent', () => {
    expect(() => UsecaseDefaultSchema.parse(base)).toThrow();
  });

  /**
   * #1184: `GET /llm/usecase-default` is `fastify.authenticate`, not
   * `requireAdmin` — every logged-in user can call it. `probe_error` carries
   * the provider's raw error body, which `llm-http-error.ts` keeps off
   * client-visible paths because it can echo request fragments and internal
   * topology.
   *
   * The route hands its object literal to `.parse()` and returns the *parsed*
   * value, so this schema is the actual gate: a future edit that spreads a
   * capability row into that literal still cannot leak the error, because the
   * key is stripped here.
   */
  it('strips probeError rather than passing it through to non-admin callers', () => {
    const parsed = UsecaseDefaultSchema.parse({
      ...base,
      vision: false,
      probeError: 'chat HTTP 401: {"error":"invalid key for tenant-7 at 10.0.0.4"}',
      probedAt: '2026-08-01T00:00:00.000Z',
    });
    expect(parsed).not.toHaveProperty('probeError');
    expect(parsed).not.toHaveProperty('probedAt');
    expect(JSON.stringify(parsed)).not.toContain('10.0.0.4');
  });
});

describe('VisionCapabilityDetailSchema (#1184)', () => {
  const base = {
    providerId: '00000000-0000-4000-8000-000000000001',
    model: 'qwen2.5vl',
    probedAt: '2026-08-01T12:00:00.000Z',
    probeError: null,
  };

  it.each([true, false, null])('accepts vision: %j', (vision) => {
    expect(() => VisionCapabilityDetailSchema.parse({ ...base, vision })).not.toThrow();
  });

  // A model that has never been probed has no row at all — the admin read
  // answers with the resolved pair and nulls rather than 404ing, so the badge
  // can render "Unconfirmed" without special-casing a missing response.
  it('accepts a never-probed pair (probedAt null)', () => {
    const parsed = VisionCapabilityDetailSchema.parse({
      ...base,
      vision: null,
      probedAt: null,
    });
    expect(parsed.probedAt).toBeNull();
  });

  it('rejects vision being absent', () => {
    expect(() => VisionCapabilityDetailSchema.parse(base)).toThrow();
  });

  it('rejects probeError being absent', () => {
    const { probeError: _omitted, ...withoutError } = base;
    expect(() => VisionCapabilityDetailSchema.parse({ ...withoutError, vision: false })).toThrow();
  });
});


describe('UsecaseDefaultResponseSchema (#2133)', () => {
  const resolved = {
    usecase: 'chat',
    providerId: '11111111-1111-4111-8111-111111111111',
    providerName: 'P',
    model: 'm',
    vision: null,
  };
  const empty = { usecase: 'chat', providerId: null, providerName: null, model: null, vision: null };

  it('accepts a resolved tuple and a fully null tuple', () => {
    expect(UsecaseDefaultResponseSchema.parse(resolved)).toEqual(resolved);
    expect(UsecaseDefaultResponseSchema.parse(empty)).toEqual(empty);
    expect(UsecaseUnassignedSchema.parse(empty)).toEqual(empty);
  });

  it.each([
    ['null model only', { ...resolved, model: null }],
    ['null provider only', { ...resolved, providerId: null }],
    ['null name only', { ...resolved, providerName: null }],
    ['null tuple with a vision verdict', { ...empty, vision: true }],
    ['null tuple with an extra key', { ...empty, probeError: 'x' }],
  ])('rejects a mixed tuple: %s', (_n, value) => {
    expect(UsecaseDefaultResponseSchema.safeParse(value).success).toBe(false);
  });

  it('keeps UsecaseDefaultSchema strict about nulls', () => {
    expect(UsecaseDefaultSchema.safeParse(empty).success).toBe(false);
  });
});
