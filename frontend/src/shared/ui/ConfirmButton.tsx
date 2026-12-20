import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Trash2, X } from 'lucide-react'
import { useT } from '@/shared/i18n'
import { Button, IconButton } from './Button'

/** Two-step delete: the first tap arms it, the second fires. Disarms by itself
 *  so a stray armed button doesn't sit waiting for a mis-tap. */
export function ConfirmButton({
  onConfirm,
  disabled,
  label,
  confirmLabel,
  text = false,
  icon,
  busy,
}: {
  onConfirm: () => void
  disabled?: boolean
  label: string
  confirmLabel?: string
  /** The label itself as the first button, as a section's action. */
  text?: boolean
  /** A whole button with this icon and the label as the first step. */
  icon?: ReactNode
  busy?: boolean
}) {
  const t = useT()
  const [armed, setArmed] = useState(false)
  const trash = useRef<HTMLButtonElement>(null)
  const wrap = useRef<HTMLSpanElement>(null)
  // If the armed pair had the focus, it goes back to the trash button rather
  // than falling to the top of the page.
  const refocus = useRef(false)

  const disarm = () => {
    refocus.current = !!wrap.current?.contains(document.activeElement)
    setArmed(false)
  }

  useEffect(() => {
    if (!armed) return
    const id = setTimeout(disarm, 4000)
    return () => clearTimeout(id)
  }, [armed])

  useEffect(() => {
    if (armed || !refocus.current) return
    refocus.current = false
    trash.current?.focus()
  }, [armed])

  if (!armed && text) {
    return (
      <button
        ref={trash}
        type="button"
        onClick={() => setArmed(true)}
        disabled={disabled}
        className="focus-vis shrink-0 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-crit disabled:opacity-40"
      >
        {label}
      </button>
    )
  }
  if (!armed && icon) {
    return (
      <Button ref={trash} icon={icon} onClick={() => setArmed(true)} disabled={disabled} busy={busy}>
        {label}
      </Button>
    )
  }
  if (!armed) {
    return (
      <IconButton ref={trash} label={label} onClick={() => setArmed(true)} disabled={disabled} className="hover:!text-crit">
        <Trash2 className="size-[18px]" />
      </IconButton>
    )
  }
  return (
    <span ref={wrap} className="flex items-center gap-1 animate-[pop-in_.15s_ease-out]">
      <Button
        size={icon ? 'md' : 'sm'}
        variant="danger"
        disabled={disabled}
        autoFocus
        onClick={() => {
          disarm()
          onConfirm()
        }}
      >
        {confirmLabel ?? t('common.delete')}
      </Button>
      <IconButton label={t('common.cancel')} size={icon ? 'md' : 'sm'} onClick={disarm}>
        <X className="size-4" />
      </IconButton>
    </span>
  )
}
