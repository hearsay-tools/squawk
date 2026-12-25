// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

import knownGaps from './removed-shell-parts.baseline.json' with { type: 'json' }

/**
 * Slice 1 of the four stations shell removes the project rail, the desktop sidebar, the breadcrumb
 * header and the mobile drawer (`.ai/specs/2026-12-18-four-stations-shell.md` §8). No source module
 * and no E2E file may name one of them. The files that still do are in
 * `removed-shell-parts.baseline.json`: take a file off the list in the change that removes its
 * last name. CI refuses a new entry, as for every `*.baseline.json` (`.github/scripts/baseline-growth.cjs`).
 */
const repoRoot = resolve(import.meta.dirname, '../../../..')
const ROOTS = ['packages/web/src', 'packages/web/e2e', 'packages/cezar/src/features']

/** Names only the removed parts have. The word "sidebar" alone is no such name: the thread's task
 *  list keeps the sidebar's rows. */
const REMOVED = new RegExp([
  /\/(?:project-rail(?:-sortable|-expanded|-ready)?|sidebar-width|sidebar-collapse|use-sidebar-sections)(?=(?:\.tsx?)?['"])/,
  /\b(?:ProjectRail\w*|DesktopSidebar|DesktopBreadcrumb|MobileNavDrawer|SidebarResize\w*|ShellSidebarWidth\w*|Drawer(?:Global|Identity|Projects)\w*)\b/,
  /data-slot[*^$]?=\\?["'](?:project-rail[\w-]*|rail-(?!host)[\w-]*|drawer-(?!host)[\w-]*|desktop-breadcrumb|mobile-nav-drawer|sidebar(?:-(?:content|resize-handle|header|footer|footer-controls|actions))?)\\?["']/,
  /\bcez-(?:sidebar-width|project-rail-expanded|sidebar-collapsed|sidebar-sections-collapsed)\b/,
].map(({ source }) => source).join('|'))

const removedName = (source: string) => REMOVED.exec(source)?.[0] ?? null

/** Unit tests go with the module they test. This check is itself one. */
const isScanned = (file: string) => /\.(?:tsx?|css)$/.test(file) && (file.endsWith('.e2e.ts') || !/\.test\.tsx?$/.test(file))

function filesNaming(): string[] {
  return ROOTS.flatMap((root) => readdirSync(join(repoRoot, root), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && isScanned(entry.name))
    .map((entry) => join(entry.parentPath, entry.name)))
    .filter((file) => removedName(readFileSync(file, 'utf8')) !== null)
    .map((file) => relative(repoRoot, file).replaceAll('\\', '/'))
    .sort()
}

/** `added` names a removed part outside the list. `stale` is on the list and names none. */
const compare = (naming: readonly string[], listed: readonly string[]) => ({
  added: naming.filter((file) => !listed.includes(file)),
  stale: listed.filter((file) => !naming.includes(file)),
})

describe('the removed parts of the shell', () => {
  it('are named by no file outside the known gaps, and by every file on that list', () => {
    expect(compare(filesNaming(), knownGaps.files)).toEqual({ added: [], stale: [] })
  })

  it('fail the check for a new file and for a listed file that is clean', () => {
    expect(compare(['new.ts', 'old.ts'], ['clean.ts', 'old.ts'])).toEqual({ added: ['new.ts'], stale: ['clean.ts'] })
  })

  it.each([
    `import { ProjectRail } from '@/components/project-rail'`, `import { readSidebarWidth } from '@/lib/sidebar-width'`,
    `<MobileNavDrawer open />`, `browser.click('[data-slot="rail-expand-toggle"]')`, `<aside data-slot="sidebar">`,
    `localStorage.getItem('cez-sidebar-sections-collapsed')`,
  ])('are found in %s', (source) => {
    expect(removedName(source)).not.toBeNull()
  })

  it.each([
    `import { TaskQuickList } from '@/components/task-quick-list'`, `<div data-slot="sidebar-origin-filter">`, `<div data-slot="rail-host-group">`,
    `// The sidebar's rows, reused by the thread's task list.`, `className="bg-sidebar"`, `<Drawer open />`,
  ])('are not found in %s', (source) => {
    expect(removedName(source)).toBeNull()
  })
})
