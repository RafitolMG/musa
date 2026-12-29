import type { ReactNode } from 'react'
import { SelectContext, useSelectable, type SelectScope } from './selection'

/** Songs that can be selected together: the rows inside, over the list they
 *  come from. See useSelectable. */
export function Selectable({ children, ...list }: Parameters<typeof useSelectable>[0] & { children: ReactNode }) {
  return <SelectList scope={useSelectable(list)}>{children}</SelectList>
}

/** The same, with the scope the page made itself. */
export function SelectList({ scope, children }: { scope: SelectScope; children: ReactNode }) {
  return <SelectContext value={scope}>{children}</SelectContext>
}
