import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { PlaylistVisibility } from '@/shared/api/types'
import { useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { Sheet } from '@/shared/ui/Overlay'
import { useToast } from '@/shared/ui/ToastProvider'
import { playlistPath } from '@/features/tracks/links'
import { PLAYLIST_DESCRIPTION_MAX, PLAYLIST_NAME_MAX } from './limits'

export function CreatePlaylistSheet({ onClose }: { onClose: () => void }) {
  const t = useT()
  const qc = useQueryClient()
  const navigate = useNavigate()
  const toast = useToast()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [visibility, setVisibility] = useState<PlaylistVisibility>('private')

  const create = useMutation({
    mutationFn: () =>
      api.createPlaylist({ name: name.trim(), description: description.trim() || undefined, visibility }),
    onSuccess: ({ id }) => {
      void qc.invalidateQueries({ queryKey: ['playlists'] })
      toast({ message: t('playlist.created'), variant: 'success', durationMs: 1800 })
      onClose()
      navigate(playlistPath(id))
    },
    onError: (e) => toast({ message: errorText(e), variant: 'err' }),
  })

  return (
    <Sheet title={t('nav.newPlaylist')} onClose={onClose}>
      <form
        className="flex flex-col gap-4 p-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim() && !create.isPending) create.mutate()
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className="field-label">{t('playlist.name')}</span>
          <input data-autofocus className="input" value={name} maxLength={PLAYLIST_NAME_MAX} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="field-label">{t('playlist.description')}</span>
          <textarea className="input min-h-20 py-2" value={description} maxLength={PLAYLIST_DESCRIPTION_MAX} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <VisibilityPicker value={visibility} onChange={setVisibility} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" busy={create.isPending} disabled={!name.trim()}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Sheet>
  )
}

export function VisibilityPicker({
  value,
  onChange,
}: {
  value: PlaylistVisibility
  onChange: (v: PlaylistVisibility) => void
}) {
  const t = useT()
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="field-label mb-1.5">{t('playlist.visibility')}</legend>
      <div className="grid grid-cols-2 gap-2">
        {(['private', 'public'] as const).map((v) => (
          <label
            key={v}
            className={`cursor-pointer rounded-sm border p-3 transition ${
              value === v ? 'border-hot bg-hot/10 shadow-[var(--shadow-glow-hot)]' : 'border-border hover:border-cool/60'
            }`}
          >
            <input type="radio" name="visibility" className="sr-only" checked={value === v} onChange={() => onChange(v)} />
            <span className="block font-sans text-sm font-semibold text-ink-hi">
              {t(v === 'public' ? 'common.public' : 'common.private')}
            </span>
            <span className="block text-xs text-ink-lo">{t(v === 'public' ? 'playlist.publicHint' : 'playlist.privateHint')}</span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
