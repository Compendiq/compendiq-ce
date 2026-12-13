import type { EnterprisePlugin, LicenseInfo } from './types.js';
import { noopPlugin } from './noop.js';
import { logger } from '../utils/logger.js';

let cached: EnterprisePlugin | null = null;
let loaded = false;
let loadState: 'unloaded' | 'community' | 'enterprise' | 'failed' = 'unloaded';

/** Package eligibility, independent of the licence and the noop fallback. */
export function getEnterpriseLoadState(): typeof loadState {
  return loadState;
}

// Module-level license reference populated by `setCurrentLicense()` from
// `app.ts` during bootstrap. Needed so non-Fastify callers (background
// workers like the Confluence sync loop, BullMQ handlers) can query feature
// gates without routing through `FastifyInstance#license`. Intentionally
// a simple module-scoped value: the license is effectively immutable for
// the process (only `/api/admin/license` updates invalidate it, and EE code
// refreshes its own caches independently).
let currentLicense: LicenseInfo | null = null;

/**
 * Attempts to load the enterprise plugin via dynamic import.
 *
 * - If @compendiq/enterprise is installed and exports a valid plugin,
 *   it is returned and cached.
 * - If the package is not installed (normal for community edition),
 *   the noop plugin is returned silently. No error, no warning.
 * - If the package IS present but fails to load (broken build, missing
 *   transitive dep, top-level boot error), the failure is logged at error
 *   level before falling back to noop — this is a real misconfiguration,
 *   not normal community mode, and must not be swallowed.
 * - Result is cached after the first call; subsequent calls are synchronous.
 */
export async function loadEnterprisePlugin(): Promise<EnterprisePlugin> {
  if (loaded) return cached ?? noopPlugin;

  try {
    // Dynamic import — the package is never in package.json dependencies.
    // It is installed separately via .npmrc + GitHub Packages registry.
    const mod = (await import('@compendiq/enterprise')) as { default?: unknown };

    // The plugin is the package's DEFAULT export — the one object that
    // carries the required members AND the optional hooks (#280:
    // `resolveAiPolicyCreationDefault`, `onAiDecision`,
    // `persistAiPolicyChange`). The package also re-exports a few required
    // members by name for convenience, but the optional hooks are only
    // reachable on the default object, so the namespace is never used as the
    // plugin.
    const candidate = mod?.default as Partial<EnterprisePlugin> | undefined;
    if (candidate && typeof candidate === 'object' && typeof candidate.validateLicense === 'function') {
      cached = candidate as EnterprisePlugin;
      loadState = 'enterprise';
      logger.info({ version: candidate.version }, 'Enterprise plugin loaded');
    } else {
      logger.warn('Enterprise package found but its default export is not a plugin');
      cached = null;
      loadState = 'failed';
    }
  } catch (err) {
    // Only genuine package-absence is silent (normal for community edition).
    // Node reports it as ERR_MODULE_NOT_FOUND whose message quotes the
    // missing specifier: "Cannot find package '@compendiq/enterprise' ...".
    // A missing transitive dependency raises the same code but quotes the
    // DEP's name instead, so the specifier check keeps this discriminating.
    const e = err as NodeJS.ErrnoException;
    const packageMissing =
      e?.code === 'ERR_MODULE_NOT_FOUND' &&
      typeof e.message === 'string' &&
      e.message.includes("'@compendiq/enterprise'");
    loadState = packageMissing ? 'community' : 'failed';

    if (!packageMissing) {
      logger.error(
        { err },
        'Enterprise package present but failed to load — falling back to community mode',
      );
    }
    cached = null;
  }

  loaded = true;
  return cached ?? noopPlugin;
}

/**
 * Synchronous getter for the enterprise plugin.
 *
 * Only valid after loadEnterprisePlugin() has been awaited at least once
 * (done during app bootstrap in app.ts). Before that, returns noopPlugin.
 */
export function getEnterprisePlugin(): EnterprisePlugin {
  return cached ?? noopPlugin;
}

/**
 * Register the validated license for callers that run outside a Fastify
 * request context (background workers, sync loops, BullMQ jobs). `app.ts`
 * invokes this once during bootstrap immediately after `validateLicense()`
 * returns. Callers that already have `app.license` should keep using that —
 * this helper only exists to bridge module-scope callers.
 */
export function setCurrentLicense(license: LicenseInfo | null): void {
  currentLicense = license;
}

/**
 * Single-argument feature-flag check for module-scope callers that cannot
 * reach `FastifyInstance#license` (e.g. the Confluence sync worker). Thin
 * wrapper around `plugin.isFeatureEnabled(feature, currentLicense)` — the
 * noop plugin in CE always returns `false`, so CE builds are inherently
 * gated regardless of whether `setCurrentLicense()` has been called.
 */
export function isFeatureEnabled(feature: string): boolean {
  const plugin = cached ?? noopPlugin;
  return plugin.isFeatureEnabled(feature, currentLicense);
}

/**
 * Reset internal state. Exposed only for testing.
 * @internal
 */
export function _resetForTesting(): void {
  cached = null;
  loaded = false;
  loadState = 'unloaded';
  currentLicense = null;
}
