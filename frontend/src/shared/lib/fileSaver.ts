import { Capacitor, registerPlugin } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { FileTransfer } from '@capacitor/file-transfer'
import { api } from '@/shared/api/client'
import type { MsgKey } from '@/shared/i18n'

/** Native counterpart in android/.../FileSaverPlugin.java. */
type FileSaverPlugin = {
  downloadUrl(options: { url: string; filename: string }): Promise<{ filename: string }>
  saveText(options: {
    filename: string
    text: string
    mimeType?: string
  }): Promise<{ filename: string }>
}

const FileSaver = registerPlugin<FileSaverPlugin>('FileSaver')

// The plugin is Android's. On iOS the app's Documents folder is visible in the
// Files app (UIFileSharingEnabled), so a saved file goes there.
const isIOS = Capacitor.getPlatform() === 'ios'

/** True where a browser download can't work: in the APK the page origin is
 *  https://localhost, so an <a download> pointing at the backend's host is
 *  cross-origin and silently ignored — the file never lands anywhere. */
export const savesNatively = (): boolean => Capacitor.isNativePlatform()

/** Where a saved file ends up, for user-facing copy: the folder as the
 *  phone names it, in the UI's language. */
export const SAVE_LOCATION: MsgKey = isIOS ? 'device.iosFiles' : 'device.downloads'

/** A name not taken yet in Documents: "a.mp3", then "a (1).mp3"… */
async function freeDocumentsPath(filename: string): Promise<string> {
  const dot = filename.lastIndexOf('.')
  const stem = dot > 0 ? filename.slice(0, dot) : filename
  const ext = dot > 0 ? filename.slice(dot) : ''
  for (let i = 0; ; i++) {
    const name = i ? `${stem} (${i})${ext}` : filename
    try {
      await Filesystem.stat({ path: name, directory: Directory.Documents })
    } catch {
      return name
    }
  }
}

function anchorDownload(url: string, filename: string, revoke = false) {
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  if (revoke) URL.revokeObjectURL(url)
}

/** Save a server-hosted file to the device. Rejects with a usable message. */
export async function saveUrlToDevice(url: string, filename: string): Promise<void> {
  if (!savesNatively()) {
    // Programmatic anchor-click is more reliable than `window.location.href`:
    // setting `location.href` is treated as a navigation that the browser may
    // silently cancel (popup blockers, race with React re-renders, reverse
    // proxies that strip Content-Disposition).
    anchorDownload(url, filename)
    return
  }
  if (isIOS) {
    const path = await freeDocumentsPath(filename)
    const { uri } = await Filesystem.getUri({ path, directory: Directory.Documents })
    await FileTransfer.downloadFile({ url, path: uri })
    return
  }
  await FileSaver.downloadUrl({ url, filename })
}

/** Save the file a finished job left on the server. It can be fetched once. */
export async function saveJobFile(jobId: string, filename: string): Promise<void> {
  // /api/file is media-token authed and the native saver fetches outside the
  // WebView (no cookie jar), so the URL has to carry a token: fileUrl mints
  // the file-scoped one.
  await saveUrlToDevice(await api.fileUrl(jobId), filename)
}

/** Save text generated in the page (the playlist JSON export) to the device. */
export async function saveTextToDevice(
  filename: string,
  text: string,
  mimeType = 'application/octet-stream',
): Promise<void> {
  if (!savesNatively()) {
    const url = URL.createObjectURL(new Blob([text], { type: mimeType }))
    anchorDownload(url, filename, true)
    return
  }
  if (isIOS) {
    const path = await freeDocumentsPath(filename)
    await Filesystem.writeFile({ path, data: text, directory: Directory.Documents, encoding: Encoding.UTF8 })
    return
  }
  await FileSaver.saveText({ filename, text, mimeType })
}
