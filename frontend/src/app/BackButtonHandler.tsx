import { useEffect } from 'react'
import { App } from '@capacitor/app'
import { runTopBackHandler } from '@/shared/lib/backStack'
import { getNowPlaying } from '@/features/player/nowPlayingStore'

/**
 * Wire the Android hardware back button / edge-back gesture to in-app
 * navigation. Priority: dismiss an open overlay → step back in history → exit
 * at the root, or only go to the background with something loaded: exiting
 * destroys the WebView, which plays the music and answers Android Auto. Mount once inside
 * the router. Android only: the listener never fires on the web or iOS.
 */
export function BackButtonHandler() {
  useEffect(() => {
    const handle = App.addListener('backButton', ({ canGoBack }) => {
      if (runTopBackHandler()) return
      if (canGoBack) {
        window.history.back()
      } else if (getNowPlaying().key) {
        void App.minimizeApp()
      } else {
        void App.exitApp()
      }
    })
    return () => {
      void handle.then((h) => h.remove())
    }
  }, [])
  return null
}
