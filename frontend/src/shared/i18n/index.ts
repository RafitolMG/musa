import { useCallback, useSyncExternalStore } from 'react'
import { es } from './es'
import { percent } from '@/shared/lib/format'

export type Lang = 'es' | 'en'
export type LangPref = Lang | 'auto'
export type Plural = { one: string; other: string }
export type Msg = string | Plural
export type MsgKey = keyof typeof es
export type Dict = Record<MsgKey, Msg>
export type TParams = Record<string, string | number>
export type TFn = (key: MsgKey, params?: TParams) => string

const PREF_KEY = 'ytdl.lang'
// English is its own chunk: Spanish is the default, so most loads never need it.
const dicts: Partial<Record<Lang, Dict>> = { es }
const plurals = new Map<Lang, Intl.PluralRules>()

function detect(): Lang {
  const langs = typeof navigator === 'undefined' ? [] : navigator.languages ?? [navigator.language]
  for (const l of langs) {
    const base = l?.toLowerCase().slice(0, 2)
    if (base === 'es' || base === 'en') return base
  }
  return 'es'
}

function readPref(): LangPref {
  try {
    const v = localStorage.getItem(PREF_KEY)
    return v === 'es' || v === 'en' ? v : 'auto'
  } catch {
    return 'auto'
  }
}

let pref: LangPref = readPref()
let lang: Lang = pref === 'auto' ? detect() : pref
const listeners = new Set<() => void>()
if (typeof document !== 'undefined') document.documentElement.lang = lang

function loadLang(l: Lang): Promise<void> {
  if (dicts[l]) return Promise.resolve()
  return import('./en').then(
    (m) => {
      dicts.en = m.en
    },
    () => {
      /* chunk unavailable (offline, stale deploy): translate() falls back to Spanish */
    },
  )
}

/** Resolves once the starting language's strings are in, so the first paint
 *  is never in the wrong language. */
export const i18nReady = loadLang(lang)

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function getLang(): Lang {
  return lang
}

export function getLangPref(): LangPref {
  return pref
}

export function setLangPref(next: LangPref) {
  pref = next
  try {
    if (next === 'auto') localStorage.removeItem(PREF_KEY)
    else localStorage.setItem(PREF_KEY, next)
  } catch {
    /* private mode: the choice just doesn't persist */
  }
  // The choice shows at once; the language follows when its strings are in.
  listeners.forEach((l) => l())
  const target = next === 'auto' ? detect() : next
  void loadLang(target).then(() => {
    lang = target
    document.documentElement.lang = lang
    listeners.forEach((l) => l())
  })
}

export function translate(l: Lang, key: MsgKey, params?: TParams): string {
  const msg = dicts[l]?.[key] ?? es[key] ?? key
  let s: string
  if (typeof msg === 'string') {
    s = msg
  } else {
    let rules = plurals.get(l)
    if (!rules) plurals.set(l, (rules = new Intl.PluralRules(l)))
    s = rules.select(Number(params?.n ?? 0)) === 'one' ? msg.one : msg.other
  }
  return params ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in params ? String(params[k]) : m)) : s
}

/** For code outside React (toasts from hooks, document.title…). */
export const t: TFn = (key, params) => translate(lang, key, params)

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang, getLang)
}

export function useLangPref(): LangPref {
  return useSyncExternalStore(subscribe, getLangPref, getLangPref)
}

export function useT(): TFn {
  const l = useLang()
  return useCallback((key, params) => translate(l, key, params), [l])
}

/** Locale-aware number/date helpers bound to the UI language. */
export function fmtNumber(n: number): string {
  return new Intl.NumberFormat(lang === 'es' ? 'es-ES' : 'en-US').format(n)
}

/** "45 %" in Spanish, "45%" in English. */
export function fmtPercent(n: number): string {
  return percent(n, lang)
}

export function fmtRelative(iso: string): string {
  const then = Date.parse(iso.endsWith('Z') || iso.includes('+') ? iso : `${iso}Z`)
  if (!Number.isFinite(then)) return ''
  const diff = (then - Date.now()) / 1000
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' })
  const abs = Math.abs(diff)
  if (abs < 60) return rtf.format(Math.round(diff), 'second')
  if (abs < 3600) return rtf.format(Math.round(diff / 60), 'minute')
  if (abs < 86400) return rtf.format(Math.round(diff / 3600), 'hour')
  if (abs < 86400 * 30) return rtf.format(Math.round(diff / 86400), 'day')
  if (abs < 86400 * 365) return rtf.format(Math.round(diff / (86400 * 30)), 'month')
  return rtf.format(Math.round(diff / (86400 * 365)), 'year')
}
