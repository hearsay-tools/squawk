import { parsePluginInstallSource, type InstalledPlugin, type PluginSource } from '@open-mercato/cezar-api-client/contract/plugin-management'
import type { PluginMarketplaceEntry } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'

const npmKey = (name: string) => `npm:${name}`
/** GitHub ignores the case of a name. */
const githubKey = (fullName: string) => `github:${fullName.toLowerCase()}`

/** What a source text names, without its version or ref. */
function textKey(text: string): string | null {
  const source = parsePluginInstallSource(text)
  if (source === null) return null
  return source.kind === 'npm' ? npmKey(source.name) : githubKey(source.fullName)
}

function recordedKey(source: PluginSource | null): string | null {
  if (source?.kind === 'npm') return npmKey(source.packageName)
  return source?.kind === 'git' && source.url !== null ? textKey(source.url) : null
}

function installedWith(keys: readonly (string | null)[], plugins: readonly InstalledPlugin[]): InstalledPlugin | undefined {
  return plugins.find(plugin => {
    const key = recordedKey(plugin.source)
    return key !== null && keys.includes(key)
  })
}

/** The installed plugin that came from the npm package or the GitHub repository of `source`. */
export function installedFromSource(source: string, plugins: readonly InstalledPlugin[]): InstalledPlugin | undefined {
  return installedWith([textKey(source)], plugins)
}

export function installedFromEntry({ npm, github }: PluginMarketplaceEntry, plugins: readonly InstalledPlugin[]): InstalledPlugin | undefined {
  return installedWith([npm && npmKey(npm.name), github && githubKey(github.fullName)], plugins)
}

const withRef = (address: string, ref: string | null) => ref === null ? address : `${address}#${ref}`

/** Where a package came from, in words. A hosted cockpit gets no host path and no address of another git host. */
export function sourceText(source: PluginSource): string {
  switch (source.kind) {
    case 'npm': return `npm: ${source.spec}`
    case 'git':
      if (source.url === null) return 'a git address that this cockpit does not show'
      return `${source.url.startsWith('https://github.com/') ? 'GitHub' : 'git'}: ${withRef(source.url, source.ref)}`
    case 'folder': return source.path === undefined ? 'a folder on the host' : `the folder ${source.path}`
    case 'tarball': return source.path === undefined ? 'an archive on the host' : `the archive ${source.path}`
  }
}

/** `text` as one word for a POSIX shell. */
function shellWord(text: string): string {
  return /^[A-Za-z0-9@%_+=:,./~#-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`
}

/** The arguments that install a source which the cockpit refuses. The command line reads a leading `-` as an option. */
export function commandLineSource(text: string): string {
  return text.startsWith('-') ? '<source>' : shellWord(text)
}
