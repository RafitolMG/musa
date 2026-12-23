/**
 * Full screen and picture in picture, which every platform does its own way.
 */
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { Box } from './background'

/** Native counterpart in android/.../VideoScreenPlugin.java. */
type VideoScreenPlugin = {
  enter(options: { landscape: boolean }): Promise<void>
  exit(): Promise<void>
  pipInfo(): Promise<{ available: boolean }>
  setPlaying(options: { playing: boolean; width?: number; height?: number; rect?: Box }): Promise<void>
  enterPip(): Promise<{ entered: boolean }>
  /** The activity went into picture in picture or out of it; `closed` when
   *  the user closed the small window. */
  addListener(event: 'pip', cb: (e: { active: boolean; closed: boolean }) => void): Promise<PluginListenerHandle>
}
const VideoScreen = registerPlugin<VideoScreenPlugin>('VideoScreen')

const isAndroid = Capacitor.getPlatform() === 'android'

type WebkitVideo = HTMLVideoElement & {
  webkitEnterFullscreen?: () => void
  webkitExitFullscreen?: () => void
  webkitDisplayingFullscreen?: boolean
  webkitSupportsPresentationMode?: (mode: string) => boolean
  webkitSetPresentationMode?: (mode: string) => void
  webkitPresentationMode?: string
}

/**
 * element: the Fullscreen API on the player, controls and all.
 * app: Android's WebView drops that at once (Capacitor's chrome client), so
 *   the page fills the window with the player and the app hides the bars.
 * video: an iPhone only lets the <video> itself go full screen, in its own
 *   player.
 */
export type FullscreenWay = 'element' | 'app' | 'video'

export function fullscreenWay(video: HTMLVideoElement | null): FullscreenWay | null {
  if (Capacitor.getPlatform() === 'android') return 'app'
  if (document.fullscreenEnabled) return 'element'
  if (typeof (video as WebkitVideo | null)?.webkitEnterFullscreen === 'function') return 'video'
  return null
}

export function enterVideoFullscreen(video: HTMLVideoElement): void {
  ;(video as WebkitVideo).webkitEnterFullscreen?.()
}

/** Out of an iPhone's own full-screen player, back to the page. */
export function exitVideoFullscreen(video: HTMLVideoElement): void {
  const w = video as WebkitVideo
  if (w.webkitDisplayingFullscreen) w.webkitExitFullscreen?.()
}

/** The app's own full screen (Android): bars hidden, sideways for a landscape video. */
export function appFullscreen(on: boolean, landscape = true): void {
  void (on ? VideoScreen.enter({ landscape }) : VideoScreen.exit()).catch(() => {})
}

type Orientation = ScreenOrientation & { lock?: (o: string) => Promise<void>; unlock?: () => void }

/** A phone turns sideways for a landscape video in full screen. Browsers only
 *  allow it in full screen, and desktop ones not at all: failing is fine. */
export function lockLandscape(): void {
  const o = screen.orientation as Orientation | undefined
  o?.lock?.('landscape').catch(() => {})
}

export function unlockOrientation(): void {
  try {
    ;(screen.orientation as Orientation | undefined)?.unlock?.()
  } catch {
    /* never locked */
  }
}

let appPip: Promise<boolean> | null = null

/** Android's WebView has no picture in picture of its own: the app's whole
 *  window goes small instead, when the phone and the user allow it. */
export function appPipAvailable(): Promise<boolean> {
  if (!isAndroid) return Promise.resolve(false)
  appPip ??= VideoScreen.pipInfo().then(
    (r) => r.available,
    () => false,
  )
  return appPip
}

/** `app` is what appPipAvailable() said. */
export function canPip(video: HTMLVideoElement | null, app = false): boolean {
  if (!video) return false
  if (isAndroid) return app
  if (document.pictureInPictureEnabled && !video.disablePictureInPicture) return true
  const w = video as WebkitVideo
  return typeof w.webkitSupportsPresentationMode === 'function' && w.webkitSupportsPresentationMode('picture-in-picture')
}

export function togglePip(video: HTMLVideoElement): void {
  // Inside the small window there is no button: only going in.
  if (isAndroid) {
    void VideoScreen.enterPip().catch(() => {})
    return
  }
  if (document.pictureInPictureEnabled) {
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {})
    else void video.requestPictureInPicture().catch(() => {})
    return
  }
  const w = video as WebkitVideo
  w.webkitSetPresentationMode?.(w.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture')
}

// Android: the app's window in picture in picture, whichever player is in it.
type PipEvent = { active: boolean; closed: boolean }
let inAppPip = false
const pipListeners = new Set<(e: PipEvent) => void>()
if (isAndroid) {
  void VideoScreen.addListener('pip', (e) => {
    inAppPip = e.active
    // The page shows the video alone, or what waits for the next one.
    document.body.classList.toggle('video-pip', e.active)
    for (const l of pipListeners) l(e)
  }).catch(() => {})
}

export function appPipActive(): boolean {
  return inAppPip
}

export function onAppPip(cb: (e: PipEvent) => void): () => void {
  pipListeners.add(cb)
  return () => void pipListeners.delete(cb)
}

/** For useSyncExternalStore. */
export function subscribeAppPip(cb: () => void): () => void {
  return onAppPip(cb)
}

/** Android: a video plays, or the next one is about to, so the page stays
 *  shown with the screen off and the app goes into picture in picture when
 *  left. */
export function setAppPlaying(o: { playing: boolean; width?: number; height?: number; rect?: Box }): void {
  if (isAndroid) void VideoScreen.setPlaying(o).catch(() => {})
}
