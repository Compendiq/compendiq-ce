import type { LicenseInfoResponse } from '@compendiq/contracts';

// ─── License Types ────────────────────────────────────────────────
// The canonical API response shape is defined in @compendiq/contracts
// (LicenseInfoResponseSchema). This interface extends it with UI-only
// fields that the backend may also include.

export type LicenseTier = 'community' | 'team' | 'business' | 'enterprise';

export interface LicenseInfo extends LicenseInfoResponse {
  tier: LicenseTier;
  displayKey?: string;
}

// ─── Enterprise Context Value ──────────────────────────────────────

export interface EnterpriseContextValue {
  /** License info from the backend */
  license: LicenseInfo | null;
  /** Whether the active license is a valid, non-community edition */
  isEnterprise: boolean;
  /** Whether a specific feature is enabled */
  hasFeature: (feature: string) => boolean;
  /** Loading state */
  isLoading: boolean;
}
