/** Files picked with "Open video" in a browser, for this page load. The
 *  route only carries a key: a reload has to pick the file again. */
const files = new Map<string, File>()

export function addPickedFile(file: File): string {
  const key = `pick-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  files.set(key, file)
  return key
}

export function pickedFile(key: string): File | undefined {
  return files.get(key)
}

export const isPickedKey = (key: string) => key.startsWith('pick-')
