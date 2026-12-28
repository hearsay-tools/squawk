/** Production task-list workload for hearsay-tools/cezarion#2732.
 * node --import tsx packages/web/scripts/benchmark-task-lists.ts --build-root DIR --build --output FILE
 * --quick runs one repetition and one viewport for harness diagnostics only.
 * Active cases measure the Hangar read list (representation: results), not the former table.
 * The detailed active case returns from a resource table; grouped URLs affect only the archive.
 * The profiling alias and DevTools hook exist only in this harness.
 */
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { loadavg, cpus } from 'node:os'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { build, loadConfigFromFile, mergeConfig } from 'vite'
import { AgentBrowser } from '../e2e/agent-browser.ts'
import { createTabFixture } from '../e2e/tab-fixture.ts'
import { pollFor } from '../e2e/poll.ts'
import { captureFixtureServer } from '../e2e/fixture-server.ts'

export type TaskListBenchmarkOptions = {
  buildRoot?: string | undefined
  build?: boolean
  output?: string
  quick?: boolean
  prepareOnly?: boolean | undefined
  /** Tiny correctness workload for CI, not performance evidence. */
  smoke?: boolean
  study?: string | undefined
}

export async function runTaskListsBenchmark(values: TaskListBenchmarkOptions = {}) {
  const root = resolve(values.buildRoot ?? '.')
  const output = resolve(values.output ?? '.ai/qa/task-lists.json')
  if (values.build) {
    const config = await loadConfigFromFile({ command: 'build', mode: 'production' }, resolve(root, 'packages/web/vite.config.ts'))
    if (!config) throw new Error('Missing Vite config')
    const require = createRequire(resolve(root, 'packages/web/package.json'))
    await build(mergeConfig(config.config, { configFile: false, resolve: { alias: [{ find: /^react-dom\/client$/, replacement: require.resolve('react-dom/profiling') }] } }))
  }
  if (values.prepareOnly) return
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)) // fixed measurement window
  const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] ?? null
  function hostMemory() {
    return Object.fromEntries([...readFileSync('/proc/meminfo', 'utf8').matchAll(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+) kB/gm)].map(([, key, value]) => [key, Number(value) * 1024]))
  }
  function startMemoryProbe(serverPid: number, browserPids: Set<number>) {
    const before = hostMemory()
    let fixturePeakRssBytes = 0, chromePeakRssBytes = 0
    const rss = (pid: number) => { try { return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] ?? 0) * 1024 } catch { return 0 } }
    const sample = () => {
      fixturePeakRssBytes = Math.max(fixturePeakRssBytes, rss(serverPid))
      chromePeakRssBytes = Math.max(chromePeakRssBytes, [...browserPids].reduce((sum, pid) => sum + rss(pid), 0))
    }
    sample()
    const timer = setInterval(sample, 250)
    return () => { clearInterval(timer); sample(); return { hostBefore: before, hostAfter: hostMemory(), fixturePeakRssBytes, chromePeakRssBytes } }
  }
  const builtContent = createHash('sha256')
  function fingerprint(path: string) {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = resolve(path, entry.name)
      if (entry.isDirectory()) fingerprint(child)
      else if (entry.isFile()) builtContent.update(entry.name).update(readFileSync(child))
    }
  }
  const serverPackage = values.smoke ? '.ai/qa/build/cezar' : 'packages/cezar'
  fingerprint(resolve(root, serverPackage, 'dist'))
  fingerprint(resolve(root, serverPackage, 'web/dist'))
  const report: any = { revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(), productionProfilingBuild: !values.smoke, workloadSha256: createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex'), builtContentSha256: builtContent.digest('hex'), sourceDirty: !!execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim(), quick: !!values.quick, host: { cpu: cpus()[0]?.model, affinity: readFileSync('/proc/self/status', 'utf8').match(/Cpus_allowed_list:\s*(.*)/)?.[1] }, cases: [] }
  mkdirSync(dirname(output), { recursive: true })
  const save = () => writeFileSync(output, JSON.stringify(report, null, 2))
  // React's profiling build records actualDuration when a DevTools consumer is installed before boot.
  const probe = `(() => {
    const state = window.__taskListProbe = {renderedRows:[], commits:[], longTasks:[], events:[], frames:[], root:null};
    window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {supportsFiber:true, inject:()=>1, onCommitFiberUnmount(){}, onPostCommitFiberRoot(){}, onCommitFiberRoot(id,root){state.root=root;state.commits.push(root.current.actualDuration);let count=0;const visit=n=>{if(!n)return;const slot=n.memoizedProps?.['data-slot'];if(n.actualDuration>0){if(['hangar-read-row','task-summary-row','task-table-row','task-card','global-task-row'].includes(slot))count++;visit(n.child)}visit(n.sibling)};visit(root.current);state.renderedRows.push(count)}};
    for (const [type,key] of [['longtask','longTasks'],['event','events']]) {
      try { new PerformanceObserver(list=>state[key].push(...list.getEntries().map(e=>({name:e.name,ms:e.duration})))).observe({type,buffered:true,durationThreshold:16}) } catch {}
    }
  })();`
  function casesFor(scope: 'project' | 'global') {
    if (values.study) {
      if ((values.study === 'small' || values.study === 'head') && scope !== 'global') return []
      const cases = values.study === 'small' || values.study === 'head' ? [{ width: 1440, height: 900, setting: 'summary', view: 'active' }] : scope === 'project'
        ? [{ width: 1440, height: 900, setting: 'summary', view: 'archived' }, { width: 1440, height: 900, setting: 'detailed', view: 'archived' }, { width: 360, height: 640, setting: 'summary', view: 'archived' }]
        : [{ width: 1440, height: 900, setting: 'summary', view: 'archived' }, { width: 360, height: 640, setting: 'summary', view: 'archived' }]
      return Array.from({ length: values.quick ? 1 : 5 }, (_, repetition) => cases.flatMap((entry) =>
        (values.study === 'branch' || values.study === 'head' ? repetition % 2 ? ['virtual', 'flat'] : ['flat', 'virtual'] : ['flat']).map(tier => ({ ...entry, repetition, tier })))).flat()
    }
    const repetitions = Array.from({ length: values.quick || values.smoke ? 1 : 5 }, (_, i) => i)
    const viewports = values.quick ? [[1440, 900]] : [[1440, 900], [360, 640]]
    const settings = scope === 'project' ? ['summary', 'detailed'] : ['summary', 'grouped']
    return repetitions.flatMap(repetition => viewports.flatMap(([width, height]) => settings.flatMap(setting =>
      ['active', 'archived'].map(view => ({ repetition, width: width!, height: height!, setting, view, tier: 'auto' })),
    )))
  }
  for (const scope of ['project', 'global'] as const) {
    if (!casesFor(scope).length) continue
    const fixture = await createTabFixture(root, { serverPackage, taskList: scope, ...(values.study === 'small' ? { taskListSizes: { active: 5, archived: 5, projects: 10 } } : values.smoke ? { taskListSizes: { active: 3, archived: 5, projects: 2 } } : {}) })
    const serverState = captureFixtureServer(fixture.server)
    fixture.server.once('exit', () => {
      report.fixtureExits ??= []
      report.fixtureExits.push({ scope, ...serverState() })
      save()
    })
    let stopMemory: ReturnType<typeof startMemoryProbe> | undefined
    let browser: AgentBrowser | undefined
    try {
      browser = AgentBrowser.open(`task-lists-${process.pid}-${scope}`)
      browser.goto('about:blank')
      await browser.withCdp(async request => {
        const { targetId } = await request('Target.createTarget', { url: 'about:blank' })
        const { sessionId } = await request('Target.attachToTarget', { targetId, flatten: true })
        const page = (method: string, params = {}) => request(method, params, sessionId)
        const evaluate = async (expression: string) => {
          const result = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
          if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails))
          return result.result.value
        }
        const until = async (expression: string) => pollFor(async () => await evaluate(`Boolean(${expression})`) || undefined, () => `Not ready: ${expression}`, { timeoutMs: 60_000, intervalMs: 100, tries: 600 })
        const click = async (expression: string) => {
          // Keep the same logical control even if virtua remounts an overscan row.
          await evaluate(`(()=>{const p=window.__taskListProbe,e=${expression};p.clickTarget=e;e?.scrollIntoView({block:'center'});p.clickIdentity={item:e?.closest('[data-task-item]')?.dataset.taskItem,label:e?.getAttribute('aria-label'),tag:e?.tagName};return true})()`)
          let previous = '', stableSince = 0
          const point = await pollFor(async () => {
            const sample = await evaluate(`(()=>{
              const p=window.__taskListProbe,id=p.clickIdentity;
              if(!p.clickTarget?.isConnected && id.item && id.label){
                const row=[...document.querySelectorAll('[data-task-item]')].find(e=>e.dataset.taskItem===id.item);
                p.clickTarget=[...(row?.querySelectorAll('[aria-label]')??[])].find(e=>e.tagName===id.tag && e.getAttribute('aria-label')===id.label);
              }
              const e=p.clickTarget;if(!e?.isConnected || window.__cezIdle!==true || document.fonts.status!=='loaded')return null;
              const r=e.getBoundingClientRect();
              const x=r.x+r.width/2,y=r.y+r.height/2;
              return e.contains(document.elementFromPoint(x,y)) ? {x,y,width:r.width,height:r.height} : null;
            })()`)
            const signature = JSON.stringify(sample)
            if (!sample || signature !== previous) { previous = signature; stableSince = performance.now(); return undefined }
            return performance.now() - stableSince >= 200 ? { x: sample.x, y: sample.y } : undefined
          }, () => `Unsettled click target: ${expression}`, {
            // bound: fonts, query idle, virtual row-size correction and 200 ms stable geometry.
            timeoutMs: 60_000, intervalMs: 50, tries: 1200,
          })
          report.lastClick = { expected: expression, point }
          await page('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point })
          await page('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point })
        }
        const button = (text: string) => `[...document.querySelectorAll('button')].find(e=>e.textContent.trim()===${JSON.stringify(text)})`
        const viewLink = (view: string) => `document.querySelector('a[data-slot="hangar-view-link"][data-view="${view}"]')`
        const ready = `document.querySelector('[data-slot="hangar-read-row"]') && ${viewLink('archived')} && window.__cezIdle`
        await page('Page.enable')
        await page('Page.addScriptToEvaluateOnNewDocument', { source: probe })
        await request('Target.activateTarget', { targetId })
        const openArchive = async () => {
          await click(viewLink('archived'))
          await until(`new URLSearchParams(location.search).get('archived')==='1' && document.querySelector('[data-slot="archive-total"][aria-current="page"]') && document.querySelector('[data-slot="task-list-items"] [data-run-id]') && window.__cezIdle`)
        }
        const loadAllArchived = async () => {
          await until(`!!(${button('Show older archived')}) || document.querySelector('[data-slot="tasks-result-count"]')?.textContent.includes('${values.smoke ? 5 : 1000}')`)
          while (await evaluate(`!!(${button('Show older archived')})`)) {
            const prior = await evaluate(`document.querySelector('[data-slot="tasks-result-count"]').textContent`)
            await click(button('Show older archived'))
            await until(`document.querySelector('[data-slot="tasks-result-count"]').textContent!==${JSON.stringify(prior)} && ![...document.querySelectorAll('button')].some(e=>e.textContent.includes('Loading older archived'))`)
          }
          await until(`document.querySelector('[data-slot="tasks-result-count"]')?.textContent.includes('${values.smoke ? 5 : 1000}')`)
        }
        const frame = () => evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
        const interact = async (name: string, selector: string) => {
          const at = performance.now(); await click(selector); await frame()
          return { name, elapsedMs: performance.now() - at }
        }
        const selectView = async ({ setting, view, width, height }: { setting: string; view: string; width: number; height: number }) => {
          const interactions = []
          const resize = () => page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
          const detailed = setting === 'detailed'
          if (!detailed) await resize()
          if (detailed || view === 'archived') {
            const at = performance.now()
            await openArchive()
            interactions.push({ name: 'Archive link', elapsedMs: performance.now() - at })
          }
          if (detailed) {
            // Columns exists only in the desktop archive. Choose it there before the phone resize.
            const at = performance.now()
            await click(button('Columns')); await click(button('Resource columns'))
            await page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
            await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
            await until(`!document.querySelector('[data-slot="popover-content"]') && document.activeElement?.matches('[data-slot="task-columns-trigger"]') && document.querySelector('[data-presentation="resources"]')`)
            interactions.push({ name: 'Resource columns setting', elapsedMs: performance.now() - at })
            await resize()
            if (view === 'active') {
              await click(viewLink('active'))
              await until(ready)
            }
          }
          if (view === 'archived' && scope === 'project') {
            const at = performance.now()
            await loadAllArchived()
            interactions.push({ name: 'Archive paging', elapsedMs: performance.now() - at })
          }
          return interactions
        }
        for (const testCase of casesFor(scope)) {
          const { repetition, width, height, setting, view, tier } = testCase
          report.pendingCase = { scope, ...testCase }; save()
          console.log(`start ${scope} ${setting} ${view} ${repetition} ${width}x${height}`)
          const before = loadavg()
          const browserPids = new Set<number>((await request('SystemInfo.getProcessInfo')).processInfo.map((process: { id: number }) => process.id))
          stopMemory = startMemoryProbe(fixture.server.pid!, browserPids)
          await page('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
          await page('Page.navigate', { url: `${fixture.origin}${scope === 'project' ? '/p/boot/finished' : '/finished'}?tasks=${tier}${setting === 'grouped' ? '&group=project' : ''}` })
          await until(ready)
          await until(`window.__cezIdle === true && document.fonts.status === 'loaded'`)
          await evaluate('window.__taskListProbe.commits=[];window.__taskListProbe.longTasks=[];window.__taskListProbe.events=[]')
          const interactions = await selectView(testCase)
          await frame()
          await until('window.__taskListProbe.root')
          for (const process of (await request('SystemInfo.getProcessInfo')).processInfo) browserPids.add(process.id)
          await evaluate('window.__taskListProbe.commits=[];window.__taskListProbe.renderedRows=[]')
          const streamAt = performance.now()
          const startPublished = (await fixture.control({ summaryStreaming: true })).published
          await pause(values.smoke ? 20 : values.quick ? 500 : 3_000)
          const updatesPublished = (await fixture.control({ summaryStreaming: false })).published - startPublished
          const streamMs = performance.now() - streamAt
          const sample = await evaluate(`(()=>{
            const s=window.__taskListProbe;let fibers=0;const visit=n=>{if(!n)return;fibers++;visit(n.child);visit(n.sibling)};visit(s.root.current);
            const route=document.querySelector('[data-route="${scope === 'project' ? 'finished' : 'global-finished'}"]');
            const rows = route.dataset.presentation === 'results' ? '[data-slot=hangar-read-row]' : '[data-slot=task-summary-row],[data-slot=task-table-row],[data-slot=task-card],[data-slot=global-task-row]';
            return {mountedRows:route.querySelectorAll(rows).length,rowsWithRunId:route.querySelectorAll('[data-run-id]').length,allMountedRows:document.querySelectorAll('[data-run-id]').length,domNodes:document.querySelectorAll('*').length,fibers,commits:s.commits,renderedRows:s.renderedRows,longTasks:s.longTasks,eventTiming:s.events,representation:route.querySelector('[data-slot="task-cards"]')?.getClientRects().length?'cards':route.dataset.presentation};
          })()`)
          const api: number[] = []
          for (let i = 0; i < 10; i++) { const at = performance.now(); const response = await fetch(`${fixture.origin}/api/v1/projects`); await response.arrayBuffer(); if (!response.ok) throw new Error(`API ${response.status}`); api.push(performance.now() - at) }
          const frames = await evaluate(`new Promise(resolve=>{const owner=document.querySelector('[data-slot="main"]');if(!owner){resolve([]);return}const times=[];let previous=performance.now(),n=0;function frame(now){times.push(now-previous);previous=now;owner.scrollTop+=64;if(++n<${values.smoke ? 2 : 60})requestAnimationFrame(frame);else resolve(times)}requestAnimationFrame(frame)})`)
          const expand = `document.querySelector('[data-route="${scope === 'project' ? 'finished' : 'global-finished'}"] button[data-task-control="usage"]')`
          if (await evaluate(`!!(${expand})`)) {
            interactions.push(await interact('Expand', expand))
            await page('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
            await page('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
            await until(`!document.querySelector('[data-slot="task-telemetry-popover"]')`)
          }
          const search = `document.querySelector('[data-route] input[aria-label^="Search tasks"]')`
          if (await evaluate(`!!(${search})`)) {
            const at = performance.now(); await click(search); await page('Input.insertText', { text: 'Tab task' }); await frame()
            interactions.push({ name: 'Search typing', elapsedMs: performance.now() - at })
          }
          Object.assign(sample, await evaluate('({longTasks:window.__taskListProbe.longTasks,eventTiming:window.__taskListProbe.events})'))
          const memory = stopMemory(); stopMemory = undefined
          report.cases.push({ memory, scope, ...testCase, loadBefore: before, loadAfter: loadavg(), updatesPublished, streamMs, ...sample, interactions, commitP50: percentile(sample.commits, .5), commitP95: percentile(sample.commits, .95), apiP50: percentile(api, .5), apiP95: percentile(api, .95), scrollFrameP50: percentile(frames.slice(1), .5), scrollFrameP95: percentile(frames.slice(1), .95), frames })
          save()
          console.log(`${scope} ${setting} ${view} ${repetition}: ${sample.mountedRows} rows, ${sample.fibers} fibers`)
        }
        await request('Target.closeTarget', { targetId })
      }, { requestTimeoutMs: 60_000 })
    } catch (error) {
      report.failure = { error: String(error), memory: stopMemory?.(), server: serverState() }; stopMemory = undefined; save()
      throw error
    } finally { stopMemory?.(); browser?.close(); await fixture.stop() }
  }
  report.pendingCase = null
  save()

  return report
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
const { values } = parseArgs({ options: { 'build-root': { type: 'string' }, build: { type: 'boolean' }, output: { type: 'string' }, quick: { type: 'boolean' }, 'prepare-only': { type: 'boolean' }, study: { type: 'string' } } })
  await runTaskListsBenchmark({ ...values, buildRoot: values['build-root'], prepareOnly: values['prepare-only'] })
}
