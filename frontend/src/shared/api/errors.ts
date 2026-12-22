// Relative imports, and only es.ts: the tests type-check this on plain Node.
import type { es } from '../i18n/es.ts'

type MsgKey = keyof typeof es
type TParams = Record<string, string | number>

/** FastAPI's `detail` as one line: a string as is, a validation error (a list
 *  of `{loc, msg}`) as "field: problem; …". */
export function detailText(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail
      .map((d) => {
        if (!d || typeof d !== 'object') return String(d)
        const { loc, msg } = d as { loc?: unknown; msg?: unknown }
        const field = Array.isArray(loc) ? loc.filter((p) => p !== 'body').join('.') : ''
        return field ? `${field}: ${String(msg ?? '')}` : String(msg ?? '')
      })
      .join('; ')
  }
  return detail == null ? '' : JSON.stringify(detail)
}

// The server's `reason` codes, on a 400 or a job's error event.
const REASONS = new Map<string, MsgKey>([
  ['not_music', 'capture.notMusic'],
  ['private_not_yours', 'capture.privateNotYours'],
  ['relink', 'capture.relink'],
  ['link_to_import', 'capture.linkToImport'],
  ['google_down', 'capture.googleDown'],
  ['link_for_likes', 'capture.linkForLikes'],
  ['account_list', 'capture.accountList'],
])

/** The message for a server `reason`; null for none or one this app doesn't
 *  know yet, which then shows the server's own words. */
export function reasonKey(reason: string | null | undefined): MsgKey | null {
  return (reason && REASONS.get(reason)) || null
}

/** The message to show for an API failure, when there's a better one than
 *  the server's English `detail`. */
export function errorKey(
  status: number,
  detail: string,
  reason?: string | null,
): { key: MsgKey; params?: TParams } | null {
  const known = reasonKey(reason)
  if (known) return { key: known }
  const limit = /playlist limit reached \((\d+)\)/.exec(detail)
  if (status === 409 && limit) return { key: 'apiError.playlistLimit', params: { n: Number(limit[1]) } }
  if (status === 409 && detail.includes('paste the list again')) return { key: 'apiError.cantRetry' }
  if (status === 409) return { key: 'apiError.conflict' }
  if (status === 403) return { key: 'apiError.forbidden' }
  if (status === 404) return { key: 'apiError.notFound' }
  if (status === 413) return { key: 'apiError.tooLarge' }
  if (status === 422) return { key: 'apiError.invalid' }
  if (status === 429) return { key: 'apiError.tooMany' }
  if (status >= 500) return { key: 'apiError.server' }
  return null
}
