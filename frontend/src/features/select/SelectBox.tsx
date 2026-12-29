import { Check, Minus } from 'lucide-react'

/** The look of a checkbox, for a button that is one. */
export function SelectBox({ state }: { state: 'all' | 'some' | 'none' }) {
  return (
    <span className={`select-box ${state === 'none' ? '' : 'is-on'}`} aria-hidden>
      {state === 'some' ? <Minus strokeWidth={3} /> : state === 'all' ? <Check strokeWidth={3} /> : null}
    </span>
  )
}
