/**
 * Length and position to report for the current track; 0 = length not known
 * yet. Until the <audio> holds the track (its load can wait for the media
 * token), the element's numbers are still the previous track's.
 */
export function sessionPosition(
  holdsTrack: boolean,
  el: { duration: number; currentTime: number },
  knownDuration: number | null,
): { duration: number; position: number } {
  const fallback = knownDuration != null && knownDuration > 0 ? knownDuration : 0
  if (!holdsTrack) return { duration: fallback, position: 0 }
  const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : fallback
  return { duration, position: el.currentTime || 0 }
}
