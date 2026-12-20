/** An on/off switch with its label, the whole of it pressable. `name`, when
 *  the label shown is a short form of it. */
export function Switch({
  checked,
  onChange,
  label,
  name,
  className = '',
}: {
  checked: boolean
  onChange: (v: boolean) => void
  label: string
  name?: string
  className?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={name}
      onClick={() => onChange(!checked)}
      className={`focus-vis switch inline-flex shrink-0 items-center gap-2 rounded-sm px-1 py-1 text-[13px] text-ink-lo transition hover:text-ink-hi ${checked ? 'is-on' : ''} ${className}`}
    >
      <span>{label}</span>
      <span className="switch-track" aria-hidden>
        <span className="switch-knob" />
      </span>
    </button>
  )
}
