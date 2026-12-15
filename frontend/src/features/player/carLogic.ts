/**
 * The parts of Android Auto's side (AndroidAuto.tsx) that don't touch React,
 * the query cache or the plugin, so they can be tested on their own.
 */

export class TimeoutError extends Error {
  constructor() {
    super('timeout')
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError()), Math.max(0, ms))
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}
