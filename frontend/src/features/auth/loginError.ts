/** What a failed sign-in means for the login screen. API errors arrive as
 *  `<status>: <detail>`, and the detail is what tells the second-factor cases
 *  apart from a wrong password. */
export type LoginFailure = 'mfaRequired' | 'mfaInvalid' | 'badCredentials' | 'tooMany' | 'unreachable' | 'other'

export function loginFailure(status: number, message: string): LoginFailure {
  const detail = message.replace(/^\d+:\s*/, '')
  if (status === 401) {
    if (detail === 'mfa_required') return 'mfaRequired'
    if (detail === 'mfa_invalid') return 'mfaInvalid'
    return 'badCredentials'
  }
  if (status === 429) return 'tooMany'
  if (status === 502 || status === 503 || status === 504) return 'unreachable'
  return 'other'
}
