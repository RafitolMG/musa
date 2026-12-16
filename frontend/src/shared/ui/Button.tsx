import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { Link, type LinkProps } from 'react-router-dom'
import { LoaderCircle, Pause, Play } from 'lucide-react'
import { useT } from '@/shared/i18n'

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'cool'
type Size = 'sm' | 'md' | 'lg'

const VARIANT: Record<Variant, string> = {
  primary:
    'border-transparent bg-gradient-to-br from-hot-light via-hot to-hot-deep text-page shadow-[0_6px_18px_--alpha(var(--color-hot)/35%)] hover:brightness-110 active:brightness-95',
  secondary: 'border-border text-ink-mid hover:text-ink-hi hover:border-cool/70 hover:bg-cool/5',
  ghost: 'border-transparent text-ink-mid hover:text-ink-hi hover:bg-violet/10',
  danger: 'border-crit/50 text-crit hover:bg-crit/10 hover:border-crit',
  cool: 'border-cool/70 text-cool hover:bg-cool/10 hover:shadow-[var(--shadow-glow-cool)]',
}

const SIZE: Record<Size, string> = {
  sm: 'h-8 px-2.5 text-sm gap-1.5',
  md: 'h-10 px-3.5 text-base gap-2',
  lg: 'h-12 px-5 text-lg gap-2',
}

const base =
  'focus-vis inline-flex items-center justify-center whitespace-nowrap font-pixel uppercase tracking-widest border rounded-sm transition disabled:cursor-not-allowed select-none'

export function buttonClass(variant: Variant = 'secondary', size: Size = 'md', extra = '', dim = 'disabled:opacity-40') {
  return `${base} ${VARIANT[variant]} ${SIZE[size]} ${dim} ${extra}`
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant
  size?: Size
  icon?: ReactNode
  busy?: boolean
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon, busy, className = '', children, disabled, ...rest },
  ref,
) {
  // A primary key that can't be pressed yet is unlit, not a faded pink block.
  const unlit = variant === 'primary' && disabled && !busy
  return (
    <button
      ref={ref}
      type="button"
      className={unlit ? buttonClass('secondary', size, className, 'disabled:opacity-80') : buttonClass(variant, size, className, busy ? 'disabled:opacity-80' : undefined)}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {busy ? <LoaderCircle className="size-4 animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  )
})

export function ButtonLink({
  variant = 'secondary',
  size = 'md',
  icon,
  className = '',
  children,
  ...rest
}: LinkProps & { variant?: Variant; size?: Size; icon?: ReactNode }) {
  return (
    <Link className={buttonClass(variant, size, className)} {...rest}>
      {icon}
      {children}
    </Link>
  )
}

type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string
  size?: 'sm' | 'md' | 'lg'
  variant?: 'ghost' | 'outline' | 'active'
}

const ICON_SIZE = { sm: 'size-8', md: 'size-10', lg: 'size-12' }
const ICON_VARIANT = {
  ghost: 'border-transparent text-ink-mid hover:text-ink-hi hover:bg-violet/10',
  outline: 'border-border text-ink-mid hover:text-cool hover:border-cool/70',
  active: 'border-cool/70 text-cool bg-cool/10 shadow-[var(--shadow-glow-cool)]',
}

/** Icon-only button: the label doubles as tooltip and accessible name. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, size = 'md', variant = 'ghost', className = '', children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      className={`focus-vis inline-flex shrink-0 items-center justify-center rounded-sm border transition disabled:opacity-30 disabled:cursor-not-allowed ${ICON_SIZE[size]} ${ICON_VARIANT[variant]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  )
})

/** The round play button, in the user's voice, that leads every entity
 *  header and card. */
export function PlayFab({
  playing = false,
  onClick,
  label,
  size = 'lg',
  className = '',
  busy = false,
}: {
  playing?: boolean
  onClick: (e: React.MouseEvent) => void
  /** What it does when nothing of its own plays; while it plays, it pauses. */
  label: string
  size?: 'md' | 'lg' | 'xl'
  className?: string
  busy?: boolean
}) {
  const t = useT()
  const name = playing && !busy ? t('common.pause') : label
  const dims = size === 'xl' ? 'size-16' : size === 'lg' ? 'size-14' : 'size-11'
  const icon = size === 'md' ? 'size-5' : 'size-6'
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={name}
      title={name}
      className={`focus-vis play-fab ${dims} shrink-0 rounded-full inline-flex items-center justify-center text-page transition active:scale-95 ${className}`}
    >
      {busy ? (
        <LoaderCircle className={`${icon} animate-spin`} aria-hidden />
      ) : playing ? (
        <Pause className={`${icon} fill-current`} aria-hidden />
      ) : (
        <Play className={`${icon} fill-current translate-x-[1px]`} aria-hidden />
      )}
    </button>
  )
}
