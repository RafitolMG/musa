import { Component, type ErrorInfo, type ReactNode } from 'react'
import { RotateCcw, TriangleAlert } from 'lucide-react'
import { getLang, translate, type MsgKey } from '@/shared/i18n'
import { buttonClass } from '@/shared/ui/Button'

type Props = { children: ReactNode }
type State = { error: Error | null }

/** Catches render-time crashes anywhere below it so one broken component shows
 * a recoverable message instead of unmounting the whole app to a blank page.
 * Class component because React only exposes error catching via the class API. */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Surface it for debugging; a real logger could ship this somewhere.
    console.error('Uncaught error in render tree:', error, info)
  }

  render() {
    if (!this.state.error) return this.props.children
    // Outside every provider (it wraps them), so no hooks: read the language directly.
    const tr = (k: MsgKey) => translate(getLang(), k)
    return (
      <div className="login-screen">
        <div className="login-form text-center">
          <TriangleAlert className="mx-auto mb-3 size-10 text-crit" />
          <h1 className="mb-2 text-2xl font-extrabold text-ink-hi">{tr('error.title')}</h1>
          <p className="mb-5 text-ink-mid">{tr('error.hint')}</p>
          <pre className="mb-6 whitespace-pre-wrap break-words rounded-md bg-page/60 p-3 text-left font-pixel text-base leading-snug text-ink-lo">
            {this.state.error.message || String(this.state.error)}
          </pre>
          <button type="button" onClick={() => window.location.reload()} className={buttonClass('primary', 'lg', 'w-full')}>
            <RotateCcw className="size-5" />
            {tr('error.reload')}
          </button>
        </div>
      </div>
    )
  }
}
