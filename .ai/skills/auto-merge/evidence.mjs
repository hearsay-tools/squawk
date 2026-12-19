// Local delivery only. CI and queue admission have no worktree receipts.
import { spawnSync } from 'node:child_process'
import { resolveSdlcTools } from './check.mjs'

// Native success includes an unconfigured overlay and some reviews of older heads.
// Squawk requires both phases, and for merge a clean review of this exact commit.
export function requireEvidence(report, gate, head) {
  if (!/^[a-f0-9]{40}$/.test(head) || report.mode !== 'local' || report.gate !== gate ||
      report.configured !== true || report.status !== 'pass' || report.target?.headSha !== head) {
    throw new Error(`expected a configured local ${gate} pass on ${head}`)
  }
  const current = item => item?.state === 'current' && item.observedSha === head
  const verification = report.items.find(item => item.id === 'verification')
  if (!current(verification) || !['static', 'tests'].every(name => current(verification.phases?.find(p => p.name === name)))) {
    throw new Error(`record both prepr phases on ${head}`)
  }
  if (gate === 'merge' && !current(report.items.find(item => item.id === 'review'))) {
    throw new Error(`independent review required on ${head}`)
  }
}

export function checkEvidence(gate, head, track, body) {
  if (!['publish', 'merge'].includes(gate)) throw new Error('pass publish or merge, head SHA and track')
  const args = ['run', '--project', resolveSdlcTools(), 'sdlc-tools', 'pr', 'evidence',
    '--base', 'origin/main', '--gate', gate, '--track', track]
  if (body) args.push('--body-file', body)
  const result = spawnSync('uv', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error(result.stdout)
    throw new Error(`sdlc-tools ${gate} gate failed`)
  }
  const report = JSON.parse(result.stdout)
  requireEvidence(report, gate, head)
  return report
}

if (import.meta.main) {
  const [gate, head, track, body] = process.argv.slice(2)
  console.log(JSON.stringify(checkEvidence(gate, head, track, body), null, 2))
}
