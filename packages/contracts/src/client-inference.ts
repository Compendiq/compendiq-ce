import { z } from 'zod';

/**
 * #2133 — `GET /api/client-inference/policy`: the organization's policy for
 * in-browser inference. The enterprise route returns the active policy; the
 * community fallback answers `INACTIVE_CLIENT_INFERENCE_ORG_POLICY`.
 */
export const ClientInferenceOrgModeSchema = z.enum([
  'allowed',
  'mandated_offline_only',
  'disabled_server_only',
]);
export type ClientInferenceOrgMode = z.infer<typeof ClientInferenceOrgModeSchema>;

export const ClientInferenceOrgPolicySchema = z.object({
  active: z.boolean(),
  mode: ClientInferenceOrgModeSchema,
  allowedModels: z.array(z.string()),
  enforceWebGpuOnly: z.boolean(),
});
export type ClientInferenceOrgPolicy = z.infer<typeof ClientInferenceOrgPolicySchema>;

/** What a deployment without an organization policy answers (community). */
export const INACTIVE_CLIENT_INFERENCE_ORG_POLICY: ClientInferenceOrgPolicy = {
  active: false,
  mode: 'allowed',
  allowedModels: [],
  enforceWebGpuOnly: false,
};
