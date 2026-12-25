import { relative, resolve, sep } from 'node:path';
import { z, type SkillCatalog, type SkillDiscoveryOptions } from '@hearsay-tools/squawk/plugin';
import { skillProbe } from '@hearsay-tools/squawk/plugin/runtime';

const devinSkillSchema = z.object({
  name: z.string(),
  display_name: z.string().optional(),
  description: z.string().default(''),
  base_dir: z.string().optional(),
  path: z.string().optional(),
  triggers: z.array(z.string()).optional(),
  warnings: z.array(z.string()).optional(),
  errors: z.array(z.string()).optional(),
}).passthrough();

const devinSkillListSchema = z.array(devinSkillSchema);

function isInside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith(sep);
}

export function parseDevinSkills(raw: unknown, cwd: string): SkillCatalog {
  const parsed = devinSkillListSchema.parse(raw);
  const skills: SkillCatalog['skills'] = [];
  const problems: SkillCatalog['problems'] = [];
  for (const entry of parsed) {
    const location = entry.path ?? (entry.base_dir ? `${entry.base_dir}/SKILL.md` : '');
    const scope = location && isInside(cwd, location) ? 'repo' : 'user';
    skills.push({
      id: entry.name,
      name: entry.display_name || entry.name,
      description: entry.description,
      scope,
      ...(location ? { path: location } : {}),
    });
    for (const warning of [...(entry.warnings ?? []), ...(entry.errors ?? [])]) {
      problems.push({ message: warning, ...(location ? { path: location } : {}) });
    }
  }
  return { skills, problems };
}

/** Queries `devin skills list --json --process-model in-process` offline with zero model turns. */
export async function discoverDevinSkills(options: SkillDiscoveryOptions): Promise<SkillCatalog> {
  options.signal?.throwIfAborted();
  const args = ['skills', 'list', '--json', '--process-model', 'in-process'];
  return skillProbe('devin', args, options, async child => {
    child.stdin.end();
    let stdout = '';
    child.stdout.setEncoding('utf8');
    for await (const chunk of child.stdout) {
      stdout += chunk;
      if (stdout.length > 16 * 1024 * 1024) throw new Error('Devin skill list exceeded size bound');
    }
    const trimmed = stdout.trim();
    if (!trimmed) throw new Error('Devin skill list ended without an answer');
    return parseDevinSkills(JSON.parse(trimmed), options.cwd);
  });
}
