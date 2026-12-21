import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { Network } from '@capacitor/network'
import { isMetered, trackConnection, type WebConnection } from './metered'

// In the app the Network plugin says what the phone is on: iOS's WebView has
// no navigator.connection, and on Android both ask the system the same thing,
// so one rule does for the two phones. Not on the web, where all the plugin has
// is navigator.connection itself, and where there's no type it goes by the
// speed guess: "cellular" for a slow line, "wifi" for a fast one.
const tracker = Capacitor.isNativePlatform() ? trackConnection(Network) : null
// Back from the background the change events may not have come.
if (tracker) void App.addListener('resume', tracker.refresh).catch(() => undefined)

/** On mobile data, or the user asked to go easy on data (Android's data saver).
 *  Synchronous: until the plugin first answers, a moment after the app starts,
 *  only Android can tell. */
export function onMeteredConnection(): boolean {
  const web = (navigator as Navigator & { connection?: WebConnection }).connection
  return isMetered(tracker?.type(), web)
}
