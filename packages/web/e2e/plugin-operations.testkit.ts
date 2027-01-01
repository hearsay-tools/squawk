import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { NpmRegistry } from '../../cezar/src/plugin-marketplace/manage/npm-registry.testkit.ts'
import type { AgentBrowser } from './agent-browser'
import { pollFor } from './poll'

export const NAME = '@fixture/notes'

/** Make `version` the latest one of the package. */
export function publishPackage(root: string, registry: NpmRegistry, version: string) {
  const parent = mkdtempSync(join(root, 'package-'))
  mkdirSync(join(parent, 'package'))
  writeFileSync(join(parent, 'package/package.json'), JSON.stringify({ name: NAME, version, type: 'module', main: './index.mjs', engines: { squawk: '*' } }))
  writeFileSync(join(parent, 'package/index.mjs'), 'export default function setup() {}\n')
  const archive = join(parent, 'package.tgz')
  execFileSync('tar', ['-czf', archive, '-C', parent, 'package'])
  registry.publish(NAME, version, archive)
}

/**
 * Click `selector` and wait until the operation that it starts ends. A browser command blocks this
 * process, and with it the registry, so npm gets its answers only during this wait.
 */
export async function clickOperation(browser: AgentBrowser, url: string, selector: string) {
  const previous = await fetch(`${url}/api/v1/plugins/operations/current`)
  const lastOperation = (await previous.json() as { id: string } | null)?.id
  browser.click(selector)
  let operation: { id: string; state: string } | null = null
  await pollFor(async signal => {
    operation = await (await fetch(`${url}/api/v1/plugins/operations/current`, { signal })).json() as typeof operation
    return operation && operation.id !== lastOperation && operation.state !== 'running' ? operation.id : undefined
  }, () => `no operation ended after a click on ${selector}; the last one: ${JSON.stringify(operation)}`, { tries: Infinity, timeoutMs: 60_000 })
}
