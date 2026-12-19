import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Only the upstream executable is synthetic. The driver, cache, HTTP routes and
 * gateway are real. Hold list pulls until Chrome has painted the stored page. */
export function installForge(bin: string) {
  mkdirSync(bin, { recursive: true })
  const state = join(bin, 'state')
  writeFileSync(join(bin, 'gh'), `#!${process.execPath}
const fs = require('node:fs')
const state = ${JSON.stringify(state)}
const args = process.argv.slice(2)
const query = args.join(' ')
const read = () => fs.readFileSync(state, 'utf8')
const print = data => console.log(JSON.stringify(data))
function answer() {
  const mode = read()
  if (mode === 'offline' || (mode === 'held' && (args[0] === 'search' || query.includes('issueOrPullRequest')))) { console.error('GitHub temporarily offline'); process.exit(1) }
  if (args[0] === 'repo') return console.log('acme/demo')
  const pr = (number, title) => ({ number, title, createdAt: '2026-12-18T12:00:00Z',
    url: 'https://github.com/acme/demo/pull/' + number, author: { login: 'alex' } })
  const review = pr(71, 'Review the export dialog')
  const failing = pr(72, 'Repair the failing build')
  if (args[0] === 'search') return print(query.includes('review-requested:@me') ? [review] :
    query.includes('status:failure') ? [failing] : [])
  const page = nodes => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null } })
  const title = mode === 'saved' ? 'Saved release notes' : mode === 'recovered' ? 'Recovered release notes' : 'Updated release notes'
  const repository = { nameWithOwner: 'acme/demo', issues: page([]), pullRequests: page([pr(70, title), review, failing]),
    r0: { __typename: 'PullRequest', state: 'OPEN', isDraft: true, mergeable: 'CONFLICTING' } }
  print({ data: { repository, viewer: { login: 'morgan' } } })
}
if (query.includes('pageInfo') && read() === 'held') {
  const watcher = fs.watch(state, () => { if (read() !== 'held') { watcher.close(); answer() } })
  if (read() !== 'held') { watcher.close(); answer() }
} else answer()
`, { mode: 0o755 })
  return (mode: 'saved' | 'held' | 'updated' | 'offline' | 'recovered') => writeFileSync(state, mode)
}
