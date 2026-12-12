import { Browser } from '@capacitor/browser'
import { Capacitor } from '@capacitor/core'

/** Opens one of HomeAuth's own pages (sign-up, account). In the phone apps it
 *  shows over the app (Custom Tabs, Safari View) instead of sending the user
 *  out to the browser, and `back` runs when they close it. HomeAuth won't be
 *  framed (frame-ancestors 'none'), and on the web the link's new tab is fine,
 *  so there the click goes through untouched. */
export function openHomeAuthPage(e: React.MouseEvent, url: string, back?: () => void) {
  if (!Capacitor.isNativePlatform()) return
  e.preventDefault()
  void Browser.removeAllListeners().then(() => {
    if (back) void Browser.addListener('browserFinished', back)
  })
  void Browser.open({ url, presentationStyle: 'popover', toolbarColor: '#0d0420' })
}
