import { z } from 'zod';

export const githubLoginIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/** The two settings of a project: the login of the cockpit's own actions and reads, and the login of its agents. */
export const githubLoginSettingSchema = z.enum(['cockpit', 'agents']);
export type GithubLoginSetting = z.infer<typeof githubLoginSettingSchema>;

/** `PUT /github/login`: save the login of a folder, or choose the login of one setting. */
export const setGithubLoginSchema = z.union([
  z.object({ configDir: z.string().trim().min(1).max(4096) }).strict(),
  /** A null `loginId` is the host login. */
  z.object({ setting: githubLoginSettingSchema, loginId: githubLoginIdSchema.nullable() }).strict(),
]);
export type SetGithubLoginInput = z.infer<typeof setGithubLoginSchema>;

export const githubLoginSchema = z.object({
  id: githubLoginIdSchema,
  account: z.object({ login: z.string(), id: z.number().int().positive() }),
  /** The login's folder. Omitted on a remote cockpit without `settingsAdmin`. */
  configDir: z.string().optional(),
});
export type GithubLoginEntry = z.infer<typeof githubLoginSchema>;

export const githubLoginResponseSchema = z.object({
  /** The project's Cockpit login; null for the host login. */
  cockpit: githubLoginSchema.nullable(),
  /** The project's Agents login; null for the host login. */
  agents: githubLoginSchema.nullable(),
  logins: z.array(githubLoginSchema),
});
export type GithubLoginResponse = z.infer<typeof githubLoginResponseSchema>;

/** The shell command that puts a login in a folder. Without `--insecure-storage` gh writes the token to the keyring that every folder shares. */
export function githubLoginCommand(folder: string): string {
  const home = folder.startsWith('~/') ? '~/' : '';
  const rest = folder.slice(home.length);
  const quoted = rest === '' || /^[\w./@:+-]+$/.test(rest) ? rest : `'${rest.replaceAll("'", String.raw`'\''`)}'`;
  return `GH_TOKEN= GITHUB_TOKEN= GH_CONFIG_DIR=${home}${quoted} gh auth login --insecure-storage`;
}
