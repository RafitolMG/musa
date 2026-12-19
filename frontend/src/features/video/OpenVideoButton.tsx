import { useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { FolderOpen } from 'lucide-react'
import { useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { addPickedFile } from './localFiles'

/** "Open video": a file from this device, played in the same player. */
export function OpenVideoButton({ replace = false, variant = 'secondary' }: { replace?: boolean; variant?: 'secondary' | 'primary' }) {
  const t = useT()
  const navigate = useNavigate()
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button variant={variant} icon={<FolderOpen className="size-4" />} onClick={() => input.current?.click()}>
        {t('video.open')}
      </Button>
      <input
        ref={input}
        type="file"
        accept="video/*"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) navigate(`/video/local/${addPickedFile(file)}`, { replace })
        }}
      />
    </>
  )
}
