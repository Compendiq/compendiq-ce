import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchUsecaseDefault, usecaseDefaultPath } from './usecase-default';

const mockApiFetch = vi.fn();
vi.mock('./api', () => ({ apiFetch: (...args: unknown[]) => mockApiFetch(...args) }));

const UUID = '11111111-1111-4111-8111-111111111111';

describe('fetchUsecaseDefault (#2133)', () => {
  beforeEach(() => mockApiFetch.mockReset());

  it('opts in to the empty answer', () => {
    expect(usecaseDefaultPath('auto_tag')).toBe('/llm/usecase-default?usecase=auto_tag&unassigned=empty');
  });

  it('returns the resolved tuple', async () => {
    const resolved = { usecase: 'chat', providerId: UUID, providerName: 'P', model: 'm', vision: true };
    mockApiFetch.mockResolvedValue(resolved);
    await expect(fetchUsecaseDefault('chat')).resolves.toEqual(resolved);
    expect(mockApiFetch).toHaveBeenCalledWith('/llm/usecase-default?usecase=chat&unassigned=empty');
  });

  it('returns null for the all-null tuple, the way a 404 reads as "no default"', async () => {
    mockApiFetch.mockResolvedValue({ usecase: 'chat', providerId: null, providerName: null, model: null, vision: null });
    await expect(fetchUsecaseDefault('chat')).resolves.toBeNull();
  });

  it('lets a 404 (older backend) and a 503 reject unchanged', async () => {
    const notFound = Object.assign(new Error('Not found'), { statusCode: 404 });
    mockApiFetch.mockRejectedValueOnce(notFound);
    await expect(fetchUsecaseDefault('chat')).rejects.toBe(notFound);
    const unavailable = Object.assign(new Error('Unavailable'), { statusCode: 503 });
    mockApiFetch.mockRejectedValueOnce(unavailable);
    await expect(fetchUsecaseDefault('chat')).rejects.toBe(unavailable);
  });

  it('rejects a mixed tuple instead of reading it as an assignment or as nothing', async () => {
    mockApiFetch.mockResolvedValue({ usecase: 'chat', providerId: UUID, providerName: 'P', model: null, vision: null });
    await expect(fetchUsecaseDefault('chat')).rejects.toThrow();
    mockApiFetch.mockResolvedValue({ usecase: 'chat', providerId: null, providerName: null, model: 'm', vision: null });
    await expect(fetchUsecaseDefault('chat')).rejects.toThrow();
  });
});
