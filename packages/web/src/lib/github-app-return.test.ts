// @vitest-environment jsdom -- the address and the history of the page
import { afterEach, describe, expect, it } from 'vitest'
import { captureGithubAppReturn, forgetGithubAppReturn, githubAppReturnAddress, pendingGithubAppReturn } from './github-app-return'

const PAGE = '/p/demo/settings/github-login'
const at = (address: string): string => {
  window.history.pushState({ idx: 3 }, '', address)
  captureGithubAppReturn()
  return `${window.location.pathname}${window.location.search}${window.location.hash}`
}
afterEach(() => { forgetGithubAppReturn(); window.history.replaceState(null, '', '/') })

describe('the return from GitHub', () => {
  it.each([PAGE, `/h/build%20box${PAGE}`])('leaves the address of %s at once, without a new history entry, and stays for this page only', page => {
    const before = window.history.length
    expect(at(`${page}?code=c0de&state=st4te&x=1#here`)).toBe(page)
    expect([window.history.length, window.history.state]).toEqual([before + 1, { idx: 3 }])
    expect(pendingGithubAppReturn()).toEqual({ code: 'c0de', state: 'st4te' })
    window.history.replaceState(null, '', '/p/other/settings/github-login')
    expect(pendingGithubAppReturn()).toBeUndefined()
    window.history.replaceState(null, '', page)
    forgetGithubAppReturn()
    expect(pendingGithubAppReturn()).toBeUndefined()
  })

  it('takes half of a return out of the address too, and sends none', () => {
    for (const query of ['?code=c0de', '?state=st4te', '?code=&state=x']) {
      expect(at(`${PAGE}${query}`)).toBe(PAGE)
      expect(pendingGithubAppReturn()).toBeUndefined()
    }
  })

  it('changes no other page and no other query', () => {
    for (const address of ['/p/demo/settings?code=1&state=2', '/p/demo/tasks/1?code=1&state=2', `${PAGE}?tab=1#a`]) {
      expect(at(address)).toBe(address)
      expect(pendingGithubAppReturn()).toBeUndefined()
    }
  })

  it('goes to the address of the page without its query and fragment', () => {
    window.history.replaceState(null, '', `${PAGE}?private=1#private`)
    expect(githubAppReturnAddress()).toBe(`${window.location.origin}${PAGE}`)
  })
})
