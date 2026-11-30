import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockChat = vi.fn();
vi.mock('./openai-compatible-client.js', () => ({
  chatCompletion: (...args: unknown[]) => mockChat(...args),
}));

vi.mock('../../../core/utils/logger.js', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { probeVision, PROBE_IMAGE_BASE64, PROBE_BANDS } from './vision-probe.js';
import { LlmHttpError } from './llm-http-error.js';

/**
 * `LlmHttpError` deliberately lives outside `openai-compatible-client.ts` (which
 * this suite mocks) so the class survives mocking — an `instanceof` against a
 * dropped export answers `false` silently, which here would look like a
 * plausible `null` verdict rather than a broken test.
 */
const httpError = (status: number, detail = '') => new LlmHttpError('chat', status, detail);

const CFG = {
  providerId: 'p1', baseUrl: 'http://x/v1', apiKey: null,
  authType: 'none' as const, verifySsl: true,
};

beforeEach(() => { mockChat.mockReset(); });

const reply = (text: string, finishReason: string | null = 'stop') =>
  mockChat.mockResolvedValue({ text, finishReason, promptTokens: 0, completionTokens: 0 });

describe('probe image', () => {
  it('is a valid PNG under 1 KB', () => {
    const bytes = Buffer.from(PROBE_IMAGE_BASE64, 'base64');
    expect(bytes.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(bytes.length).toBeLessThan(1024);
  });

  it('declares 64x96 in its IHDR', () => {
    const bytes = Buffer.from(PROBE_IMAGE_BASE64, 'base64');
    expect(bytes.readUInt32BE(16)).toBe(64);
    expect(bytes.readUInt32BE(20)).toBe(96);
  });

  /**
   * "red green blue" is the sequence a text-only model is most likely to guess,
   * which would hand us a false positive for free.
   */
  it('does not use the canonical red/green/blue order', () => {
    expect([...PROBE_BANDS]).not.toEqual(['red', 'green', 'blue']);
  });
});

describe('probeVision', () => {
  it('sends the image as a content part on a user message', async () => {
    reply('yellow purple green');
    await probeVision(CFG, 'qwen2.5vl');

    const messages = mockChat.mock.calls[0]![2];
    const user = messages.find((m: { role: string }) => m.role === 'user');
    expect(Array.isArray(user.content)).toBe(true);
    const imagePart = user.content.find(
      (p: { type: string }) => p.type === 'image_url',
    );
    expect(imagePart.image_url.url).toBe(`data:image/png;base64,${PROBE_IMAGE_BASE64}`);
  });

  /**
   * The matcher accepts filler, so the cap must leave room for a full sentence
   * naming all three bands — 16 tokens truncates before the last one.
   */
  it('allows enough tokens for a full-sentence answer and thinking blocks', async () => {
    reply('yellow purple green');
    await probeVision(CFG, 'm');
    expect(mockChat.mock.calls[0]![3]).toEqual({
      maxTokens: 512,
      transportContext: { kind: 'non_article', purpose: 'provider_probe' },
    });
  });

  it('returns vision:true when the reply names all three bands in order', async () => {
    reply('yellow purple green');
    expect(await probeVision(CFG, 'm')).toEqual({ vision: true });
  });

  it('tolerates punctuation and filler around the answer', async () => {
    reply('Sure! The bands are yellow, purple, and green.');
    expect(await probeVision(CFG, 'm')).toEqual({ vision: true });
  });

  it('is case-insensitive', async () => {
    reply('YELLOW PURPLE GREEN');
    expect(await probeVision(CFG, 'm')).toEqual({ vision: true });
  });

  it('returns vision:false when the bands are named out of order', async () => {
    reply('green purple yellow');
    expect((await probeVision(CFG, 'm')).vision).toBe(false);
  });

  /**
   * The failure mode a blank 1x1 pixel cannot detect: the model accepted the
   * part, ignored it, and answered anyway. Known content turns that into a
   * correct negative instead of a false positive.
   */
  it('returns vision:false when the model answers without reading the image', async () => {
    reply('I cannot see any image.');
    expect((await probeVision(CFG, 'm')).vision).toBe(false);
  });

  /** The colours appear only inside reasoning, and the answer denies the image. */
  it('ignores colours named inside a think block (visible denial is false)', async () => {
    reply('<think>Yellow, purple, green maybe?</think>I cannot see any image.');
    expect(await probeVision(CFG, 'm')).toEqual({ vision: false });
  });

  it('counts the visible answer after a think block', async () => {
    reply('<think>Let me look at the bands.</think>yellow purple green');
    expect(await probeVision(CFG, 'm')).toEqual({ vision: true });
  });

  /** A reply cut inside reasoning says nothing about image support. */
  it('returns vision:null with a fixed error when the reply ends inside a think block', async () => {
    reply('<think>The top band looks yellow, then purple, then green');
    expect(await probeVision(CFG, 'm')).toEqual({
      vision: null,
      error: 'Vision probe reply ended inside a reasoning block',
    });
  });

  it('returns vision:null with a fixed error when cut off by the token limit without an answer', async () => {
    reply('The image shows some', 'length');
    expect(await probeVision(CFG, 'm')).toEqual({
      vision: null,
      error: 'Vision probe reply was cut off by the token limit',
    });
  });

  it('returns vision:null when a hosted reasoner spent the budget on reasoning (empty content, length)', async () => {
    reply('', 'length');
    expect((await probeVision(CFG, 'm')).vision).toBeNull();
  });

  /** The answer was given before the cut, so the verdict stays positive. */
  it('keeps vision:true when an in-order visible answer was then truncated', async () => {
    reply('yellow purple green', 'length');
    expect(await probeVision(CFG, 'm')).toEqual({ vision: true });
  });

  it('ignores colours before an orphan closing think tag (visible denial is false)', async () => {
    reply('yellow purple green</think>I cannot see any image.');
    expect(await probeVision(CFG, 'm')).toEqual({ vision: false });
  });

  it.each([
    '<think>Looks like yellow, purple, green</think>',
    'yellow purple green</think>',
    '<think>private</think>   ',
    '<think></think>',
  ])('treats a completed reasoning-only reply as inconclusive: %j', async (text) => {
    reply(text);
    expect(await probeVision(CFG, 'm')).toEqual({
      vision: null, error: 'Vision probe reply had reasoning but no visible answer',
    });
  });

  it.each(['', '   '])('keeps an empty reply without inline reasoning negative: %j', async (text) => {
    reply(text);
    expect(await probeVision(CFG, 'm')).toEqual({ vision: false });
  });

  it.each([
    ['Maybe yellow then purple then green', { vision: true }],
    ['Maybe yellow then green', { vision: null, error: 'Vision probe reply was cut off by the token limit' }],
    ['<think></think>', { vision: null, error: 'Vision probe reply was cut off by the token limit' }],
    ['<think>yellow purple green', { vision: null, error: 'Vision probe reply ended inside a reasoning block' }],
  ] as const)('uses the first applicable verdict on truncation: %j', async (text, expected) => {
    reply(text, 'length');
    expect(await probeVision(CFG, 'm')).toEqual(expected);
  });

  it('returns vision:false when the provider rejects the image part', async () => {
    mockChat.mockRejectedValue(httpError(
      400, '{"error":{"message":"Invalid content type image_url for this model"}}',
    ));
    const result = await probeVision(CFG, 'm');
    expect(result.vision).toBe(false);
    expect(result.error).toMatch(/400/);
  });

  /** 415 is Unsupported Media Type — no reading of it is about anything else. */
  it('treats HTTP 415 as a definitive text-only verdict without a body', async () => {
    mockChat.mockRejectedValue(httpError(415));
    expect((await probeVision(CFG, 'm')).vision).toBe(false);
  });

  it('treats HTTP 415 as definitive even with an unrelated body', async () => {
    mockChat.mockRejectedValue(httpError(415, 'something else entirely'));
    expect((await probeVision(CFG, 'm')).vision).toBe(false);
  });

  it.each([400, 422])(
    'treats HTTP %i whose body indicates image rejection as false',
    async (status) => {
      mockChat.mockRejectedValue(httpError(status, 'image content is not supported by this model'));
      expect((await probeVision(CFG, 'm')).vision).toBe(false);
    },
  );

  it.each([
    ['image content is not supported by this model'],
    // Plural phrasing: `\bimage\b` alone would miss this and fall through to null.
    ['This model does not support images'],
    ['This model does not support vision inputs'],
    ['multimodal input is disabled'],
    ['Invalid value for content part: image_url'],
  ])('treats a 400 whose body indicates image rejection as false: %s', async (body) => {
    mockChat.mockRejectedValue(httpError(400, body));
    expect((await probeVision(CFG, 'm')).vision).toBe(false);
  });

  /**
   * The regression this guards: `chat()` sends `max_tokens`, providers that
   * want `max_completion_tokens` answer 400, and treating that as definitive
   * would cache `vision=false` on a fully capable model for a month.
   */
  it.each([
    ["Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."],
    ['This model\'s maximum context length is 8192 tokens'],
    ['Invalid value for role: developer'],
    [''],
  ])('returns vision:null for a 400 that is not about the image: %s', async (body) => {
    mockChat.mockRejectedValue(httpError(400, body));
    expect((await probeVision(CFG, 'm')).vision).toBeNull();
  });

  /**
   * 422 is pydantic's default for ANY request-body validation failure, so every
   * FastAPI-based OpenAI-compatible server (vLLM, LocalAI, llama-cpp-python)
   * answers 422 for an unrecognised field — including `max_tokens`, which this
   * probe itself sends. Treating a bare 422 as definitive would cache
   * `vision=false` on a capable model for `CAPABILITY_MAX_AGE_DAYS`.
   */
  it.each([
    ['', 'no body at all'],
    ['{"detail":[{"loc":["body","max_tokens"],"msg":"extra fields not permitted"}]}', 'an unknown-field rejection'],
    ['{"detail":[{"loc":["body","messages",0,"role"],"msg":"unexpected value"}]}', 'a role validation error'],
  ])('returns vision:null for a 422 with %s (%s)', async (body) => {
    mockChat.mockRejectedValue(httpError(422, body));
    expect((await probeVision(CFG, 'm')).vision).toBeNull();
  });

  /**
   * The classification reads `LlmHttpError.status`, not the message text. A
   * plain Error that merely happens to contain "HTTP 415" — a wrapped or
   * re-thrown error, a provider echoing a status in prose — is not a verdict.
   */
  it('does not treat a status-shaped string in a plain Error as a verdict', async () => {
    mockChat.mockRejectedValue(new Error('upstream proxy said chat HTTP 415'));
    expect((await probeVision(CFG, 'm')).vision).toBeNull();
  });

  /** The body reaches `probe_error` for an admin, even though it never reaches `message`. */
  it('carries the provider body into the persisted probe error', async () => {
    mockChat.mockRejectedValue(httpError(400, 'vision is not enabled for this deployment'));
    const result = await probeVision(CFG, 'm');
    expect(result.error).toContain('vision is not enabled for this deployment');
  });

  /** A transient outage must not permanently mark a capable model blind. */
  it('returns vision:null on a network error', async () => {
    mockChat.mockRejectedValue(new Error('connect ECONNREFUSED 127.0.0.1:11434'));
    const result = await probeVision(CFG, 'm');
    expect(result.vision).toBeNull();
    expect(result.error).toMatch(/ECONNREFUSED/);
  });

  it('returns vision:null when the breaker is open', async () => {
    mockChat.mockRejectedValue(new Error('Circuit breaker is OPEN for provider p1'));
    expect((await probeVision(CFG, 'm')).vision).toBeNull();
  });

  it('returns vision:null on HTTP 500', async () => {
    mockChat.mockRejectedValue(httpError(500));
    expect((await probeVision(CFG, 'm')).vision).toBeNull();
  });

  /**
   * These 4xx statuses carry no information about image support: 429 is a
   * rate limit, 401/403 are auth failures, 404 is a missing model or route,
   * 413 is an oversized payload. None of them mean "the provider understood the
   * request and refused the image part" — only 415, or 400/422 with a body that
   * says so, do. Misclassifying these as a definitive `false` would permanently
   * brand a rate-limited or misconfigured but vision-capable model as blind,
   * since only `null` verdicts get re-probed.
   */
  it.each([429, 401, 403, 404, 413])(
    'returns vision:null (not false) on HTTP %i — not a content rejection',
    async (status) => {
      mockChat.mockRejectedValue(httpError(status));
      expect((await probeVision(CFG, 'm')).vision).toBeNull();
    },
  );

  /** Even an image-shaped body cannot make one of those a verdict. */
  it.each([429, 401, 403, 404, 413])(
    'returns vision:null on HTTP %i even when the body mentions the image',
    async (status) => {
      mockChat.mockRejectedValue(httpError(status, 'image_url content part rejected'));
      expect((await probeVision(CFG, 'm')).vision).toBeNull();
    },
  );
});
