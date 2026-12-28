// Isolated browser process: only the host feed is synthetic. The installed app, semaphore,
// manager and check subprocess are real. Commands arrive through the private fixture directory.
import { watch, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hostFeed, sample } from '../../cezar/src/workspace/admission.testkit.ts'

const [, cli, root, port] = process.argv.slice(2)
const load = file => import(new URL(file, pathToFileURL(cli)))
const { bootRuntime } = await load('boot.js')
await bootRuntime()
const { resolveHome } = await load('home/resolve.js')
const { registerProject } = await load('workspace/projects.js')
const { RunStore } = await load('runs/store.js')
const { projectPaths } = await load('project-paths.js')
const { WorkspaceSemaphore } = await load('workspace/semaphore.js')
const { RunManager } = await load('workflows/run.js')
const { acquireCiResources } = await load('ci-wait/resources.js')
const { startServer } = await load('server/start-server.js')
const { shellQuote } = await load('core/shell-env.js')
const home = resolveHome({ purpose: 'cli' })
const { id } = await registerProject(root, 'local', home)
const store = RunStore.open(projectPaths(root).write)
const host = hostFeed(sample(.93, .6))
const semaphore = new WorkspaceSemaphore({ home, host })
await semaphore.refresh()
const manager = new RunManager(store, root, { home, semaphore, acquireCiResources })
const control = join(root, '.cez-home')
const marker = join(control, 'starts')
const step = `const fs=require('node:fs'); fs.appendFileSync(process.argv[1], 'start\\n');
  const wait=()=>fs.existsSync(process.argv[2])?undefined:setTimeout(wait,50);wait()`
const command = [process.execPath, '-e', step, marker, join(control, 'finish')].map(shellQuote).join(' ')
const workflow = { name: 'load-check', source: 'built-in', steps: [{ id: 'check', command }] }
const samples = { between: sample(.76, .64), low: sample(.6, .6), stale: sample(.99, .99, 6000) }
watch(control, (_, file) => {
  if (!file?.startsWith('command-')) return
  const action = file.slice('command-'.length)
  const reply = join(control, `reply-${action}`)
  if (existsSync(reply)) return
  // Advance the fixture clock through the CPU window and ten seconds of recovery.
  if (action === 'low') host.repeat(samples.low, 20)
  else if (samples[action]) host.publish(samples[action])
  const run = ['first', 'second'].includes(action) ? manager.startRun(workflow, { task: `Check ${action} build` }) : null
  writeFileSync(reply, JSON.stringify({ project: id, run: run?.id }))
})
const server = startServer({ home, repoRoot: root, store, manager, semaphore, version: 'load-fixture', bootProjectId: id }, Number(port))
server.once('listening', () => console.log(`cockpit → http://127.0.0.1:${server.address().port}`))
