/**
 * Whether the connection is one to go easy on, apart from Capacitor so it can
 * be tested on plain Node. network.ts feeds it what the phone says.
 */

/** What @capacitor/network calls a connection. */
export type ConnectionType = 'wifi' | 'cellular' | 'none' | 'unknown'

/** The bits of navigator.connection that matter here. Only Android's WebView
 *  has it; iOS's doesn't, nor do Safari and Firefox. */
export type WebConnection = { type?: string; saveData?: boolean }

/** On mobile data, or the user asked to go easy on data. `native` is what the
 *  Network plugin last said (undefined off-native, or before it answers); when
 *  it doesn't know, navigator.connection gets the say. Data saver only comes
 *  from navigator.connection, so it's an Android thing. */
export function isMetered(native: ConnectionType | undefined, web: WebConnection | undefined): boolean {
  if (web?.saveData) return true
  const type = native && native !== 'unknown' ? native : web?.type
  return type === 'cellular'
}

/** The part of the Network plugin used here. */
export type NetworkSource = {
  getStatus(): Promise<{ connectionType: ConnectionType }>
  addListener(
    event: 'networkStatusChange',
    fn: (status: { connectionType: ConnectionType }) => void,
  ): Promise<unknown>
}

export type ConnectionTracker = {
  /** The last connection type the plugin gave, undefined until it gives one. */
  type(): ConnectionType | undefined
  /** Asks again, for when the change events may have been missed (the app was
   *  in the background). */
  refresh(): void
}

/** Keeps the plugin's last answer at hand for the callers that can't wait for
 *  a promise. A change event beats an answer to a question asked before it, so
 *  a slow getStatus can't put back the connection the phone just left. */
export function trackConnection(source: NetworkSource): ConnectionTracker {
  let current: ConnectionType | undefined
  let seq = 0
  const refresh = () => {
    const asked = ++seq
    source.getStatus().then(
      (s) => {
        if (asked === seq) current = s.connectionType
      },
      () => undefined,
    )
  }
  source
    .addListener('networkStatusChange', (s) => {
      seq++
      current = s.connectionType
    })
    .catch(() => undefined)
  refresh()
  return { type: () => current, refresh }
}

/** Which connections the downloads the app makes on its own may use (the new
 *  songs of a saved list, the list itself, covers): Wi-Fi only, the default,
 *  or mobile data as well. */
export type BackgroundNet = 'wifi' | 'any'

export function parseBackgroundNet(v: string | null | undefined): BackgroundNet {
  return v === 'any' ? 'any' : 'wifi'
}

/** Whether such a download may go out now. "Wi-Fi only" also holds back on
 *  Wi-Fi with data saver on, which asks to go easy whatever the connection. */
export function backgroundAllowed(pref: BackgroundNet, online: boolean, metered: boolean): boolean {
  return online && (pref === 'any' || !metered)
}
