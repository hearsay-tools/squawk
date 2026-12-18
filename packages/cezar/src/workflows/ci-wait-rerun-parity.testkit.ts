import { probes } from './ci-wait-rerun-probes.testkit.ts';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUPS } from './ci-wait-rerun-rows.testkit.ts';
import { HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { manager, store, root, restart, until, useWorkerWaitFixture } from './worker-wait-core.testkit.ts';
import { acquireCiResources } from '../ci-wait/resources.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';

const fixture=fileURLToPath(new URL('../features/github/ci-wait/__fixtures__/gh.mjs',import.meta.url));
const ciWaitOf=(id:string)=>store.getRun(id)?.waits?.find(wait=>wait.kind==='pr');
const lastWaitOf=(id:string)=>store.getRun(id)?.lastWaits?.find(wait=>wait.kind==='pr');

export type SpyGithubCiClient = (options: { command: { file: string; args: string[] }; env: NodeJS.ProcessEnv }) => () => void;

export function registerGroup(group: keyof typeof GROUPS, spyGithubCiClient: SpyGithubCiClient) {
const recovered = group === 'recovered';
describe('hidden CI reruns across native harnesses', {timeout:30_000},()=>{
 useWorkerWaitFixture({ acquireCiResources });
 for(const runner of GROUPS[group]) {
  it(`${runner} R85 ${recovered?'recovered without a session':'fresh'} keeps partial green pending until rerun checks return`,async()=>{
   process.env.HSQ_DRY_RUN='0';
   process.env[HARNESS_ADAPTERS[runner]!.binEnv]=HARNESS_ADAPTERS[runner]!.mockBin;
   const state=join(root,'rerun-state');writeFileSync(state,'hidden');
   // The forge builds its GitHub client when a wait reads, after this test turned dry run off.
   const restoreGithub = spyGithubCiClient({command:{file:process.execPath,args:[fixture]},env:{...process.env,CI_FIXTURE_RERUN_STATE:state}});
   try {
    const run=manager.startRun(QUICK_TASK_WORKFLOW,{task:'mock:ci-wait https://github.com/org/repo/pull/12',runner});
    await until(()=>probes.size===1 || !!lastWaitOf(run.id)?.deliveredAt);
    expect(lastWaitOf(run.id)).toBeUndefined();
    await until(()=>ciWaitOf(run.id)?.phase==='open' && store.getRun(run.id)?.status==='waiting');
    const id=ciWaitOf(run.id)!.id;
    if(recovered){await restart();await until(()=>probes.size===1);expect(manager.isActive(run.id)).toBe(false);}
    expect(ciWaitOf(run.id)).toMatchObject({id,phase: WAIT_PHASE.open});
    expect(store.getRun(run.id)?.agentInputs?.some(input=>input.id===id)).toBeFalsy();
    // Restore the hidden run's checks, still pending, then finish the rerun.
    writeFileSync(state,'pending');for(const probe of probes)probe.resume();
    await until(()=>probes.size===1);
    expect(ciWaitOf(run.id)).toMatchObject({id,phase: WAIT_PHASE.open});
    expect(lastWaitOf(run.id)).toBeUndefined();
    writeFileSync(state,'complete');for(const probe of probes)probe.resume();
    await until(()=>!!lastWaitOf(run.id)?.deliveredAt);
    expect(lastWaitOf(run.id)).toMatchObject({id,result:{outcome:'passed',totalChecks:2}});
    expect(store.getRun(run.id)?.agentInputs?.filter(input=>input.id===id)).toHaveLength(1);
   } finally {restoreGithub();}
  });
 }
});
}
