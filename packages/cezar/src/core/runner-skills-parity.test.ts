import './register-all-runners.testkit.ts';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { runnerSkillListSchema } from '@open-mercato/cezar-contract/runner-skills';
import { exemptionFor, HARNESS_ADAPTERS } from './harness-parity-core.testkit.ts';
import { parityRunners } from './parity-classes.testkit.ts';
import { hostSkillCatalogAdapters } from './host-skill-catalog.ts';
import { RunnerSkillCatalog } from './runner-skill-catalog.ts';

// The list parity runs on every runner.

describe('native runner skills list parity', () => {
  for (const runner of parityRunners('runner-skills', 'list')) {
    it(`${runner}: lists project and user metadata, and plugin metadata or its exemption, through its native wire`, async () => {
      const cwd = await mkdtemp(join(tmpdir(), 'skills-parity-'));
      try {
        const catalog = new RunnerSkillCatalog({ adapters: hostSkillCatalogAdapters({ [runner]: HARNESS_ADAPTERS[runner]!.mockBin }) });
        const result = runnerSkillListSchema.parse(await catalog.get({ runner, cwd }));
        expect(result.source).toBe('live');
        expect(result.skills).toContainEqual(expect.objectContaining({ id: 'probe-project', scope: 'repo' }));
        expect(result.skills.some(s => s.scope === 'user')).toBe(true);
        // Registered as SL1.
        const noPlugins = exemptionFor('SL1', runner);
        if (noPlugins) expect(result.skills.filter(s => s.plugin), `runners/${runner}/mock.ts exempts SL1, but the list names a plugin skill: remove the exemption`).toEqual([]);
        else expect(result.skills.some(s => s.plugin), `SL1: no skill that ${runner} lists names its plugin. Add a real plugin skill to runners/${runner}/__fixtures__/skill-list.json `
          + `and map its \`plugin\` field in loadSkillCatalog(), or, when the CLI has no plugin skills, declare SL1 in parityExemptions of runners/${runner}/mock.ts with the wire reason`).toBe(true);
        // Only these native list surfaces report per-skill problems.
        const capture = JSON.parse(await readFile(new URL(`../runners/${runner}/__fixtures__/skill-list.json`, import.meta.url), 'utf8'));
        const problemCount = runner === 'codex' ? capture.result.data[0].errors.length
          : runner === 'omp' ? capture.warnings.length : 0;
        expect(result.problems).toHaveLength(problemCount);
      } finally { await rm(cwd, { recursive: true, force: true }); }
    }, 20_000); // bound: a CLI list probe has a 15-second deadline, including cold mock startup.
  }
});
