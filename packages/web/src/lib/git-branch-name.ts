/**
 * The first reason `git check-ref-format --branch` would refuse a branch name, in the words the
 * Create branch form shows, or `null` when the name is acceptable. A live hint only: the server
 * stays the authority and still answers any refusal this misses (a name git already holds).
 * Pass the trimmed name; an empty one has nothing to explain.
 */
export function branchNameProblem(name: string): string | null {
  if (name === '') return null
  if (name === '@') return 'A branch cannot be named “@”.'
  if (name.startsWith('-')) return 'A branch name cannot start with “-”.'
  if (/\s/.test(name)) return 'A branch name cannot contain spaces.'
  // eslint-disable-next-line no-control-regex -- git refuses control characters and DEL
  if (/[\u0000-\u001f\u007f]/.test(name)) return 'A branch name cannot contain control characters.'
  const forbidden = /[~^:?*[\\]/.exec(name)
  if (forbidden) return `A branch name cannot contain “${forbidden[0]}”.`
  if (name.includes('..')) return 'A branch name cannot contain “..”.'
  if (name.includes('@{')) return 'A branch name cannot contain “@{”.'
  if (name.startsWith('/') || name.endsWith('/')) return 'A branch name cannot start or end with “/”.'
  if (name.includes('//')) return 'A branch name cannot contain “//”.'
  if (name.endsWith('.')) return 'A branch name cannot end with “.”.'
  for (const part of name.split('/')) {
    if (part.startsWith('.')) return 'A part of a branch name cannot start with “.”.'
    if (part.endsWith('.lock')) return 'A part of a branch name cannot end with “.lock”.'
  }
  return null
}
