import { useQuery } from '@tanstack/react-query'
import { Copy, Download, Smartphone } from 'lucide-react'
import { fetchReleases, trustedFile } from '@/features/appUpdate/releases'
import { SIDESTORE_SOURCE, sideStoreAddSource } from '@/features/appUpdate/sideStore'
import { useT, type MsgKey } from '@/shared/i18n'
import { buttonClass } from '@/shared/ui/Button'
import { useToast } from '@/shared/ui/ToastProvider'
import { LoadError } from '@/shared/ui/LoadError'

type Platform = 'windows' | 'macos' | 'linux'
type Phone = 'android' | 'ios'

/** Stable names: the desktop release workflow uploads every build under them,
 *  so `latest/download` always serves the newest one. */
const RELEASES = 'https://github.com/RafitolMG/musa-releases/releases/latest/download'

const BUILDS: Record<Platform, { name: string; hint: MsgKey; files: { file: string; format: string }[] }> = {
  windows: { name: 'Windows', hint: 'desktopApp.windowsHint', files: [{ file: 'YTDL-windows-x64-setup.exe', format: '.exe' }] },
  macos: { name: 'macOS', hint: 'desktopApp.macosHint', files: [{ file: 'YTDL-macos-universal.dmg', format: '.dmg' }] },
  linux: {
    name: 'Linux',
    hint: 'desktopApp.linuxHint',
    files: [
      { file: 'YTDL-linux-x86_64.AppImage', format: 'AppImage' },
      { file: 'YTDL-linux-amd64.deb', format: '.deb' },
      { file: 'YTDL-linux-x86_64.rpm', format: '.rpm' },
    ],
  },
}

function detectPhone(): Phone | null {
  const ua = navigator.userAgent
  if (/Android/i.test(ua)) return 'android'
  if (/iPhone|iPad|iPod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios'
  return null
}

/** The visitor's own system, so its build comes first and lit. Null on phones. */
function detectPlatform(): Platform | null {
  const ua = navigator.userAgent
  if (detectPhone()) return null
  if (/Windows/.test(ua)) return 'windows'
  if (/Macintosh|Mac OS X/.test(ua)) return 'macos'
  if (/Linux|X11|CrOS/.test(ua)) return 'linux'
  return null
}

export default function DesktopAppPage() {
  const t = useT()
  const mine = detectPlatform()
  const phone = detectPhone()
  const order: Platform[] = ['windows', 'macos', 'linux']
  if (mine) order.sort((a, b) => Number(b === mine) - Number(a === mine))

  return (
    <div className="max-w-2xl">
      <h1 className="page-title mb-3 text-3xl sm:text-4xl">{t('desktopApp.title')}</h1>
      <p className="mb-6 leading-relaxed text-ink-mid">{t('desktopApp.lead')}</p>

      {phone && <PhoneSections first={phone} />}
      {phone && <p className="mb-6 text-sm leading-relaxed text-ink-lo">{t('desktopApp.fromComputer')}</p>}

      {order.map((p) => {
        const build = BUILDS[p]
        return (
          <section key={p} className="settings-card" aria-labelledby={`desktop-${p}`}>
            <h2 id={`desktop-${p}`} className="settings-heading">{build.name}</h2>
            <div className="flex flex-wrap gap-2">
              {build.files.map(({ file, format }, i) => (
                <a
                  key={file}
                  href={`${RELEASES}/${file}`}
                  className={buttonClass(p === mine && i === 0 ? 'primary' : 'secondary', 'md', 'gap-2')}
                >
                  <Download className="size-4" aria-hidden />
                  {t('desktopApp.download', { format })}
                </a>
              ))}
            </div>
            <p className="mt-4 text-sm leading-relaxed text-ink-lo">{t(build.hint)}</p>
          </section>
        )
      })}

      {!phone && <PhoneSections first={null} />}
    </div>
  )
}

/** Why there's no file to offer: still asking, the server didn't answer, or
 *  nothing published yet. */
function NoFile({ q }: { q: { isPending: boolean; isError: boolean; refetch: () => unknown } }) {
  const t = useT()
  if (q.isError) return <LoadError onRetry={() => void q.refetch()} />
  return <p className="text-sm text-ink-lo">{t(q.isPending ? 'common.loading' : 'mobileApp.notYet')}</p>
}

/** Mobile releases aren't the repo's Latest (desktop's is), so their files
 *  come from the server's view of the releases instead of a fixed link. */
function PhoneSections({ first }: { first: Phone | null }) {
  const t = useT()
  const toast = useToast()
  const q = useQuery({ queryKey: ['app-releases'], queryFn: () => fetchReleases(true), staleTime: 5 * 60_000 })
  const apk = trustedFile(q.data?.mobile?.files['YTDL-android.apk'])
  const ipa = trustedFile(q.data?.mobile?.files['YTDL-ios.ipa'])
  const order: Phone[] = first === 'ios' ? ['ios', 'android'] : ['android', 'ios']

  const copySource = async () => {
    try {
      await navigator.clipboard.writeText(SIDESTORE_SOURCE)
      toast({ message: t('common.linkCopied'), variant: 'success' })
    } catch {
      toast({ message: t('common.error'), variant: 'err' })
    }
  }

  return order.map((p) => (
    <section key={p} className="settings-card" aria-labelledby={`phone-${p}`}>
      <h2 id={`phone-${p}`} className="settings-heading">{p === 'android' ? 'Android' : 'iPhone'}</h2>
      {p === 'android' ? (
        apk ? (
          <a href={apk.url} className={buttonClass(first === 'android' ? 'primary' : 'secondary', 'md', 'gap-2')}>
            <Download className="size-4" aria-hidden />
            {t('desktopApp.download', { format: 'APK' })}
          </a>
        ) : (
          <NoFile q={q} />
        )
      ) : ipa ? (
        <div className="flex flex-wrap gap-2">
          <a href={sideStoreAddSource()} className={buttonClass(first === 'ios' ? 'primary' : 'secondary', 'md', 'gap-2')}>
            <Smartphone className="size-4" aria-hidden />
            {t('mobileApp.addSource')}
          </a>
          <button type="button" onClick={() => void copySource()} className={buttonClass('secondary', 'md', 'gap-2')}>
            <Copy className="size-4" aria-hidden />
            {t('mobileApp.copySource')}
          </button>
        </div>
      ) : (
        <NoFile q={q} />
      )}
      <p className="mt-4 text-sm leading-relaxed text-ink-lo">{t(p === 'android' ? 'mobileApp.androidHint' : 'mobileApp.iosHint')}</p>
    </section>
  ))
}
