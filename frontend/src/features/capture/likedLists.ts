import { t } from '@/shared/i18n'

/** The name for the copy of one of the YouTube likes lists, in the user's
 *  language: the server only has English ones. null for any other list. */
export function likedListName(listId: string | null | undefined): string | null {
  if (listId === 'LM') return t('import.ytmLiked')
  if (listId === 'LL') return t('import.ytLiked')
  return null
}

/** The `list` of a YouTube link; null when it has none. */
export function listIdOf(url: string): string | null {
  try {
    return new URL(url.trim()).searchParams.get('list')
  } catch {
    return null
  }
}
