import { z } from 'zod';

export const githubLoginIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/** `PUT /github/login`: add the login of a folder and use it, use a saved login, or go back to the host login. */
export const setGithubLoginSchema = z.union([
  z.object({ configDir: z.string().trim().min(1).max(4096) }).strict(),
  z.object({ loginId: githubLoginIdSchema }).strict(),
  z.object({ clear: z.literal(true) }).strict(),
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
