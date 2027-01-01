// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { joinTaskProjects } from './new-task-projects'
import { makeHostProjectsEntry, makeProject } from '@/test/multi-host.testkit'

const repoIdentity = 'example.com/team/shared'
const app = makeProject('app', 'App', { repoIdentity })
const copy = makeProject('clone', 'Clone', { repoIdentity })
const missing = makeProject('gone', 'Gone', { repoIdentity, status: 'missing' })
const build = makeHostProjectsEntry('build', 'connected', [copy], 'Build')
const test = makeHostProjectsEntry('test', 'connected', [app], 'Test')

describe('projects in New task', () => {
  it('keeps the local row and order for a repository also on other hosts', () => {
    const other = makeProject('other', 'Other', { repoIdentity: 'example.com/team/other' })
    const rows = joinTaskProjects([other, app], [test, build])
    expect(rows.map(row => row.project)).toEqual([other, app])
    expect(rows[1]).toMatchObject({ local: true, copies: [{ hostLabel: 'Build' }, { hostLabel: 'Test' }] })
  })

  it('lists remote repositories by Run on order and joins copies even with different project ids', () => {
    const other = makeProject('other', 'Other', { repoIdentity: 'example.com/team/other' })
    const rows = joinTaskProjects([], [{ ...test, projects: [other, app] }, build])
    expect(rows.map(row => row.project)).toEqual([copy, other])
    expect(rows[0]).toMatchObject({ local: false, copies: [{ hostId: 'build', project: copy }, { hostId: 'test', project: app }] })
  })

  it('never joins by name or id, even when neither project has a remote', () => {
    const unknown = { ...app, repoIdentity: undefined }
    const different = { ...app, repoIdentity: 'example.com/team/app' }
    const rows = joinTaskProjects([unknown], [{ ...build, projects: [unknown] }, test, makeHostProjectsEntry('x', 'connected', [different])])
    expect(rows.map(row => row.project)).toEqual([unknown, unknown, app, different])
  })

  it('keeps every checkout separate if one host has two, including this server', () => {
    const localTwice = joinTaskProjects([copy, app], [test, build])
    expect(localTwice.map(row => row.project)).toEqual([copy, app, copy, app])
    const remoteTwice = joinTaskProjects([app], [build, { ...test, projects: [app, copy] }])
    expect(remoteTwice.map(row => row.copies.map(c => c.hostId))).toEqual([[], ['build'], ['test'], ['test']])
  })

  it('keeps missing local folders disabled, skips missing remote folders and counts neither', () => {
    const host = { ...build, projects: [missing, copy] }
    expect(joinTaskProjects([missing, app], [host])).toMatchObject([
      { project: missing, disabled: true, copies: [] }, { project: app, disabled: false, copies: [{ project: copy }] },
    ])
    expect(joinTaskProjects([missing], [host]).map(row => row.project)).toEqual([missing, copy])
  })

  it('uses the saved list on a failed read, or no projects without one', () => {
    expect(joinTaskProjects([], [{ ...build, projectsSaved: true }, { ...test, projects: null }])).toMatchObject([
      { disabled: false, copies: [{ hostId: 'build' }] },
    ])
  })

  it('disables an offline-only project but not a connected copy', () => {
    const offline = makeHostProjectsEntry('build', 'unreachable', [copy], 'Build')
    expect(joinTaskProjects([], [offline])).toMatchObject([
      { disabled: true, copies: [{ hostLabel: 'Build', state: 'unreachable' }] },
    ])
    expect(joinTaskProjects([], [offline, test])).toMatchObject([{ disabled: false }])
  })
})
