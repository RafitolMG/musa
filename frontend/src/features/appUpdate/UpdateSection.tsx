import { App } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { Download, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { fmtPercent, useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { useToast } from '@/shared/ui/ToastProvider'
import { checkForUpdate, useAppUpdate } from './appUpdate'
import { runUpdate } from './UpdateNotice'

/** The installed version on the phone apps: the release's, then the commit. */
export function useAppVersion(): string {
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    if (Capacitor.isNativePlatform()) void App.getInfo().then((i) => setVersion(i.version))
  }, [])
  return version ? `${version} · ${__APP_VERSION__}` : __APP_VERSION__
}

/** The "App" card's update line on the phone apps. */
export function UpdateSection() {
  const t = useT()
  const toast = useToast()
  const update = useAppUpdate()
  const [checking, setChecking] = useState(false)

  const check = async () => {
    setChecking(true)
    try {
      if ((await checkForUpdate(true)) === 'current') toast({ message: t('appUpdate.upToDate'), variant: 'success' })
    } catch {
      toast({ message: t('appUpdate.checkFailed'), variant: 'err' })
    } finally {
      setChecking(false)
    }
  }

  const ios = Capacitor.getPlatform() === 'ios'
  let status: string | null = null
  if (update.kind === 'downloading') status = t('appUpdate.downloading', { version: update.release.version, pct: fmtPercent(update.pct) })
  else if (update.kind === 'installing') status = t('appUpdate.installing', { version: update.release.version })
  else if (update.kind === 'ready') status = t('appUpdate.ready', { version: update.release.version })
  else if (update.kind === 'available') status = t('appUpdate.available', { version: update.release.version })

  return (
    <div className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className={status ? 'text-sm text-ink-hi' : 'text-sm text-ink-lo'}>{status ?? t('appUpdate.none')}</span>
        {update.kind === 'ready' || update.kind === 'available' ? (
          <Button variant="primary" icon={<Download className="size-4" />} onClick={() => void runUpdate(t, toast)}>
            {t(ios ? 'appUpdate.openSideStore' : update.kind === 'ready' ? 'appUpdate.install' : 'appUpdate.update')}
          </Button>
        ) : (
          update.kind === 'none' && (
            <Button icon={<RefreshCw className="size-4" />} busy={checking} onClick={() => void check()}>
              {t('appUpdate.check')}
            </Button>
          )
        )}
      </div>
      {ios && update.kind === 'available' && <p className="mt-3 text-sm leading-relaxed text-ink-lo">{t('appUpdate.sideStoreHint')}</p>}
    </div>
  )
}
