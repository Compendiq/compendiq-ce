import { ClientInferenceOrgPolicySchema, ClientModelIdSchema, INACTIVE_CLIENT_INFERENCE_ORG_POLICY, type ClientAssetManifest, type ClientInferenceOrgMode, type ClientInferenceOrgPolicy, type ClientModelId, type InlineCompletionRequest, type InlineCompletionResponse } from '@compendiq/contracts';
import { apiFetch, apiFetchBlob } from '../api';
import { useAuthStore } from '../../../stores/auth-store';
import { probeDeviceGpu, type DeviceGpuProfile } from './device-gpu-profile';
import { capMaxTokens, normalizeInlineCompletion } from './instruct-format';
import { clearOpfsModel, hasOpfsModel, putOpfsFile } from './opfs-model-cache';
import {
  CLIENT_INFERENCE_MODEL_ID,
  IDLE_UNLOAD_MS,
  LOCAL_COMPLETION_PROVIDER,
  type ClientInferenceErrorCode,
  type WorkerEvent,
  type WorkerRequest,
} from './worker-protocol';

export type CompleteDecision =
  | { kind: 'local'; response: InlineCompletionResponse }
  | { kind: 'server' }
  | { kind: 'off' };

export type RewriteDecision =
  | { kind: 'local'; text: string }
  | { kind: 'server' };

export type { ClientInferenceOrgMode, ClientInferenceOrgPolicy };

const INACTIVE_ORG_POLICY: ClientInferenceOrgPolicy = INACTIVE_CLIENT_INFERENCE_ORG_POLICY;

const FAIL_CLOSED_ORG_POLICY: ClientInferenceOrgPolicy = {
  active: true,
  mode: 'disabled_server_only',
  allowedModels: [],
  enforceWebGpuOnly: true,
};

export interface ClientInferenceManagerOptions {
  createWorker?: () => Worker;
  probe?: () => Promise<DeviceGpuProfile>;
  hasCache?: () => Promise<boolean>;
  fetchManifest?: () => Promise<ClientAssetManifest>;
  downloadFile?: (modelId: string, file: string) => Promise<Blob>;
  accessToken?: () => string | null;
  now?: () => number;
  fetchOrgPolicy?: () => Promise<ClientInferenceOrgPolicy>;
  fetchArticlePolicy?: (pageId: number, signal: AbortSignal) => Promise<unknown>;
}

let singleton: ClientInferenceManager | null = null;

function activeOnnxId(manifest: ClientAssetManifest): ClientModelId {
  if (manifest.activeModelId) return manifest.activeModelId;
  const onnx = manifest.models.find((m) => m.kind === 'onnx' && m.installed);
  const parsed = onnx ? ClientModelIdSchema.safeParse(onnx.id) : null;
  return parsed?.success ? parsed.data : CLIENT_INFERENCE_MODEL_ID;
}
export function getClientInferenceManager(): ClientInferenceManager {
  singleton ??= new ClientInferenceManager({
    fetchManifest: () => apiFetch<ClientAssetManifest>('/models/client-assets'),
  });
  return singleton;
}

export function resetClientInferenceManager(): void {
  singleton?.dispose();
  singleton = null;
}

export class ClientInferenceManager {
  private worker: Worker | null = null;
  // The model the worker has loaded and reported ready, and the one load it
  // may still answer for (#1812). A `ready` or error for any other load id is
  // stale and ignored.
  private loadedModelId: ClientModelId | null = null;
  private inFlight: { id: string; modelId: ClientModelId; promise: Promise<void> } | null = null;
  private probeCache: DeviceGpuProfile | null = null;
  private lastError: { code: ClientInferenceErrorCode; at: number } | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, {
    resolve: (text: string) => void;
    reject: (err: Error) => void;
  }>();
  private readonly aborted = new Set<string>();
  private seq = 0;
  private adminEnabled = false;
  private userEnabled = false;
  private visibilityHandler: (() => void) | null = null;
  private loadWaiters: Array<() => void> = [];
  private loadFailed = false;
  // A pause-driven request must not re-fetch the manifest and re-probe OPFS
  // when this browser has no model; only a download can change that.
  private cacheMissing = false;
  private orgPolicy: ClientInferenceOrgPolicy = INACTIVE_ORG_POLICY;
  private orgPolicyFetched = false;
  private orgPolicyInFlight: Promise<void> | null = null;

  constructor(private readonly opts: ClientInferenceManagerOptions = {}) {}

  setFlags(flags: { adminEnabled: boolean; userEnabled: boolean }): void {
    this.adminEnabled = flags.adminEnabled;
    this.userEnabled = flags.userEnabled;
    void this.refreshOrgPolicy();
    // Before the probe resolves, canUseGpu() is false for every device; an
    // in-flight load re-checks it after probing, so only tear down once known.
    if (this.probeCache && !this.canUseGpu()) this.teardownWorker();
  }

  orgPolicySnapshot(): ClientInferenceOrgPolicy {
    return this.orgPolicy ?? INACTIVE_ORG_POLICY;
  }

  async refreshOrgPolicy(): Promise<ClientInferenceOrgPolicy> {
    this.orgPolicyFetched = false;
    await this.ensureOrgPolicy();
    return this.orgPolicy;
  }

  isReady(): boolean {
    return this.loadedModelId !== null && this.canUseGpu();
  }

  /** The model local requests run on, or null while none is ready. */
  loadedModel(): ClientModelId | null {
    return this.loadedModelId;
  }

  lastProbe(): DeviceGpuProfile | null {
    return this.probeCache;
  }

  lastErrorCategory(): ClientInferenceErrorCode | null {
    return this.lastError?.code ?? null;
  }

  async ensureProbed(): Promise<DeviceGpuProfile> {
    if (this.probeCache) return this.probeCache;
    const probe = this.opts.probe ?? probeDeviceGpu;
    this.probeCache = await probe();
    return this.probeCache;
  }

  canUseGpu(): boolean {
    const policy = this.orgPolicy ?? INACTIVE_ORG_POLICY;
    if (policy.active && policy.mode === 'disabled_server_only') return false;
    const compact = (this.probeCache?.recommendedModelTier ?? 'server_only') === 'compact';
    if (policy.active && policy.mode === 'mandated_offline_only') {
      return compact;
    }
    return this.adminEnabled && this.userEnabled && compact;
  }

  decideGhostAvailability(assigned: boolean, withoutServer: boolean): boolean {
    const policy = this.orgPolicy ?? INACTIVE_ORG_POLICY;
    if (policy.active && policy.mode === 'disabled_server_only') return assigned;
    // Eligibility, not readiness: decideComplete warms the cached worker.
    // Requiring isReady here prevents that path after reload/idle unload.
    if (policy.active && policy.mode === 'mandated_offline_only') return this.canUseGpu();
    if (assigned) return true;
    return withoutServer && this.canUseGpu();
  }

  async articleRevision(pageId: number | undefined, signal: AbortSignal): Promise<number | null> {
    if (!Number.isSafeInteger(pageId) || !pageId || signal.aborted) return null;
    try {
      const value = await (this.opts.fetchArticlePolicy?.(pageId, signal)
        ?? apiFetch<unknown>('/llm/inline-completion/browser-authorization', {
          method: 'POST', body: JSON.stringify({ pageId }), signal, cache: 'no-store',
        }));
      if (!value || typeof value !== 'object' || signal.aborted) return null;
      const row = value as { authorized?: unknown; pageId?: unknown; aiPolicy?: unknown; aiPolicyRevision?: unknown };
      return row.authorized === true && row.pageId === pageId
        && (row.aiPolicy === 'all' || row.aiPolicy === 'local_only')
        && typeof row.aiPolicyRevision === 'number' && Number.isSafeInteger(row.aiPolicyRevision)
        && row.aiPolicyRevision >= 0 ? row.aiPolicyRevision : null;
    } catch { return null; }
  }

  async decideComplete(args: {
    input: InlineCompletionRequest;
    signal: AbortSignal;
    assigned: boolean;
    withoutServer: boolean;
    wordMode: boolean;
  }): Promise<CompleteDecision> {
    if (!Number.isSafeInteger(args.input.pageId) || !args.input.pageId) return { kind: 'off' };
    await this.ensureOrgPolicy();
    const policy = this.orgPolicy ?? INACTIVE_ORG_POLICY;
    const mandated = policy.active && policy.mode === 'mandated_offline_only';
    const disabled = policy.active && policy.mode === 'disabled_server_only';
    const serverFallback = (): CompleteDecision => {
      if (mandated) return { kind: 'off' };
      return { kind: args.assigned ? 'server' : 'off' };
    };
    if (disabled) return serverFallback();
    if (!mandated && !this.userEnabled) return serverFallback();
    if (!mandated && !args.assigned && !args.withoutServer) return { kind: 'off' };
    await this.ensureProbed();
    if (!this.canUseGpu()) return serverFallback();
    if (this.loadedModelId === null) {
      void this.maybeStartLoad();
      return serverFallback();
    }
    const revision = await this.articleRevision(args.input.pageId, args.signal);
    if (revision === null || args.signal.aborted) return { kind: 'off' };
    // Read the model when the request is posted: the worker runs messages in
    // order, so this model answers even if a switch is queued behind it.
    const model = this.loadedModelId;
    if (model === null) return serverFallback();
    const text = await this.requestWorker({
      id: this.nextId(),
      type: 'complete',
      prefix: args.input.prefix,
      suffix: args.input.suffix,
      maxTokens: capMaxTokens(args.input.maxTokens ?? 48, args.wordMode),
    }, args.signal);
    const currentRevision = await this.articleRevision(args.input.pageId, args.signal);
    if (args.signal.aborted || currentRevision !== revision) return { kind: 'off' };
    if (text == null) return serverFallback();
    const completion = normalizeInlineCompletion(text);
    if (!completion) return serverFallback();
    if (this.loadedModelId === model) this.armIdleUnload();
    return {
      kind: 'local',
      response: {
        completion,
        model: `client:${model}`,
        provider: LOCAL_COMPLETION_PROVIDER,
      },
    };
  }

  async decideRewrite(args: {
    pageId?: number;
    text: string;
    task: 'grammar' | 'clarity' | 'completeness';
    instruction?: string;
    signal: AbortSignal;
  }): Promise<RewriteDecision> {
    const revision = await this.articleRevision(args.pageId, args.signal);
    if (revision === null || args.signal.aborted) throw new Error('Article AI policy is unavailable or denies this rewrite.');
    await this.ensureOrgPolicy();
    if ((this.orgPolicy ?? INACTIVE_ORG_POLICY).active
      && (this.orgPolicy ?? INACTIVE_ORG_POLICY).mode === 'disabled_server_only') {
      return { kind: 'server' };
    }
    if (!this.userEnabled || !this.adminEnabled) return { kind: 'server' };
    await this.ensureProbed();
    if (!this.canUseGpu() || this.loadedModelId === null) {
      void this.maybeStartLoad();
      return { kind: 'server' };
    }
    const text = await this.requestWorker({
      id: this.nextId(),
      type: 'rewrite',
      task: args.task,
      instruction: args.instruction,
      text: args.text,
    }, args.signal);
    const current = await this.articleRevision(args.pageId, args.signal);
    if (args.signal.aborted || current !== revision) throw new Error('Article AI policy changed during the rewrite.');
    if (text == null) return { kind: 'server' };
    if (/<[a-z][\s\S]*>/i.test(text) || /^\s*(sure|here|i have rewritten)/i.test(text)) {
      return { kind: 'server' };
    }
    if (this.loadedModelId !== null) this.armIdleUnload();
    return { kind: 'local', text };
  }

  async predownload(onProgress?: (loaded: number, total: number) => void): Promise<void> {
    await this.ensureOrgPolicy();
    if ((this.orgPolicy ?? INACTIVE_ORG_POLICY).active
      && (this.orgPolicy ?? INACTIVE_ORG_POLICY).mode === 'disabled_server_only') {
      throw new Error('On-device inference is disabled by organization policy');
    }
    const fetchManifest = this.opts.fetchManifest
      ?? (() => apiFetch<ClientAssetManifest>('/models/client-assets'));
    const downloadFile = this.opts.downloadFile
      ?? ((modelId: string, file: string) => apiFetchBlob(`/models/client-assets/${modelId}/${file}`));
    const manifest = await fetchManifest();
    const modelId = activeOnnxId(manifest);
    const policy = this.orgPolicy ?? INACTIVE_ORG_POLICY;
    if (
      policy.active
      && policy.allowedModels.length > 0
      && !policy.allowedModels.includes(modelId)
    ) {
      throw new Error('On-device model is not on the organization allow-list');
    }
    const onnx = manifest.models.find((m) => m.id === modelId);
    if (!onnx || onnx.files.length === 0) {
      throw new Error('On-device model is not installed on the server');
    }
    const total = onnx.files.reduce((sum, f) => sum + f.bytes, 0) || 1;
    let loaded = 0;
    onProgress?.(0, total);
    for (const file of onnx.files) {
      const blob = await downloadFile(onnx.id, file.name);
      await putOpfsFile(onnx.id, file.name, blob);
      loaded += file.bytes;
      onProgress?.(loaded, total);
    }
    this.cacheMissing = false;
    this.loadFailed = false;
    await this.startLoad(modelId);
    if (this.loadFailed) {
      throw new Error(`The model is downloaded, but on-device inference could not start (${this.lastError?.code ?? 'load'}). Check browser WebGPU support and retry.`);
    }
  }
  async isModelDownloaded(modelId?: string, files?: string[]): Promise<boolean> {
    if (this.opts.hasCache) {
      return this.opts.hasCache();
    }
    const resolvedId = modelId ?? (this.opts.fetchManifest
      ? activeOnnxId(await this.opts.fetchManifest())
      : CLIENT_INFERENCE_MODEL_ID);
    return hasOpfsModel(resolvedId, files);
  }

  async clearDownloadedModel(modelId?: string): Promise<void> {
    const resolvedId = modelId ?? (this.opts.fetchManifest
      ? activeOnnxId(await this.opts.fetchManifest())
      : CLIENT_INFERENCE_MODEL_ID);
    await clearOpfsModel(resolvedId);
    this.teardownWorker();
  }


  dispose(): void {
    this.teardownWorker();
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
  }

  private async maybeStartLoad(): Promise<void> {
    await this.ensureOrgPolicy();
    if ((this.orgPolicy ?? INACTIVE_ORG_POLICY).mode === 'disabled_server_only'
      && (this.orgPolicy ?? INACTIVE_ORG_POLICY).active) return;
    if (this.loadFailed || this.cacheMissing) return;
    const modelId = this.opts.fetchManifest
      ? activeOnnxId(await this.opts.fetchManifest())
      : CLIENT_INFERENCE_MODEL_ID;
    const cached = this.opts.hasCache
      ? await this.opts.hasCache()
      : await hasOpfsModel(modelId);
    // Only the passive path: never replace a load or model that appeared
    // while the manifest and cache were being read.
    if (this.inFlight) return this.inFlight.promise;
    if (this.loadedModelId !== null) return;
    if (cached) await this.startLoad(modelId);
    else this.cacheMissing = true;
  }

  /**
   * Load `modelId` unless it is already loaded or loading. A different model
   * replaces the current one: the worker unloads it first, and the superseded
   * load can no longer report ready (#1812).
   */
  private async startLoad(modelId: ClientModelId): Promise<void> {
    if ((this.orgPolicy ?? INACTIVE_ORG_POLICY).active
      && (this.orgPolicy ?? INACTIVE_ORG_POLICY).mode === 'disabled_server_only') return;
    if (this.loadFailed) return;
    if (this.inFlight?.modelId === modelId) return this.inFlight.promise;
    if (!this.inFlight && this.loadedModelId === modelId) return;
    if (this.inFlight || this.loadedModelId !== null) this.unload();
    const load = { id: this.nextId(), modelId, promise: Promise.resolve() };
    this.inFlight = load;
    load.promise = this.runLoad(load);
    return load.promise;
  }

  private async runLoad(load: { id: string; modelId: ClientModelId }): Promise<void> {
    try {
      await this.ensureOrgPolicy();
      await this.ensureProbed();
      if (this.inFlight !== load || !this.canUseGpu()) return;
      const policy = this.orgPolicy ?? INACTIVE_ORG_POLICY;
      if (
        policy.active
        && policy.allowedModels.length > 0
        && !policy.allowedModels.includes(load.modelId)
      ) {
        return;
      }
      this.ensureWorker();
      const done = new Promise<void>((resolve) => {
        this.loadWaiters.push(resolve);
      });
      const token = this.opts.accessToken?.() ?? useAuthStore.getState().accessToken;
      this.post({
        id: load.id,
        type: 'load',
        modelId: load.modelId,
        ...(token ? { accessToken: token } : {}),
      });
      await done;
    } finally {
      if (this.inFlight === load) this.inFlight = null;
    }
  }

  private async ensureOrgPolicy(): Promise<void> {
    if (this.orgPolicyFetched) return;
    if (this.orgPolicyInFlight) return this.orgPolicyInFlight;
    this.orgPolicyInFlight = this.fetchOrgPolicy();
    try {
      await this.orgPolicyInFlight;
    } finally {
      this.orgPolicyInFlight = null;
    }
  }

  private async fetchOrgPolicy(): Promise<void> {
    const fetchPolicy = this.opts.fetchOrgPolicy
      ?? (() => apiFetch<ClientInferenceOrgPolicy>('/client-inference/policy'));
    try {
      // A successful answer must be a whole policy: anything else is not
      // evidence that the organization allows in-browser inference.
      const parsed = ClientInferenceOrgPolicySchema.safeParse(await fetchPolicy());
      this.orgPolicy = parsed.success ? parsed.data : FAIL_CLOSED_ORG_POLICY;
    } catch (err) {
      let status: unknown;
      if (err && typeof err === 'object' && 'statusCode' in err) {
        status = err.statusCode;
      }
      this.orgPolicy = status === 404 ? INACTIVE_ORG_POLICY : FAIL_CLOSED_ORG_POLICY;
    }
    this.orgPolicyFetched = true;
    if (this.probeCache && !this.canUseGpu()) this.teardownWorker();
  }


  private settleLoad(): void {
    const waiters = this.loadWaiters;
    this.loadWaiters = [];
    for (const waiter of waiters) waiter();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const create = this.opts.createWorker ?? (() => new Worker(
      new URL('./client-inference.worker.ts', import.meta.url),
      { type: 'module' },
    ));
    const worker = create();
    worker.onmessage = (event: MessageEvent<WorkerEvent>) => this.onWorkerEvent(event.data);
    this.worker = worker;
    if (!this.visibilityHandler && typeof document !== 'undefined') {
      this.visibilityHandler = () => {
        if (document.visibilityState === 'hidden') this.unload();
      };
      document.addEventListener('visibilitychange', this.visibilityHandler);
    }
    return worker;
  }

  private onWorkerEvent(event: WorkerEvent): void {
    if (event.type === 'ready') {
      const load = this.inFlight;
      if (!load || load.id !== event.id) return;
      this.loadedModelId = load.modelId;
      this.inFlight = null;
      this.settleLoad();
      return;
    }
    if (event.type === 'error') {
      const pending = this.pending.get(event.id);
      // While a load is in flight only its own error is about the model being
      // loaded; otherwise a request's error is about the loaded model. Errors
      // from superseded loads are neither.
      const current = this.inFlight ? this.inFlight.id === event.id : pending !== undefined;
      if (!current && !pending) return;
      this.lastError = { code: event.code, at: Date.now() };
      if (current && (event.code === 'load' || event.code === 'webgpu' || event.code === 'oom')) {
        this.loadedModelId = null;
        this.inFlight = null;
        this.loadFailed = true;
        this.settleLoad();
      }
      if (pending) {
        this.pending.delete(event.id);
        pending.reject(new Error(event.message));
      }
      return;
    }
    if (event.type === 'result') {
      if (this.aborted.has(event.id)) return;
      const pending = this.pending.get(event.id);
      if (pending) {
        this.pending.delete(event.id);
        pending.resolve(event.text);
      }
    }
  }

  private requestWorker(request: WorkerRequest, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return Promise.resolve(null);
    this.ensureWorker();
    return new Promise((resolve) => {
      const onAbort = () => {
        this.aborted.add(request.id);
        this.post({ id: this.nextId(), type: 'abort', targetId: request.id });
        this.pending.delete(request.id);
        resolve(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(request.id, {
        resolve: (text) => {
          signal.removeEventListener('abort', onAbort);
          resolve(text);
        },
        reject: () => {
          signal.removeEventListener('abort', onAbort);
          resolve(null);
        },
      });
      this.post(request);
    });
  }

  private post(request: WorkerRequest): void {
    this.worker?.postMessage(request);
  }

  private unload(): void {
    this.loadedModelId = null;
    this.inFlight = null;
    this.post({ id: this.nextId(), type: 'unload' });
    this.clearIdle();
    this.settleLoad();
  }

  private teardownWorker(): void {
    this.loadFailed = false;
    this.unload();
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const waiter of pending) waiter.reject(new Error('worker torn down'));
    this.settleLoad();
    this.worker?.terminate();
    this.worker = null;
  }

  private armIdleUnload(): void {
    this.clearIdle();
    this.idleTimer = setTimeout(() => this.unload(), IDLE_UNLOAD_MS);
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private nextId(): string {
    this.seq += 1;
    return `ci-${this.seq}`;
  }
}

export async function requestInlineCompletionWithClient(args: {
  input: InlineCompletionRequest;
  signal: AbortSignal;
  assigned: boolean;
  withoutServer: boolean;
  wordMode: boolean;
  serverRequest: (
    input: InlineCompletionRequest,
    signal: AbortSignal,
  ) => Promise<InlineCompletionResponse | undefined>;
}): Promise<InlineCompletionResponse | undefined> {
  const decision = await getClientInferenceManager().decideComplete(args);
  if (decision.kind === 'local') return decision.response;
  if (decision.kind === 'off') return undefined;
  return args.serverRequest(args.input, args.signal);
}
