// @vitest-environment node

import { describe, expect, it } from 'vitest'

import { RUNNER_IDS, RUNNERS_RESPONSE, RUNNERS_WITH_UNFAMILIAR } from '@/test/runners.testkit'
import type { AgentConfigFile } from '@open-mercato/cezar-api-client'
import { agentDescriptors } from './agent-descriptors'

/** The panes driving Settings → Agent config (spec 2026-07-17-agent-config-by-agent), built from the
 *  runners list's `agentConfig` (hearsay-tools/squawk#3898). */

const AGENT_DESCRIPTORS = agentDescriptors(RUNNERS_RESPONSE)
function descriptorFor(id: string) {
  const found = AGENT_DESCRIPTORS.find((descriptor) => descriptor.id === id)
  if (!found) throw new Error(`no agent descriptor for ${id}`)
  return found
}

function fileOf(over: Partial<AgentConfigFile> & Pick<AgentConfigFile, 'id'>): AgentConfigFile {
  return {
    label: over.id,
    runners: ['claude'],
    kind: 'settings',
    scope: 'project',
    format: 'json',
    tracked: 'tracked',
    seeded: false,
    holdsMcp: false,
    precedence: 'p',
    docsUrl: 'https://example.com',
    path: `/repo/${over.id}`,
    exists: true,
    size: 1,
    version: 'v1',
    writable: true,
    ...over,
  }
}

describe('agentDescriptors', () => {
  it('is empty until the runners list answers', () => {
    expect(agentDescriptors(undefined)).toEqual([])
  })

  // The guard #322 asked for: a runner shipped without a Settings → Agent config pane fails here,
  // the way a runner without a catalog adapter fails #321's. `RUNNER_IDS` is the fixture of the
  // server's `GET /api/v1/runners` answer.
  it('labels each pane with the name its runner definition gives, for a runner the cockpit does not know too', () => {
    expect(agentDescriptors(RUNNERS_WITH_UNFAMILIAR).map((d) => [d.id, d.label])).toEqual([
      ['claude', 'Claude Code'], ['codex', 'Codex'], ['opencode', 'OpenCode'], ['pi', 'Pi'], ['omp', 'OMP'], ['zed-agent', 'Zed Agent'],
    ])
  })

  it('has exactly one entry per runner id, in runner order — a new runner must ship a pane', () => {
    expect(AGENT_DESCRIPTORS.map((d) => d.id)).toEqual(RUNNER_IDS)
  })

  it('gives every agent settings/mcp/memory groups in stable order, each MCP group saying where servers live', () => {
    for (const d of AGENT_DESCRIPTORS) {
      expect(d.groups.map((g) => g.id)).toEqual(['settings', 'mcp', 'memory'])
      expect(d.groups.find((g) => g.id === 'mcp')?.note).toBeTruthy()
    }
  })

  it('Pi’s MCP group explains its emptiness — no file exists to list, and the note says what to try', () => {
    const mcp = descriptorFor('pi').groups.find((g) => g.id === 'mcp')!
    expect(mcp.empty).toBeDefined()
    // the other groups have files to list, so they carry no empty-state copy
    expect(descriptorFor('pi').groups.find((g) => g.id === 'settings')!.empty).toBeUndefined()
  })

  it('OMP’s pane shows its YAML settings, both MCP files and the shared AGENTS.md', () => {
    const omp = descriptorFor('omp')
    const group = (id: 'settings' | 'mcp' | 'memory') => omp.groups.find((g) => g.id === id)!
    const settings = fileOf({ id: 'omp.project.settings', runners: ['omp'], kind: 'settings', format: 'yaml' })
    const userMcp = fileOf({ id: 'omp.user.mcp', runners: ['omp'], kind: 'mcp', holdsMcp: true, scope: 'user' })
    const memory = fileOf({ id: 'omp.user.memory', runners: ['omp'], kind: 'memory', format: 'markdown' })
    const shared = fileOf({ id: 'project.agents', runners: ['codex', 'omp'], kind: 'memory', format: 'markdown' })
    expect(group('settings').files(settings)).toBe(true)
    expect(group('mcp').files(userMcp)).toBe(true)
    expect(group('settings').files(userMcp)).toBe(false)
    expect(group('memory').files(memory)).toBe(true)
    expect(group('memory').files(shared)).toBe(true)
    expect(group('mcp').files(settings)).toBe(false)
    // OMP has real MCP files, so no empty-state copy (unlike Pi)
    expect(group('mcp').empty).toBeUndefined()
    expect(group('mcp').note).toMatch(/mcp\.json/)
    expect(descriptorFor('claude').groups.find((g) => g.id === 'settings')!.files(settings)).toBe(false)
  })

  it('a Pi-owned file lands in Pi’s pane and nowhere else', () => {
    const piSettings = fileOf({ id: 'pi.project.settings', runners: ['pi'], kind: 'settings' })
    expect(descriptorFor('pi').groups.find((g) => g.id === 'settings')!.files(piSettings)).toBe(true)
    expect(descriptorFor('pi').groups.find((g) => g.id === 'mcp')!.files(piSettings)).toBe(false)
    expect(descriptorFor('claude').groups.find((g) => g.id === 'settings')!.files(piSettings)).toBe(false)
  })

  it('membership uses runners[] inclusion — shared files belong to every reader', () => {
    const shared = fileOf({ id: 'project.agents', runners: ['codex', 'opencode', 'pi'], kind: 'memory', format: 'markdown' })
    expect(descriptorFor('codex').groups.find((g) => g.id === 'memory')!.files(shared)).toBe(true)
    expect(descriptorFor('opencode').groups.find((g) => g.id === 'memory')!.files(shared)).toBe(true)
    expect(descriptorFor('pi').groups.find((g) => g.id === 'memory')!.files(shared)).toBe(true)
    expect(descriptorFor('claude').groups.find((g) => g.id === 'memory')!.files(shared)).toBe(false)
  })

  it('lists settings files that also hold MCP servers once under Settings with a settings+MCP note', () => {
    const codexUser = fileOf({ id: 'codex.user.config', runners: ['codex'], kind: 'settings', scope: 'user', holdsMcp: true })
    const codexProject = fileOf({ id: 'codex.project.config', runners: ['codex'], kind: 'settings', holdsMcp: true })
    const codex = descriptorFor('codex')
    for (const file of [codexUser, codexProject]) {
      expect(codex.groups.find((g) => g.id === 'settings')!.files(file)).toBe(true)
      expect(codex.groups.find((g) => g.id === 'mcp')!.files(file)).toBe(false)
      expect(codex.groups.find((g) => g.id === 'memory')!.files(file)).toBe(false)
    }
    expect(codex.groups.find((g) => g.id === 'settings')!.note).toMatch(/MCP/i)

    const opencodeProject = fileOf({ id: 'opencode.project.config', runners: ['opencode'], kind: 'settings', holdsMcp: true })
    const opencode = descriptorFor('opencode')
    expect(opencode.groups.find((g) => g.id === 'settings')!.files(opencodeProject)).toBe(true)
    expect(opencode.groups.find((g) => g.id === 'mcp')!.files(opencodeProject)).toBe(false)
    expect(opencode.groups.find((g) => g.id === 'settings')!.note).toMatch(/MCP/i)
  })

  it('a dedicated mcp-kind file lands in the MCP group only', () => {
    const mcpJson = fileOf({ id: 'claude.project.mcp', kind: 'mcp', holdsMcp: true })
    const claude = descriptorFor('claude')
    expect(claude.groups.find((g) => g.id === 'mcp')!.files(mcpJson)).toBe(true)
    expect(claude.groups.find((g) => g.id === 'settings')!.files(mcpJson)).toBe(false)
  })

  it('descriptorFor throws on an unknown agent id', () => {
    expect(() => descriptorFor('nope' as never)).toThrow(/no agent descriptor/)
  })
})
