/** A filesystem-safe segment: vitest test names carry spaces, quotes and slashes. */
export function bundleSegment(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return (!safe || safe === '.' || safe === '..' ? 'unnamed' : safe).slice(0, 80)
}
