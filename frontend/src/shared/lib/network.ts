/** On mobile data, or the user asked to go easy on data. Only Android's
 *  WebView tells; iOS's says nothing either way, so there it's never. */
export function onMeteredConnection(): boolean {
  const c = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection
  return !!c?.saveData || c?.type === 'cellular'
}
