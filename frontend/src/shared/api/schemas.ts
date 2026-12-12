/**
 * Runtime checks for the API boundary, scoped to the small auth responses
 * where a silent contract drift would fail confusingly far from the cause.
 * Plain type guards: zod was ~40% of the shared vendor chunk for these two.
 */

export type Validator<T> = (data: unknown) => data is T

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null
}

export type Whoami = {
  user_id: string
  username: string
  role: 'ADMIN' | 'USER'
  /** The rest is the HomeAuth account as of the last login or token refresh. */
  name?: string | null
  surname?: string | null
  email?: string | null
  mfa_enabled?: boolean | null
  member_since?: string | null
  avatar_url?: string | null
}

export const whoamiSchema: Validator<Whoami> = (d): d is Whoami =>
  isObject(d) &&
  typeof d.user_id === 'string' &&
  typeof d.username === 'string' &&
  (d.role === 'ADMIN' || d.role === 'USER')

export const mediaTokenSchema: Validator<{ token: string; expires_in: number }> = (
  d,
): d is { token: string; expires_in: number } =>
  isObject(d) && typeof d.token === 'string' && typeof d.expires_in === 'number'
