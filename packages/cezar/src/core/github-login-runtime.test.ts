import { describe, expect, it } from 'vitest'
import { githubRemoteUsesSelfAuth, redactGithubRemote } from './github-login-runtime.ts'

describe('GitHub Agents remote safety', () => {
  it.each([
    'https://user:secret@github.com/acme/demo.git',
    'git@github-work:acme/demo.git',
    'ssh://git@github-work/acme/demo.git',
    'ssh://deploy@github.com/acme/demo.git',
    'ssh://github.com/acme/demo.git',
    'ssh://git:secret@github.com/acme/demo.git',
  ])('rejects self-auth remote %s', remote => expect(githubRemoteUsesSelfAuth(remote)).toBe(true))

  it.each([
    'https://github.com/acme/demo.git',
    'git@github.com:acme/demo.git',
    'ssh://git@github.com/acme/demo.git',
  ])('allows remotes Squawk can rewrite %s', remote => expect(githubRemoteUsesSelfAuth(remote)).toBe(false))

  it('redacts URL and SCP credentials', () => {
    expect(redactGithubRemote('https://user:secret@github.com/acme/demo.git')).not.toContain('secret')
    expect(redactGithubRemote('git@github-work:acme/demo.git')).toBe('[credentials]@github-work:acme/demo.git')
  })
})
