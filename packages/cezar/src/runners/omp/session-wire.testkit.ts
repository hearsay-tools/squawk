import { expect } from 'vitest';
import { appendedSystemPrompt, appendedSystemPrompts, expectSlashSkillTrigger, flagValues, slashSkillTriggers, stdinPrompts, wireArgv, type SessionWire } from '../../workflows/native-session-wire.testkit.ts';

/** How the OMP mock's recorded command lines show a session, a turn and its effort; its stdin
 *  messages carry the prompts, and a skill trigger is a `/skill:name args` message. */
export const OMP_SESSION_WIRE: SessionWire = {
  resumed: wire => flagValues(wire, '--resume'),
  freshSessions: wire => wire.filter(row => wireArgv(row)?.includes('--mode') === true && !wireArgv(row)!.includes('--resume')).length,
  started: wire => wire.some(row => wireArgv(row)?.includes('--mode') === true),
  effort: wire => flagValues(wire, '--thinking').at(-1),
  prompts: stdinPrompts,
  steers: () => [],
  systemPrompt: appendedSystemPrompt,
  systemPrompts: appendedSystemPrompts,
  skillTriggers: slashSkillTriggers,
  expectSkillTrigger: expectSlashSkillTrigger,
  expectCiWire: (rows) => {
    expect(wireArgv(rows[0]!)!.filter(item => item === '--extension')).toHaveLength(1);
  },
  expectSquawkToolAdmission: rows => {
    expect(flagValues(rows, '--extension')).toContainEqual(expect.stringMatching(/omp-ci-wait\.mjs$/));
    for (const tools of flagValues(rows, '--tools')) expect(tools).not.toMatch(/(?:^|,)(?:squawk_|task_)/);
  },
};
