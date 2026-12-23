// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { listPath } from './use-path-bases'

// hearsay-tools/squawk#5124: the Agent config header wrote `./.claude/settings.json` beside a list
// that wrote `.claude/settings.json`.
describe('listPath', () => {
  const bases = { home: '/home/al', root: '/home/al/acme-api' }

  it('writes a project file repo-relative, without the ./ prefix', () => {
    expect(listPath('/home/al/acme-api/.claude/settings.json', bases)).toBe('.claude/settings.json')
  })

  it('drops the .\\ prefix of a Windows project file too', () => {
    expect(listPath('C:\\repo\\.mcp.json', { home: null, root: 'C:\\repo' })).toBe('.mcp.json')
  })

  it('keeps ~/ for a file under home and the full path elsewhere', () => {
    expect(listPath('/home/al/.claude/settings.json', bases)).toBe('~/.claude/settings.json')
    expect(listPath('/etc/codex/config.toml', bases)).toBe('/etc/codex/config.toml')
  })

  it('keeps a dotted file name that only starts with a dot', () => {
    expect(listPath('/elsewhere/.mcp.json', { home: null, root: null })).toBe('/elsewhere/.mcp.json')
  })
})
