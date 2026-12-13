import {
  UsecaseDefaultResponseSchema,
  type LlmUsecase,
  type UsecaseDefault,
} from '@compendiq/contracts';
import { apiFetch } from './api';

/**
 * `GET /llm/usecase-default` as every caller asks it (#2133).
 *
 * `unassigned=empty` makes the server answer an unassigned use case with 200
 * and an all-null tuple instead of a 404, which the browser logs as a console
 * error on every page view. An older backend ignores the parameter and still
 * answers 404 (the request rejects with `statusCode: 404`, exactly as before);
 * a failure (503, network) rejects too.
 */
export function usecaseDefaultPath(usecase: LlmUsecase): string {
  return `/llm/usecase-default?usecase=${usecase}&unassigned=empty`;
}

/**
 * The resolved default, or `null` when nothing is assigned. `null` is the
 * success-shaped equivalent of the older 404: callers that treated a missing
 * query result as "no default" keep doing so, and no empty tuple is ever
 * handed to a surface that renders from `data`.
 */
export async function fetchUsecaseDefault(usecase: LlmUsecase): Promise<UsecaseDefault | null> {
  const parsed = UsecaseDefaultResponseSchema.parse(await apiFetch<unknown>(usecaseDefaultPath(usecase)));
  return parsed.model === null ? null : parsed;
}
