/**
 * OpenTelemetry initialization module.
 *
 * The SDK is started from `telemetry-register.ts`, which is loaded via Node's
 * `--import` preload hook BEFORE the application module graph — that ordering
 * is what lets auto-instrumentation monkey-patch http/undici/pg/redis before
 * those modules are first imported (issue #922). The started SDK and tracer are
 * stashed on `globalThis` so `getTracer`/`shutdownTelemetry` can reach them
 * regardless of which entrypoint started the SDK.
 *
 * Controlled by environment variables:
 *   OTEL_ENABLED=true          - Enable OpenTelemetry (default: false)
 *   OTEL_SERVICE_NAME          - Service name (default: 'compendiq-backend')
 *   OTEL_EXPORTER_OTLP_ENDPOINT and the standard per-signal config
 *   (OTEL_EXPORTER_OTLP_{TRACES,METRICS}_ENDPOINT,
 *   OTEL_{TRACES,METRICS}_EXPORTER incl. 'none') are honored per signal;
 *   only the fully-unconfigured dev default falls back to console exporters.
 */

import type { Span, Tracer, TracerProvider } from '@opentelemetry/api';
import type { InstrumentationConfigMap } from '@opentelemetry/auto-instrumentations-node';
import { logger } from './core/utils/logger.js';

const SDK_KEY = '__otelSdk';
const TRACER_KEY = '__otelTracer';
const METER_KEY = '__otelMeter';

/**
 * Where one signal's telemetry actually goes, for the boot log. Mirrors
 * sdk-node's env precedence: the exporter-choice variable wins (a non-otlp
 * value like 'none'/'console'/'zipkin' ignores every endpoint); only an
 * otlp resolution consults the signal-specific then general endpoint.
 */
function resolveSignalDestination(exporterChoice: string | undefined, signalEndpoint: string | undefined): string {
  if (exporterChoice && exporterChoice !== 'otlp') {
    return exporterChoice;
  }
  return (
    signalEndpoint
    ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    ?? (exporterChoice ? 'otlp (default endpoint)' : 'console')
  );
}

/**
 * Query parameters whose values the HTTP *server* instrumentation replaces
 * with `REDACTED` in the server span's `url.query` (GHSA-3v2p-hm54-8qcq).
 *
 * `redactedQueryParamsServer` is `@experimental` upstream (instrumentation-http
 * ≥ 0.222.0) and REPLACES the built-in list instead of extending it, so the
 * seven semantic-convention defaults are re-listed here. The final entry is
 * the audited addition: every CE backend route that reads a credential from the
 * query string — today only `GET /api/internal/health?token=` (health-api.ts).
 * Add a name here before shipping any new route that takes a credential in the
 * query string. Routes of the private EE overlay are not covered.
 */
const REDACTED_SERVER_QUERY_PARAMS = [
  'sig',
  'Signature',
  'AWSAccessKeyId',
  'X-Goog-Signature',
  'X-Amz-Signature',
  'X-Amz-Credential',
  'X-Amz-Security-Token',
  'token',
];

/** The pg and pg-pool instrumentation, under the name `getNodeAutoInstrumentations` gives it. */
const PG_INSTRUMENTATION = '@opentelemetry/instrumentation-pg';

/** `SpanStatusCode.ERROR`; a literal because nothing of OpenTelemetry is loaded while it is off. */
const SPAN_STATUS_ERROR = 2;

/**
 * The status message of every PostgreSQL client span that ended in error
 * (#2146). The driver's message is the server's text and can quote a row: a
 * raised exception that names the value it refused, the pinned storage of a
 * version restore. The instrumentation copies it into the span status before
 * any application code sees the error, so it is replaced where the span is
 * made. The status code stays ERROR, and the exception event the
 * instrumentation records beside it still names the error type and the
 * SQLSTATE.
 */
export const PG_SPAN_ERROR_STATUS = 'PostgreSQL error; the server text is not exported (SQLSTATE in the exception event)';

/** What this module uses of an instrumentation `getNodeAutoInstrumentations` returns. */
interface NamedInstrumentation {
  readonly instrumentationName: string;
  setTracerProvider(provider: TracerProvider): void;
}

/** A span of the PostgreSQL instrumentation: the real span, except for the text of an error. */
class PgClientSpan implements Span {
  constructor(private readonly span: Span) {}

  setStatus(status: Parameters<Span['setStatus']>[0]): this {
    this.span.setStatus(status.code === SPAN_STATUS_ERROR ? { code: status.code, message: PG_SPAN_ERROR_STATUS } : status);
    return this;
  }

  /**
   * The instrumentation records its own text, the error type and the SQLSTATE,
   * as a string. An error object would export its message and stack, so
   * anything but that string is recorded as the fixed status text.
   */
  recordException(exception: Parameters<Span['recordException']>[0], time?: Parameters<Span['recordException']>[1]): void {
    this.span.recordException(typeof exception === 'string' ? exception : PG_SPAN_ERROR_STATUS, time);
  }

  spanContext(): ReturnType<Span['spanContext']> {
    return this.span.spanContext();
  }

  setAttribute(...args: Parameters<Span['setAttribute']>): this {
    this.span.setAttribute(...args);
    return this;
  }

  setAttributes(...args: Parameters<Span['setAttributes']>): this {
    this.span.setAttributes(...args);
    return this;
  }

  addEvent(...args: Parameters<Span['addEvent']>): this {
    this.span.addEvent(...args);
    return this;
  }

  addLink(...args: Parameters<Span['addLink']>): this {
    this.span.addLink(...args);
    return this;
  }

  addLinks(...args: Parameters<Span['addLinks']>): this {
    this.span.addLinks(...args);
    return this;
  }

  updateName(...args: Parameters<Span['updateName']>): this {
    this.span.updateName(...args);
    return this;
  }

  end(...args: Parameters<Span['end']>): void {
    this.span.end(...args);
  }

  isRecording(): boolean {
    return this.span.isRecording();
  }
}

/** The tracer of the PostgreSQL instrumentation: every span it starts is a {@link PgClientSpan}. */
class PgClientTracer implements Tracer {
  constructor(private readonly tracer: Tracer) {}

  startSpan(...args: Parameters<Tracer['startSpan']>): Span {
    return new PgClientSpan(this.tracer.startSpan(...args));
  }

  // Three overloads in the interface; the callback is always the last argument.
  startActiveSpan<F extends (span: Span) => unknown>(name: string, ...rest: unknown[]): ReturnType<F> {
    const fn = rest[rest.length - 1] as F;
    const wrapped = (span: Span): unknown => fn(new PgClientSpan(span));
    const start = this.tracer.startActiveSpan as (name: string, ...args: unknown[]) => ReturnType<F>;
    return start.call(this.tracer, name, ...rest.slice(0, -1), wrapped);
  }
}

/**
 * Make every span of the PostgreSQL instrumentation export
 * {@link PG_SPAN_ERROR_STATUS} in place of the driver's error text (#2146).
 * One boundary for every statement, COMMIT and connect of the process, so no
 * writer has to remember it. It replaces the instrumentation's tracer provider
 * through the instrumentation's own `setTracerProvider`, so it must run after
 * `NodeSDK.start()`, which sets the provider of every instrumentation; exporters,
 * processors and sampling are whatever the SDK configured. Exported so the
 * integration test runs what production runs. Without the instrumentation
 * (disabled by `OTEL_NODE_DISABLED_INSTRUMENTATIONS`) there is no such span.
 */
export function withholdPgErrorText(instrumentations: readonly NamedInstrumentation[], provider: TracerProvider): void {
  const pg = instrumentations.find((instrumentation) => instrumentation.instrumentationName === PG_INSTRUMENTATION);
  pg?.setTracerProvider({
    getTracer: (...args: Parameters<TracerProvider['getTracer']>) => new PgClientTracer(provider.getTracer(...args)),
  });
}

/**
 * Configuration handed to `getNodeAutoInstrumentations()`. Exported so the
 * integration test exercises the exact config production runs with.
 *
 * HTTP, undici, pg and Redis are instrumented automatically. No Fastify
 * instrumentation is installed: requests appear as HTTP server spans.
 *
 * pg spans carry the statement text and never its bound values:
 * `enhancedDatabaseReporting` is pinned off, because the values of a page
 * write are the page (#2146). The text of a failed statement's error is
 * withheld separately ({@link withholdPgErrorText}).
 */
export function buildAutoInstrumentationConfig(): InstrumentationConfigMap {
  return {
    '@opentelemetry/instrumentation-fs': { enabled: false }, // too noisy
    '@opentelemetry/instrumentation-http': {
      redactedQueryParamsServer: REDACTED_SERVER_QUERY_PARAMS,
    },
    '@opentelemetry/instrumentation-pg': { enhancedDatabaseReporting: false },
  };
}

type OtelSdk = { shutdown: () => Promise<void> };

// Instrument cache for recordHistogram: OTel meters return a NEW histogram on
// every createHistogram call, so instruments must be created once and reused.
// Keyed by the meter itself, not module state — an instrument belongs to the
// meter that created it, and a restart of the SDK (or a test swapping the
// globalThis seam) must not serve instruments bound to a dead meter.
const histogramCaches = new WeakMap<object, Map<string, import('@opentelemetry/api').Histogram>>();

/**
 * Construct and start the OpenTelemetry NodeSDK.
 *
 * Called at top level from the `--import` preload (`telemetry-register.ts`) so
 * that instrumentations attach before the app graph loads. Idempotent: a second
 * call (e.g. the best-effort `initTelemetry()` from index.ts on the dev/tsx
 * path) is a no-op once the SDK is already running.
 */
export async function startTelemetry(): Promise<void> {
  const enabled = process.env.OTEL_ENABLED === 'true';

  if (!enabled) {
    logger.debug('OpenTelemetry disabled (set OTEL_ENABLED=true to enable)');
    return;
  }

  // Idempotent — never start the SDK twice.
  if ((globalThis as Record<string, unknown>)[SDK_KEY]) {
    return;
  }

  try {
    // Dynamic imports so OTel deps are not loaded when disabled
    const { NodeSDK } = await import('@opentelemetry/sdk-node');
    const { getNodeAutoInstrumentations } = await import(
      '@opentelemetry/auto-instrumentations-node'
    );
    const otelApi = await import('@opentelemetry/api');

    const serviceName = process.env.OTEL_SERVICE_NAME ?? 'compendiq-backend';

    // Build the SDK configuration
    const instrumentations = getNodeAutoInstrumentations(buildAutoInstrumentationConfig());
    const sdkConfig: ConstructorParameters<typeof NodeSDK>[0] = {
      serviceName,
      instrumentations: [instrumentations],
    };

    // Traces: same policy as the metrics block below (review r3 — the two
    // guards must stay twins). When any standard trace destination is
    // expressed — the general OTLP endpoint, the signal-specific traces
    // endpoint, or an explicit exporter choice including 'none' — pass no
    // exporter and let sdk-node's env-driven span-processor construction
    // honor it. Only the unconfigured dev default gets the console fallback.
    if (
      !process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      && !process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
      && !process.env.OTEL_TRACES_EXPORTER
    ) {
      const { ConsoleSpanExporter } = await import('@opentelemetry/sdk-trace-node' as string);
      sdkConfig.traceExporter = new ConsoleSpanExporter();
    }

    // Metrics (#1117): without a reader the SDK registers no MeterProvider
    // and every histogram records into the void. When no explicit reader is
    // passed, sdk-node already builds an env-driven one (OTEL_METRICS_EXPORTER
    // et al., defaulting to OTLP at the configured endpoint) — respect that
    // config wherever the operator expressed it: the general endpoint, the
    // signal-specific metrics endpoint, or an explicit exporter choice
    // (including 'none'). The one remaining gap is the dev default — enabled,
    // nothing configured — where the env default would export OTLP into
    // nowhere, so mirror the trace fallback above and print to console.
    if (
      !process.env.OTEL_EXPORTER_OTLP_ENDPOINT
      && !process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT
      && !process.env.OTEL_METRICS_EXPORTER
    ) {
      const { PeriodicExportingMetricReader, ConsoleMetricExporter } = await import(
        '@opentelemetry/sdk-metrics'
      );
      sdkConfig.metricReaders = [
        new PeriodicExportingMetricReader({
          exporter: new ConsoleMetricExporter(),
        }),
      ];
    }

    const sdk = new NodeSDK(sdkConfig);
    sdk.start();
    (globalThis as Record<string, unknown>)[SDK_KEY] = sdk;
    // After start(): it hands every instrumentation the global tracer provider.
    withholdPgErrorText(instrumentations, otelApi.trace.getTracerProvider());

    // Register a custom tracer for application-level spans
    const tracer = otelApi.trace.getTracer(serviceName);

    // Make the tracer available globally for custom spans
    (globalThis as Record<string, unknown>)[TRACER_KEY] = tracer;

    // Same seam for application-level metrics. metrics.getMeter delegates to
    // the MeterProvider the SDK just registered.
    (globalThis as Record<string, unknown>)[METER_KEY] = otelApi.metrics.getMeter(serviceName);

    logger.info(
      {
        serviceName,
        // Per-signal resolution matches sdk-node's own precedence: an
        // explicit exporter choice decides WHICH exporter runs (endpoints
        // only matter when that resolves to otlp), so consult it FIRST —
        // an endpoint-first chain would log a collector URL for a signal
        // the operator disabled with '=none' (review r4).
        tracesDestination: resolveSignalDestination(
          process.env.OTEL_TRACES_EXPORTER,
          process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT,
        ),
        metricsDestination: resolveSignalDestination(
          process.env.OTEL_METRICS_EXPORTER,
          process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
        ),
      },
      'OpenTelemetry initialized',
    );
  } catch (err) {
    // error, not warn: the operator explicitly asked for telemetry
    // (OTEL_ENABLED=true), and the historical failure mode here is the OTel
    // packages missing from the runtime image (hoisting regression — see the
    // root package.json deps-note), which otherwise leaves a deployment
    // silently blind while looking configured.
    logger.error({ err }, 'Failed to initialize OpenTelemetry - continuing without tracing/metrics');
  }
}

/**
 * Best-effort SDK startup for entrypoints not launched via the `--import`
 * preload (dev `tsx` and tests). In production the preload has already started
 * the SDK, so this call is a no-op. Kept as `initTelemetry` for backwards
 * compatibility with index.ts's startup sequence.
 */
export async function initTelemetry(): Promise<void> {
  await startTelemetry();
}

/**
 * Get the application tracer for creating custom spans.
 * Returns undefined if OTel is not initialized.
 */
export function getTracer(): import('@opentelemetry/api').Tracer | undefined {
  return (globalThis as Record<string, unknown>)[TRACER_KEY] as
    | import('@opentelemetry/api').Tracer
    | undefined;
}

/**
 * Get the application meter for creating custom metrics.
 * Returns undefined if OTel is not initialized.
 */
export function getMeter(): import('@opentelemetry/api').Meter | undefined {
  return (globalThis as Record<string, unknown>)[METER_KEY] as
    | import('@opentelemetry/api').Meter
    | undefined;
}

/**
 * Record a value on a named histogram. Transparent no-op when OTel is
 * disabled, mirroring {@link withSpan}. The instrument is created on first
 * use and cached — `options` (unit/description) therefore only take effect
 * on that first call for a given name.
 */
export function recordHistogram(
  name: string,
  value: number,
  attributes?: Record<string, string | number | boolean>,
  options?: { unit?: string; description?: string },
): void {
  const meter = getMeter();
  if (!meter) {
    return;
  }
  let cache = histogramCaches.get(meter);
  if (!cache) {
    cache = new Map();
    histogramCaches.set(meter, cache);
  }
  let histogram = cache.get(name);
  if (!histogram) {
    histogram = meter.createHistogram(name, options);
    cache.set(name, histogram);
  }
  histogram.record(value, attributes);
}

/**
 * Create a custom span for a named operation.
 * If OTel is not enabled, the function is called directly without tracing.
 *
 * The live span is passed to `fn` (undefined when tracing is off) so callers
 * can set attributes that only exist AFTER the work ran — hit counts, degraded
 * verdicts — which the upfront `attributes` parameter cannot carry.
 */
export async function withSpan<T>(
  name: string,
  fn: (span?: import('@opentelemetry/api').Span) => Promise<T>,
  attributes?: Record<string, string | number | boolean>,
): Promise<T> {
  const tracer = getTracer();
  if (!tracer) {
    return fn();
  }

  return tracer.startActiveSpan(name, async (span) => {
    try {
      if (attributes) {
        for (const [key, value] of Object.entries(attributes)) {
          span.setAttribute(key, value);
        }
      }
      const result = await fn(span);
      span.setStatus({ code: 1 }); // OK
      return result;
    } catch (err) {
      span.setStatus({ code: 2, message: (err as Error).message }); // ERROR
      span.recordException(err as Error);
      throw err;
    } finally {
      span.end();
    }
  });
}

/**
 * Gracefully shut down the OTel SDK (flushes pending spans and metrics).
 */
export async function shutdownTelemetry(): Promise<void> {
  const store = globalThis as Record<string, unknown>;
  const sdk = store[SDK_KEY] as OtelSdk | undefined;
  if (sdk) {
    try {
      await sdk.shutdown();
      logger.info('OpenTelemetry shut down');
    } catch (err) {
      logger.warn({ err }, 'Error shutting down OpenTelemetry');
    } finally {
      delete store[SDK_KEY];
      delete store[TRACER_KEY];
      delete store[METER_KEY];
      try {
        // The api globals are write-once: NodeSDK.shutdown() stops the
        // providers but leaves the DEAD ones registered, and a later
        // startTelemetry cannot re-register over them — every tracer/meter
        // handed out after a restart would silently point at a stopped
        // provider. Disabling here is what makes start→shutdown→start cycles
        // (tests, and any future hot-reconfigure) hand out live instruments.
        const otelApi = await import('@opentelemetry/api');
        otelApi.trace.disable();
        otelApi.metrics.disable();
      } catch {
        // api not loadable here means it was never loaded — nothing to clear.
      }
    }
  }
}
