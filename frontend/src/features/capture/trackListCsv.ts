/** An Exportify CSV carries a score of columns (URIs, genres, audio features)
 *  and the server caps the pasted text, so a few hundred songs went over. Keep
 *  the three it reads; anything that isn't such a CSV is left alone. The
 *  column names are the server's (spotify._csv_columns). */
export function slimTrackListCsv(text: string): string {
  const rows = parseCsv(text.trim())
  const header = rows[0]
  if (!header || header.length < 2) return text
  const low = header.map((h) => h.trim().toLowerCase())
  const find = (...names: string[]) => {
    for (const n of names) {
      const i = low.indexOf(n)
      if (i >= 0) return i
    }
    return -1
  }
  const ti = find('track name', 'title', 'name', 'track')
  const ai = find('artist name(s)', 'artist name', 'artist', 'artists')
  const di = find('duration (ms)', 'duration ms', 'duration_ms')
  if (ti < 0 || ai < 0) return text
  const cols = di >= 0 ? [ti, ai, di] : [ti, ai]
  const out = [cols.map((c) => header[c])]
  for (const row of rows.slice(1)) {
    // Too short to hold both: the server skips it too.
    if (row.length <= Math.max(ti, ai)) continue
    out.push(cols.map((c) => row[c] ?? ''))
  }
  return out.map((r) => r.map(quote).join(',')).join('\n')
}

const quote = (f: string) => (/[",\r\n]/.test(f) ? `"${f.replace(/"/g, '""')}"` : f)

/** RFC 4180, read the way Python's csv module reads it. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') {
        field += '"'
        i++
      } else quoted = false
    } else if (c === '"' && field === '') quoted = true
    else if (c === ',') {
      row.push(field)
      field = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else field += c
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}
