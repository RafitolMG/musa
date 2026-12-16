import { Component, type ErrorInfo, type ReactNode } from 'react'
import { RotateCcw, TriangleAlert } from 'lucide-react'
import { getLang, translate, type MsgKey } from '@/shared/i18n'
import { buttonClass } from '@/shared/ui/Button'

type Props = {
  children: ReactNode
  /** Inside the shell: a crash replaces the page only, and a new value (the
   *  path) starts over, so moving to another page leaves the error behind. */
  resetKey?: unknown
}
type State = { error: Error | null; key: unknown }

const CHUNK_RELOAD_KEY = 'ytdl.chunkReload'

/** A lazy page whose file a deploy has replaced can't load until the app does. */
function isChunkError(e: Error): boolean {
  return /dynamically imported module|importing a module script failed|ChunkLoadError/i.test(`${e.name} ${e.message}`)
}

/** At most one automatic reload every half minute, so a chunk that is really
 *  missing shows the error instead of reloading forever. */
function claimReload(): boolean {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? 0)
    if (Date.now() - last < 30_000) return false
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()))
    return true
  } catch {
    return false
  }
}

/** Catches render-time crashes anywhere below it so one broken component shows
 * a recoverable message instead of unmounting the whole app to a blank page.
 * Class component because React only exposes error catching via the class API. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, key: this.props.resetKey }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.key ? null : { error: null, key: props.resetKey }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Surface it for debugging; a real logger could ship this somewhere.
    console.error('Uncaught error in render tree:', error, info)
    if (isChunkError(error) && claimReload()) window.location.reload()
  }

  render() {
    if (!this.state.error) return this.props.children
    // A class component, so no hooks: read the language directly.
    const tr = (k: MsgKey) => translate(getLang(), k)
    const inPage = 'resetKey' in this.props
    const body = (
      <>
        <TriangleAlert className="mx-auto mb-3 size-10 text-crit" aria-hidden />
        <h1 className="mb-2 text-2xl font-extrabold text-ink-hi">{tr('error.title')}</h1>
        <p className="mb-5 text-ink-mid">{tr(inPage ? 'error.pageHint' : 'error.hint')}</p>
        <pre className="mb-6 whitespace-pre-wrap break-words rounded-md bg-page/60 p-3 text-left font-pixel text-base leading-snug text-ink-lo">
          {this.state.error.message || String(this.state.error)}
        </pre>
        <button type="button" onClick={() => window.location.reload()} className={buttonClass('primary', 'lg', 'w-full')}>
          <RotateCcw className="size-5" aria-hidden />
          {tr('error.reload')}
        </button>
      </>
    )
    if (inPage)
      return (
        <div role="alert" className="mx-auto mt-10 max-w-lg text-center">
          {body}
        </div>
      )
    return (
      <div className="login-screen">
        <div className="login-form text-center">{body}</div>
      </div>
    )
  }
}
