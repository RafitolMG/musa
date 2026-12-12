import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react'
import { useT } from '@/shared/i18n'

type ToastVariant = 'info' | 'success' | 'err'
type ToastAction = { label: string; onClick: () => void }
type Toast = {
  id: number
  message: string
  variant: ToastVariant
  action?: ToastAction
  durationMs: number
}

type ShowToast = (t: { message: string; variant?: ToastVariant; action?: ToastAction; durationMs?: number }) => void

const Ctx = createContext<ShowToast | null>(null)

const ICON = {
  info: <Info className="size-5 text-cool" />,
  success: <CircleCheck className="size-5 text-cool" />,
  err: <CircleAlert className="size-5 text-crit" />,
}

/** Imperative toasts stacked above the player. The optional action (undo,
 *  open…) turns a destructive op into a recoverable one. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const idRef = useRef(0)

  const dismiss = useCallback((id: number) => setToasts((ts) => ts.filter((t) => t.id !== id)), [])

  const showToast = useCallback<ShowToast>(({ message, variant = 'info', action, durationMs = 6000 }) => {
    const id = (idRef.current += 1)
    // Keep at most three on screen; the oldest goes first.
    setToasts((ts) => [...ts.slice(-2), { id, message, variant, action, durationMs }])
  }, [])

  return (
    <Ctx.Provider value={showToast}>
      {children}
      <div className="toast-stack">
        {toasts.map((t) => (
          <ToastItem key={t.id} toast={t} onDismiss={() => dismiss(t.id)} />
        ))}
      </div>
    </Ctx.Provider>
  )
}

function ToastItem({ toast, onDismiss }: { toast: Toast; onDismiss: () => void }) {
  const t = useT()
  const [paused, setPaused] = useState(false)

  // Each toast owns its timer, and hovering or focusing it pauses the clock so
  // an undo can't vanish under the pointer.
  useEffect(() => {
    if (paused) return
    const id = setTimeout(onDismiss, toast.durationMs)
    return () => clearTimeout(id)
  }, [paused, toast.durationMs, onDismiss])

  return (
    <div
      role={toast.variant === 'err' ? 'alert' : 'status'}
      className={`toast ${toast.variant === 'err' ? 'is-error' : ''}`}
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      <span className="shrink-0">{ICON[toast.variant]}</span>
      <span className="min-w-0 flex-1 break-words text-sm text-ink-hi">{toast.message}</span>
      {toast.action && (
        <button
          type="button"
          onClick={() => {
            toast.action!.onClick()
            onDismiss()
          }}
          className="focus-vis shrink-0 rounded-sm px-2 py-1 font-pixel text-lg uppercase leading-none tracking-widest text-cool hover:bg-cool/10"
        >
          {toast.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('common.dismiss')}
        title={t('common.dismiss')}
        className="focus-vis -mr-1 shrink-0 rounded-sm p-1 text-ink-lo hover:text-ink-hi"
      >
        <X className="size-4" />
      </button>
    </div>
  )
}

export function useToast(): ShowToast {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useToast must be used inside a ToastProvider')
  return ctx
}
