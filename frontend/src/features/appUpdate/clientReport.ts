import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { api } from '@/shared/api/client'

let sent = false

/** Tells the server which app and version runs here, for the admin's list of
 *  devices. Once per start, and again after every sign-in, which opens a new
 *  session. Fire and forget: nothing waits on it and a failure goes unseen. */
export function reportClient(afterSignIn = false): void {
  if (sent && !afterSignIn) return
  sent = true
  send().catch(() => {})
}

async function send() {
  const platform = Capacitor.getPlatform()
  if (platform !== 'web' && platform !== 'android' && platform !== 'ios') return
  // On the phones, the installed release (what Settings shows); __APP_VERSION__
  // is a commit there, and the server only takes x.y.z or "dev".
  const version = platform === 'web' ? __APP_RELEASE__ : (await App.getInfo()).version
  await api.reportClient({ platform, version: /^\d+\.\d+\.\d+$/.test(version) ? version : 'dev' })
}
