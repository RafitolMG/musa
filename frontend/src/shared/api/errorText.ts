import { t } from '@/shared/i18n'
import { ApiError } from './client'
import { errorKey, reasonKey } from './errors'

/** What to tell the user about a failed request: in their language when the
 *  failure is a known kind, the server's own words otherwise. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const k = errorKey(e.status, e.detail, e.reason)
    return k ? t(k.key, k.params) : e.detail || t('common.error')
  }
  // fetch() rejects with a TypeError when the server can't be reached.
  if (e instanceof TypeError) return t('apiError.network')
  return e instanceof Error && e.message ? e.message : t('common.error')
}

/** What to tell the user about a job that failed, from its error event. */
export function jobErrorText(ev: { message: string; reason?: string }): string {
  const k = reasonKey(ev.reason)
  return k ? t(k) : ev.message
}
