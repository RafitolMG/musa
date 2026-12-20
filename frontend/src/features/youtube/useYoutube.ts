/**
 * The user's own YouTube account, linked read-only through Google: its state,
 * connecting it on each platform, and what it brings to the Vídeos zone.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { App } from '@capacitor/app'
import { Browser } from '@capacitor/browser'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import { api } from '@/shared/api/client'
import type { YoutubeLink } from '@/shared/api/types'
import { RECOMMENDED_KEY } from '@/features/video/watchHistory'
import { useT } from '@/shared/i18n'
import { useToast } from '@/shared/ui/ToastProvider'
import { linkMoved } from './logic'

export const YT_LINK_KEY = ['youtube-link'] as const
export const SUBSCRIPTIONS_KEY = ['video-subscriptions'] as const

/** Linked and still allowed to read: a revoked link needs connecting again. */
export const connected = (l: YoutubeLink | undefined) => !!l?.linked && l.state !== 'revoked'

/** The lists the link feeds, asked again. */
function refreshLinked(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: SUBSCRIPTIONS_KEY })
  void qc.invalidateQueries({ queryKey: RECOMMENDED_KEY })
}

export function useYoutubeLink() {
  const qc = useQueryClient()
  return useQuery({
    queryKey: YT_LINK_KEY,
    queryFn: async () => {
      const before = qc.getQueryData<YoutubeLink>(YT_LINK_KEY)
      const now = await api.youtubeLink()
      if (linkMoved(before, now)) refreshLinked(qc)
      return now
    },
    staleTime: 30_000,
    // The first sync takes a while after linking: followed until it ends.
    refetchInterval: (q) => (q.state.data?.state === 'syncing' ? 3000 : false),
  })
}

const errorText = (t: ReturnType<typeof useT>) => (navigator.onLine ? t('common.error') : t('shell.offline'))

// Google's consent is valid for 10 minutes; a listener left by a browser that
// never said it closed goes after that.
const BROWSER_WAIT_MS = 10 * 60_000

/** «Conectar con Google». On the web this tab goes to Google and comes back
 *  to /videos (YoutubeReturn takes it from there). In the phone apps Google
 *  opens over the app, and the state is asked again when it closes or the
 *  app comes back to the front. */
export function useConnectYoutube() {
  const qc = useQueryClient()
  const t = useT()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  // A second tap before the first one's answer would open Google twice.
  const going = useRef(false)

  const done = useCallback(() => {
    going.current = false
    setBusy(false)
  }, [])

  // Back from Google's page with the browser's own back button: the page can
  // come out of the back-forward cache just as it was left, busy.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return
      done()
      void qc.invalidateQueries({ queryKey: YT_LINK_KEY })
    }
    window.addEventListener('pageshow', onShow)
    return () => window.removeEventListener('pageshow', onShow)
  }, [qc, done])

  const connect = useCallback(async () => {
    if (going.current) return
    going.current = true
    setBusy(true)
    const native = Capacitor.isNativePlatform()
    let url: string
    try {
      url = (await api.youtubeLinkStart(native ? 'app' : 'web')).url
    } catch {
      toast({ message: errorText(t), variant: 'err' })
      done()
      return
    }
    if (!native) {
      // Busy until the page goes.
      window.location.assign(url)
      return
    }
    const before = connected(qc.getQueryData<YoutubeLink>(YT_LINK_KEY))
    let told = false
    const check = async (closed: boolean) => {
      await qc.invalidateQueries({ queryKey: YT_LINK_KEY, refetchType: 'all' })
      const now = connected(qc.getQueryData<YoutubeLink>(YT_LINK_KEY))
      if (told || (!closed && !now)) return now
      told = true
      if (now && !before) toast({ message: t('youtube.linked'), variant: 'success' })
      else if (!now) toast({ message: t('youtube.notLinked') })
      return now
    }
    try {
      await openInApp(url, check)
    } catch {
      toast({ message: errorText(t), variant: 'err' })
    }
    done()
  }, [qc, t, toast, done])

  return { connect, busy }
}

/** Google over the app. `check` runs when the browser says it closed and
 *  whenever the app comes back to the front, until the account is linked or
 *  the consent has expired. */
async function openInApp(url: string, check: (closed: boolean) => Promise<boolean>) {
  const subs: Promise<PluginListenerHandle>[] = []
  let over = false
  const end = () => {
    if (over) return
    over = true
    window.clearTimeout(timer)
    for (const s of subs) void s.then((h) => h.remove())
  }
  const timer = window.setTimeout(end, BROWSER_WAIT_MS)
  const run = (closed: boolean) => {
    if (!over) void check(closed).then((linked) => linked && end())
  }
  // One browser at a time: this also drops what a HomeAuth page left.
  await Browser.removeAllListeners()
  // Android may say "finished" when the tab only went behind another app, so
  // coming back to the front is listened to as well. iOS's Safari view keeps
  // the app in front: there only Done ends it.
  subs.push(Browser.addListener('browserFinished', () => run(true)))
  subs.push(App.addListener('resume', () => run(false)))
  try {
    await Browser.open({ url, presentationStyle: 'popover', toolbarColor: '#0d0420' })
  } catch (e) {
    end()
    throw e
  }
}

/** Sync, disconnect and clear the "No me interesa", with their toasts. */
export function useYoutubeActions() {
  const qc = useQueryClient()
  const t = useT()
  const toast = useToast()
  const fail = () => toast({ message: errorText(t), variant: 'err' })

  const sync = useMutation({
    mutationFn: api.youtubeSync,
    onSuccess: () => void qc.invalidateQueries({ queryKey: YT_LINK_KEY }),
    onError: fail,
  })
  const unlink = useMutation({
    mutationFn: api.youtubeUnlink,
    onSuccess: () => {
      qc.setQueryData<YoutubeLink>(YT_LINK_KEY, { available: true, linked: false })
      qc.setQueryData(SUBSCRIPTIONS_KEY, { items: [] })
      void qc.invalidateQueries({ queryKey: RECOMMENDED_KEY })
      toast({ message: t('youtube.unlinked'), variant: 'success' })
    },
    onError: fail,
  })
  const clearDismissed = useMutation({
    mutationFn: api.clearDismissedVideos,
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: RECOMMENDED_KEY })
      toast({ message: t('youtube.dismissedCleared'), variant: 'success' })
    },
    onError: fail,
  })
  return { sync, unlink, clearDismissed }
}
