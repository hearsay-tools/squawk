import { vi } from 'vitest';

// Control only the supervisor's probe boundary, retaining abort behavior and real
// native runner processes. Releasing a probe represents its next 30-second tick.
export const probes = vi.hoisted(() => new Set<{ resume(): void }>());
vi.mock('node:timers/promises', async importOriginal => {
 const actual = await importOriginal<typeof import('node:timers/promises')>();
 return {...actual,setTimeout: (ms: number, value: unknown, options?: {signal?: AbortSignal}) => {
  if (ms !== 30_000) return actual.setTimeout(ms,value,options);
  return new Promise((resolve,reject)=>{
   const signal=options?.signal;
   const cleanup=()=>{probes.delete(probe);signal?.removeEventListener('abort',abort);};
   const probe={resume:()=>{cleanup();resolve(value);}};
   const abort=()=>{cleanup();reject(signal?.reason);};
   if(signal?.aborted){reject(signal.reason);return;}
   probes.add(probe);signal?.addEventListener('abort',abort,{once:true});
  });
 }};
});
