// @vitest-environment jsdom -- uses document, window
import { describe, expect, it } from 'vitest'

import {
  formatGitHubNavFailure,
  githubSurfaceReadyJs,
} from '../../e2e/github-nav-contract'

const ISSUES = '/p/cezar/github'
const PRS = '/p/cezar/github/prs'

const controls = '<div data-slot="gh-filter-toolbar"></div><nav data-slot="gh-filter-pills"></nav>'

function surfaceReady(pathname: string, html: string, requested = ISSUES): boolean {
  window.history.replaceState({}, '', pathname)
  document.body.innerHTML = html
  return Boolean(new Function(`return ${githubSurfaceReadyJs({
    pathname: requested,
    issuesHref: ISSUES,
    prsHref: PRS,
  })}`)())
}

describe('githubSurfaceReadyJs', () => {
  it('is not ready while the github route is loading', () => {
    expect(surfaceReady(ISSUES, `<div data-route="github"></div>`)).toBe(false)
  })

  it('is not ready when tabs exist outside the github route surface', () => {
    expect(
      surfaceReady(
        ISSUES,
        `<nav data-slot="gh-tabs"><a href="${ISSUES}">Issues</a><a href="${PRS}">PRs</a></nav>`,
      ),
    ).toBe(false)
  })

  it('is not ready on the wrong path even with both tabs', () => {
    expect(
      surfaceReady(
        PRS,
        `<div data-route="github">${controls}<div data-slot="gh-tabs"><a href="${ISSUES}">Issues</a><a href="${PRS}">PRs</a></div></div>`,
      ),
    ).toBe(false)
  })

  it('is ready only when the github route owns both tabs on the requested path', () => {
    expect(
      surfaceReady(
        ISSUES,
        `<div data-route="github">${controls}<div data-slot="gh-tabs"><a href="${ISSUES}">Issues · 3</a><a href="${PRS}">Pull requests · 2</a></div></div>`,
      ),
    ).toBe(true)
  })

  it('requires chips, toolbar and a link to the full PR list on a wide issues page', () => {
    const preview = `<section data-slot="gh-preview"><a href="${PRS}">All pull requests</a></section>`
    const route = (content: string) => `<div data-route="github">${content}</div>`
    expect(surfaceReady(ISSUES, route(controls))).toBe(false)
    expect(surfaceReady(ISSUES, route(preview))).toBe(false)
    expect(surfaceReady(ISSUES, route(controls + preview))).toBe(true)
    expect(surfaceReady(PRS, route(controls + preview), PRS)).toBe(false)
    expect(surfaceReady(ISSUES, route(`${controls}<div data-slot="gh-tabs"><a href="${PRS}"></a></div>`))).toBe(false)
  })

  it('is ready only for the requested detail page, which renders no tabs', () => {
    const item = `${PRS}/137`
    const detail = '<section data-slot="gh-detail"></section>'
    const route = `<div data-route="github">${detail}</div>`
    expect(surfaceReady(item, route, item)).toBe(true)
    expect(surfaceReady(item, detail, item)).toBe(false)
    expect(surfaceReady(ISSUES, route)).toBe(false)
  })
})

describe('formatGitHubNavFailure', () => {
  it('reports the active URL and tab markup so a miss can be told from a driver lie', () => {
    expect(
      formatGitHubNavFailure({
        url: 'http://127.0.0.1:4318/p/cezar/github/prs',
        tabMarkup: '<div data-slot="gh-tabs"><a href="/p/cezar/github">Issues · 3</a></div>',
        message: 'cezar e2e: agent-browser click [data-slot="gh-tabs"] a[href="/p/cezar/github"] failed',
      }),
    ).toBe(
      [
        'cezar e2e: agent-browser click [data-slot="gh-tabs"] a[href="/p/cezar/github"] failed',
        'active URL: http://127.0.0.1:4318/p/cezar/github/prs',
        'tab markup: <div data-slot="gh-tabs"><a href="/p/cezar/github">Issues · 3</a></div>',
      ].join('\n'),
    )
  })

  it('names missing tab markup instead of looking like an empty surface', () => {
    expect(
      formatGitHubNavFailure({
        url: 'http://127.0.0.1:4318/p/cezar/',
        tabMarkup: '',
        message: 'timed out waiting for github tabs',
      }),
    ).toContain('tab markup: (none)')
  })
})
