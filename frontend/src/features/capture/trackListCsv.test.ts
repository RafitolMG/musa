import { test } from 'node:test'
import assert from 'node:assert/strict'
import { slimTrackListCsv } from './trackListCsv.ts'

test('an Exportify CSV keeps only the title, artist and duration', () => {
  const csv = [
    'Track URI,Track Name,Album Name,Artist Name(s),Release Date,Duration (ms),Genres',
    'spotify:track:1,Columbia,Columbia,Quevedo,2023-07-07,186000,"latin, reggaeton"',
    'spotify:track:2,"Say ""Hi"", now",Album,"Artist A, Artist B",2020,200500,',
    'spotify:track:3,"Two\nlines",X,Band,2001,1000,pop',
  ].join('\r\n')
  assert.equal(
    slimTrackListCsv(csv),
    [
      'Track Name,Artist Name(s),Duration (ms)',
      'Columbia,Quevedo,186000',
      '"Say ""Hi"", now","Artist A, Artist B",200500',
      '"Two\nlines",Band,1000',
    ].join('\n'),
  )
})

test('without a duration column only two are kept, and short rows go', () => {
  assert.equal(slimTrackListCsv('artist,title,year\nRosalía,Despechá,2022\nlonely'), 'title,artist\nDespechá,Rosalía')
})

test('anything that is not such a CSV is left as it was', () => {
  const lines = 'Quevedo - Columbia\nRosalía - Despechá'
  assert.equal(slimTrackListCsv(lines), lines)
  const other = 'a,b\n1,2'
  assert.equal(slimTrackListCsv(other), other)
})
