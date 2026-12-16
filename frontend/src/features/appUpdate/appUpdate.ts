import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { useSyncExternalStore } from 'react'
import { AppUpdater } from './nativeUpdater'
import { fetchReleases, trustedFile, type MobileRelease } from './releases'
import { openSideStore } from './sideStore'

/** The phone apps' view of the newest mobile release. On Android the APK is
 *  fetched in the background as soon as it's seen, so "install" is one tap. */
export type UpdateState =
  | { kind: 'none' }
  | { kind: 'available'; release: MobileRelease }
  | { kind: 'downloading'; release: MobileRelease; pct: number }
  | { kind: 'ready'; release: MobileRelease }
  | { kind: 'installing'; release: MobileRelease }

const platform = Capacitor.getPlatform()
export const updatesSupported = platform === 'android' || platform === 'ios'

let state: UpdateState = { kind: 'none' }
const listeners = new Set<() => void>()

function set(next: UpdateState) {
  state = next
  for (const l of listeners) l()
}

function subscribe(l: () => void) {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export function useAppUpdate(): UpdateState {
  return useSyncExternalStore(subscribe, () => state)
}

export function getUpdateState(): UpdateState {
  return state
}

let currentBuild: Promise<number> | null = null
const ownBuild = () => (currentBuild ??= App.getInfo().then((i) => Number(i.build) || 0))

/** 'newer' when there's a release above the installed build. Throws only when
 *  `force` and the server can't be asked. */
export async function checkForUpdate(force = false): Promise<'newer' | 'current'> {
  if (!updatesSupported) return 'current'
  const releases = await fetchReleases(force)
  const release = releases?.mobile
  const file = release && trustedFile(release.files[platform === 'android' ? 'YTDL-android.apk' : 'YTDL-ios.ipa'])
  if (!release || !file || release.build <= (await ownBuild())) {
    if (state.kind !== 'installing') set({ kind: 'none' })
    return 'current'
  }
  if (state.kind !== 'none' && state.kind !== 'available' && state.release.version === release.version) return 'newer'
  if (platform === 'android') void download(release)
  else set({ kind: 'available', release })
  return 'newer'
}

let progressHooked = false

async function download(release: MobileRelease): Promise<boolean> {
  const apk = trustedFile(release.files['YTDL-android.apk'])
  if (!apk) return false
  if (!progressHooked) {
    progressHooked = true
    void AppUpdater.addListener('progress', ({ received, total }) => {
      if (state.kind === 'downloading' && total > 0) {
        const pct = Math.floor((received / total) * 100)
        if (pct !== state.pct) set({ ...state, pct })
      }
    })
  }
  set({ kind: 'downloading', release, pct: 0 })
  try {
    await AppUpdater.download({ url: apk.url, version: release.version, sha256: apk.sha256, size: apk.size })
    set({ kind: 'ready', release })
    return true
  } catch {
    set({ kind: 'available', release })
    return false
  }
}

/** What the update button does. 'needs-permission' means Android has just
 *  opened the screen where the user allows this app to install apps. */
export async function applyUpdate(): Promise<'started' | 'needs-permission' | 'failed'> {
  const s = state
  if (s.kind === 'none' || s.kind === 'downloading' || s.kind === 'installing') return 'failed'
  if (platform === 'ios') {
    return (await openSideStore()) ? 'started' : 'failed'
  }
  if (s.kind === 'available' && !(await download(s.release))) return 'failed'
  const install = () => AppUpdater.install({ version: s.release.version })
  try {
    let status
    try {
      status = (await install()).status
    } catch (e) {
      // Android can clear the downloaded APK from the cache while the app runs:
      // fetch it again rather than fail on every tap until a restart.
      if (s.kind !== 'ready' || !(await download(s.release))) throw e
      status = (await install()).status
    }
    if (status === 'started') set({ kind: 'installing', release: s.release })
    return status
  } catch {
    return 'failed'
  }
}

let installFailed: (() => void) | null = null

/** Called when PackageInstaller reports a failure. A success replaces the app,
 *  so nothing here runs; the user cancelling the dialog just leaves it ready. */
export function onInstallFailed(cb: () => void): void {
  if (platform !== 'android') return
  if (!installFailed) {
    void AppUpdater.addListener('installResult', ({ status }) => {
      if (state.kind === 'installing') set({ kind: 'ready', release: state.release })
      if (status === 'failed') installFailed?.()
    })
  }
  installFailed = cb
}
