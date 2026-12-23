import { describe, expect, it } from 'vitest';
import { ruleCases } from './ast-rule.testkit.ts';
import { ghCommandRepository } from './gh-command-repository.ts';

ruleCases(ghCommandRepository, {
  file: 'packages/cezar/src/features/github/github-list.ts',
  valid: [
    "gh(root, ['pr', 'view', String(number), '--repo', ghRepository(ref), '--json', 'id'])",
    "gh(root, [kind, 'view', String(number), '-R', slug])",
    "gh(root, ['repo', 'view', repository, '--json', 'nameWithOwner'])",
    "gh(root, ['pr', 'view', pullRequestUrl(identity), '--json', 'state'])",
    "gh(root, ['pr', 'view', pr.prUrl])",
    "gh(root, ['pr', 'view', 'https://github.com/acme/app/pull/7'])",
    "run([...command.args, 'pr', 'checks', String(number), '--repo', slug])",
    "gh(root, ['search', 'prs', '--repo', slug, '--', text])",
    'gh(root, [\'api\', `repos/${owner}/${repo}/pulls/${number}/files`])',
    "gh(root, ['api', 'graphql', '-f', query])",
    "gh(root, ['pr', 'view', '7', '--repo=acme/app'])",
    "gh(root, ['pr', 'view', '7', '-Racme/app'])",
    "gh(root, ['pr', 'comment', '7', '--repo', slug, '--body', 'Use {owner}/{repo}'])",
    'gh(root, [\'pr\', \'comment\', \'7\', \'--repo\', slug, \'--body\', `Use {owner}/{repo} for ${name}`])',
    "const states = ['open', 'merge', 'close']",
    "const kinds = ['issue', 'pr']",
    "const none = []",
  ],
  invalid: [
    "gh(root, ['pr', 'view', String(number), '--json', 'headRefOid'])",
    "gh(root, ['pr', 'create', '--title', title])",
    "gh(root, ['pr', 'create', '--title', title, '--body', issueUrl])",
    "gh(root, ['pr', 'comment', String(number), '--body', issueUrl])",
    "gh(root, ['search', 'issues', issueUrl])",
    "gh(root, ['pr', 'create', issueUrl])",
    "gh(root, ['label', 'edit', labelUrl, '--color', 'FF0000'])",
    "gh(root, ['run', 'view', runUrl])",
    "gh(root, ['release', 'view', releaseUrl])",
    "gh(root, [kind === 'pr' ? 'pr' : 'issue', 'view', String(number)])",
    "gh(root, [kind, 'view', String(number)])",
    "gh(root, [cmd, 'edit', labelUrl])",
    "gh(root, ['pr', 'lock', String(number)])",
    "gh(root, ['api', 'graphql', '-F', 'owner={owner}'])",
    "gh(root, ['repo', 'view', '--json', 'nameWithOwner'])",
    "gh(root, ['repo', 'view'])",
    "run([...command.args, 'pr', 'checks', String(number), '--watch'])",
    "gh(root, ['search', 'issues', '--', text])",
    "gh(root, ['api', 'repos/{owner}/{repo}'])",
    'gh(root, [\'api\', `repos/{owner}/{repo}/issues/${number}`])',
  ],
});

describe('cez/gh-command-repository scope', () => {
  it.each([
    ['packages/cezar/src/features/github/github-list.ts', true],
    ['packages/cezar/src/features/github/ci-wait/github.ts', true],
    ['packages/cezar/src/features/github/github.test.ts', false],
    ['packages/cezar/src/features/github/boot.testkit.ts', false],
    ['packages/cezar/src/server/checkout.ts', false],
  ])('reads %s: %s', (file, applies) => {
    expect(ghCommandRepository.applies(file)).toBe(applies);
  });
});
