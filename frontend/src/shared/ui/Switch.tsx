/** An on/off switch with its label, the whole of it pressable. */
export function Switch({ checked, onChange, label, className = '' }: { checked: boolean; onChange: (v: boolean) => void; label: string; className?: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className={`focus-vis switch inline-flex min-w-0 items-center gap-2 rounded-sm px-1 py-1 text-[13px] leading-tight text-ink-lo transition hover:text-ink-hi ${checked ? 'is-on' : ''} ${className}`}
    >
      {/* On a narrow phone it wraps instead of squeezing what's beside it. */}
      <span className="min-w-0 text-right">{label}</span>
      <span className="switch-track" aria-hidden>
        <span className="switch-knob" />
      </span>
    </button>
  )
}
