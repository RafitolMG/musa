/**
 * Full screen and picture in picture, which every platform does its own way.
 */
import { Capacitor, registerPlugin } from '@capacitor/core'

/** Native counterpart in android/.../VideoScreenPlugin.java. */
type VideoScreenPlugin = {
  enter(options: { landscape: boolean }): Promise<void>
  exit(): Promise<void>
}
const VideoScreen = registerPlugin<VideoScreenPlugin>('VideoScreen')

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

export function canPip(video: HTMLVideoElement | null): boolean {
  if (!video) return false
  if (document.pictureInPictureEnabled && !video.disablePictureInPicture) return true
  const w = video as WebkitVideo
  return typeof w.webkitSupportsPresentationMode === 'function' && w.webkitSupportsPresentationMode('picture-in-picture')
}

export function togglePip(video: HTMLVideoElement): void {
  if (document.pictureInPictureEnabled) {
    if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => {})
    else void video.requestPictureInPicture().catch(() => {})
    return
  }
  const w = video as WebkitVideo
  w.webkitSetPresentationMode?.(w.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture')
}
