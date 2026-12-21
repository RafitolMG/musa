import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { useT } from '@/shared/i18n'
import { useToast } from '@/shared/ui/ToastProvider'
import { readReturn } from './logic'
import { YT_LINK_KEY } from './useYoutube'

/** Back on the web from HomeAuth (`?google=connected`, `=denied` or
 *  `=error`): says how it went and takes the mark off the address, so a
 *  reload or a shared link doesn't say it again. Mounted once by the shell. */
export function YoutubeReturn() {
  const t = useT()
  const toast = useToast()
  const qc = useQueryClient()
  const location = useLocation()
  const navigate = useNavigate()
  const seen = useRef<string | null>(null)

  useEffect(() => {
    const back = readReturn(location.search)
    if (!back || seen.current === location.key) return
    seen.current = location.key
    navigate({ pathname: location.pathname, search: back.rest, hash: location.hash }, { replace: true, state: location.state })
    void qc.invalidateQueries({ queryKey: YT_LINK_KEY })
    toast(
      back.result === 'linked'
        ? { message: t('youtube.linked'), variant: 'success' }
        : { message: t('youtube.notLinked'), variant: 'err' },
    )
  }, [location, navigate, qc, t, toast])

  return null
}
