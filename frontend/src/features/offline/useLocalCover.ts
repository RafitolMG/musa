import { useSyncExternalStore } from 'react'
import { offlineIndex } from './offlineIndex'

/** The cover saved on the device with a download of this video, or null. It
 *  shows with no connection and costs no data, and it follows the index: a
 *  cover swapped for a bigger one (see coverRefresh) shows at once, and the
 *  old file, which goes right after, is never asked for again. */
export function useLocalCover(videoId: string): string | null {
  return useSyncExternalStore(offlineIndex.subscribe, () => offlineIndex.getCover(videoId))
}
