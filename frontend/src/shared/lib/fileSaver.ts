import { Capacitor, registerPlugin } from '@capacitor/core'
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem'
import { FileTransfer } from '@capacitor/file-transfer'
import { api } from '@/shared/api/client'
import type { MsgKey } from '@/shared/i18n'

/** Native counterpart in android/.../FileSaverPlugin.java. */
type FileSaverPlugin = {
  /** `id` is the DownloadManager download; builds before it was added don't
   *  send it. */
  downloadUrl(options: { url: string; filename: string }): Promise<{ filename: string; id?: number }>
  saveText(options: {
    filename: string
    text: string
    mimeType?: string
  }): Promise<{ filename: string }>
  downloadInfo(options: { id: number }): Promise<AndroidDownload>
  removeDownload(options: { id: number }): Promise<{ removed: boolean }>
}

/** Where a download started by `downloadUrl` stands. `uri` (content://) and
 *  `size` once it has finished and the file is still there; `missing` when
 *  the download or its file is gone. */
export type AndroidDownload =
  | { status: 'done'; uri: string; size: number }
  | { status: 'running'; bytes: number; total: number }
  | { status: 'failed' | 'missing' }

/** A file the app saved, to find it again. */
export type DeviceFile = { platform: 'android'; id: number } | { platform: 'ios'; path: string }
export type SavedToDevice = { filename: string; file: DeviceFile | null }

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

/** Save a server-hosted file to the device. Rejects with a usable message.
 *  Null in a browser, which keeps where it went to itself. */
export async function saveUrlToDevice(url: string, filename: string): Promise<SavedToDevice | null> {
  if (!savesNatively()) {
    // Programmatic anchor-click is more reliable than `window.location.href`:
    // setting `location.href` is treated as a navigation that the browser may
    // silently cancel (popup blockers, race with React re-renders, reverse
    // proxies that strip Content-Disposition).
    anchorDownload(url, filename)
    return null
  }
  if (isIOS) {
    const path = await freeDocumentsPath(filename)
    const { uri } = await Filesystem.getUri({ path, directory: Directory.Documents })
    await FileTransfer.downloadFile({ url, path: uri })
    return { filename: path, file: { platform: 'ios', path } }
  }
  const r = await FileSaver.downloadUrl({ url, filename })
  return { filename: r.filename, file: typeof r.id === 'number' ? { platform: 'android', id: r.id } : null }
}

/** Save the file a finished job left on the server. It can be fetched once. */
export async function saveJobFile(jobId: string, filename: string): Promise<SavedToDevice | null> {
  // /api/file is media-token authed and the native saver fetches outside the
  // WebView (no cookie jar), so the URL has to carry a token: fileUrl mints
  // the file-scoped one.
  return saveUrlToDevice(await api.fileUrl(jobId), filename)
}

/** Android: how a download handed to the system goes. */
export function androidDownload(id: number): Promise<AndroidDownload> {
  return FileSaver.downloadInfo({ id })
}

/** Android: cancel a download handed to the system, or delete the file it
 *  wrote. */
export async function removeAndroidDownload(id: number): Promise<void> {
  await FileSaver.removeDownload({ id })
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
