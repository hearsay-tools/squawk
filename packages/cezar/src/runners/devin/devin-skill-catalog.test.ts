import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { devinRunner } from './definition.ts';
import { discoverDevinSkills, parseDevinSkills } from './devin-skill-catalog.ts';

sealTestRunners(devinRunner);
const mockBin = join(import.meta.dirname, '../../../scripts/mock-devin.mjs');
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

describe('devin skill catalog', () => {
  it('classifies project vs user skills and captures warnings', () => {
    const catalog = parseDevinSkills([
      { name: 'proj-skill', display_name: 'Project Skill', description: 'Local', base_dir: '/repo/.agents/skills/proj-skill', warnings: ['deprecated flag'] },
      { name: 'user-skill', description: 'Global', base_dir: '/home/u/.config/devin/skills/user-skill' },
    ], '/repo');
    expect(catalog.skills).toEqual([
      { id: 'proj-skill', name: 'Project Skill', description: 'Local', scope: 'repo', path: '/repo/.agents/skills/proj-skill/SKILL.md' },
      { id: 'user-skill', name: 'user-skill', description: 'Global', scope: 'user', path: '/home/u/.config/devin/skills/user-skill/SKILL.md' },
    ]);
    expect(catalog.problems).toEqual([{ message: 'deprecated flag', path: '/repo/.agents/skills/proj-skill/SKILL.md' }]);
  });

  it('discovers skills from mock-devin.mjs without model turns', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'devin-skills-'));
    dirs.push(cwd);
    const catalog = await discoverDevinSkills({ cwd, bin: mockBin });
    expect(catalog.skills.map(s => s.id)).toEqual(['probe-project', 'probe-user']);
    expect(catalog.skills[0]?.scope).toBe('repo');
    expect(catalog.skills[1]?.scope).toBe('user');
  });
});
