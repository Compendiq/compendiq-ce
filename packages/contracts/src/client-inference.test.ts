import { describe, it, expect } from 'vitest';
import {
  ClientInferenceOrgPolicySchema,
  INACTIVE_CLIENT_INFERENCE_ORG_POLICY,
} from './client-inference.js';

describe('ClientInferenceOrgPolicySchema (#2133)', () => {
  it('accepts the inactive policy and an active one', () => {
    expect(ClientInferenceOrgPolicySchema.parse(INACTIVE_CLIENT_INFERENCE_ORG_POLICY)).toEqual(INACTIVE_CLIENT_INFERENCE_ORG_POLICY);
    expect(ClientInferenceOrgPolicySchema.safeParse({
      active: true, mode: 'mandated_offline_only', allowedModels: ['a'], enforceWebGpuOnly: true,
    }).success).toBe(true);
  });

  it.each([
    ['empty object', {}],
    ['missing mode', { active: false, allowedModels: [], enforceWebGpuOnly: false }],
    ['missing allowedModels', { active: false, mode: 'allowed', enforceWebGpuOnly: false }],
    ['missing enforceWebGpuOnly', { active: false, mode: 'allowed', allowedModels: [] }],
    ['unknown mode', { active: false, mode: 'wide_open', allowedModels: [], enforceWebGpuOnly: false }],
    ['non-boolean active', { active: 'no', mode: 'allowed', allowedModels: [], enforceWebGpuOnly: false }],
  ])('rejects a partial or malformed object: %s', (_n, value) => {
    expect(ClientInferenceOrgPolicySchema.safeParse(value).success).toBe(false);
  });
});
