/**
 * HomeAuth's profile picture for accounts without a photo: a 5x5 grid,
 * mirrored left to right, drawn from the username. Same hash, same bits and
 * same colour pick as HomeAuth's Identicon.tsx, so the picture matches on both
 * sides; only the colours are this app's hot and cool.
 */
export type IdenticonPattern = { hot: boolean; cells: boolean[][] }

function hash(s: string): number {
  // djb2 with xor, as HomeAuth does it.
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0
  return h
}

export function identicon(seed: string): IdenticonPattern {
  const hot = hash(seed) % 2 === 0
  let b = hash(seed + ':bits')
  const cells = Array.from({ length: 5 }, () => Array<boolean>(5).fill(false))
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      const on = (b & 1) === 1
      cells[y][x] = on
      cells[y][4 - x] = on
      b = b >>> 1
    }
  }
  return { hot, cells }
}
