import { lazy, useState, type ComponentType } from 'react'

/** React.lazy for what opens with a tap. A lazy component suspends the first
 *  time even with its code already in, and React holds what comes after a
 *  fallback for 300 ms, so the first tap seemed to do nothing. With `preload`
 *  done, this one draws at once; without it, it needs a Suspense above. */
export function lazyView<P extends object>(load: () => Promise<ComponentType<P>>) {
  let ready: ComponentType<P> | null = null
  const fetch = () =>
    load().then((c) => {
      ready = c
      return { default: c }
    })
  const Lazy: ComponentType<P> = lazy(fetch) as unknown as ComponentType<P>
  function View(props: P) {
    // The same one for as long as it's up: changing it would mount it again.
    const [Body] = useState(() => ready ?? Lazy)
    return <Body {...props} />
  }
  return { View, preload: () => void fetch().catch(() => {}) }
}
