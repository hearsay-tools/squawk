import { z } from 'zod';

export const githubLoginIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/** The two settings of a project: the login of the cockpit's own actions and reads, and the login of its agents. */
export const githubLoginSettingSchema = z.enum(['cockpit', 'agents']);
export type GithubLoginSetting = z.infer<typeof githubLoginSettingSchema>;

/** What a GitHub App may do in one project. `custom` has a permission list of its own. */
export const githubAppLevelSchema = z.enum(['read', 'review', 'contribute', 'contribute-workflows', 'custom']);
export type GithubAppLevel = z.infer<typeof githubAppLevelSchema>;

/** GitHub's names of App permissions, such as `pull_requests`, with their access. */
export const githubAppPermissionsSchema = z.record(z.string().regex(/^[a-z][a-z_]{0,63}$/), z.enum(['read', 'write', 'admin']));
export type GithubAppPermissions = z.infer<typeof githubAppPermissionsSchema>;

/** At most 15 digits, as in the `:appId` of the routes and in the name of the key file. */
export const githubAppIdSchema = z.number().int().positive().max(999_999_999_999_999);
/** The `:appId` of the App routes. */
export const githubAppParamSchema = z.object({ appId: z.string().regex(/^[1-9]\d{0,14}$/) });

/** `PUT /github/login`: save the login of a folder or of a GitHub App, or choose the login of one setting. */
export const setGithubLoginSchema = z.union([
  z.object({ configDir: z.string().trim().min(1).max(4096) }).strict(),
  /** The same App again replaces its key. No answer holds the key. */
  z.object({ appId: githubAppIdSchema, privateKey: z.string().min(1).max(16_384) }).strict(),
  /** A null `loginId` is the host login. An App needs a `level`, and `custom` needs `permissions`. */
  z.object({
    setting: githubLoginSettingSchema,
    loginId: githubLoginIdSchema.nullable(),
    level: githubAppLevelSchema.optional(),
    permissions: githubAppPermissionsSchema.optional(),
  }).strict(),
]);
export type SetGithubLoginInput = z.infer<typeof setGithubLoginSchema>;

export const githubLoginSchema = z.object({
  id: githubLoginIdSchema,
  account: z.object({ login: z.string(), id: z.number().int().positive() }),
  /** The login's folder. Omitted on a remote cockpit without `settingsAdmin`. */
  configDir: z.string().optional(),
  /** Set for a GitHub App. */
  appId: githubAppIdSchema.optional(),
  /** The App's private key is not on this host. Adding the App again repairs it. */
  keyMissing: z.boolean().optional(),
});
export type GithubLoginEntry = z.infer<typeof githubLoginSchema>;

/** The login of one setting. A GitHub App also has its level and permissions. */
export const githubLoginChoiceSchema = githubLoginSchema.extend({
  level: githubAppLevelSchema.optional(),
  /** The permissions that the level asks for. */
  permissions: githubAppPermissionsSchema.optional(),
  /** The permissions of the level that GitHub no longer gives this App. */
  missing: githubAppPermissionsSchema.optional(),
});
export type GithubLoginChoiceEntry = z.infer<typeof githubLoginChoiceSchema>;

/** A setting that names a login Squawk cannot use. It does not mean the host login: launches and actions stop until the user chooses again. */
export const githubLoginUnusableSchema = z.object({
  /** The name that the setting holds. A saved login can have it too. */
  id: githubLoginIdSchema,
  /** Why, as the end of a sentence. */
  unusable: z.string(),
});
export type GithubLoginUnusable = z.infer<typeof githubLoginUnusableSchema>;

export const githubLoginResponseSchema = z.object({
  /** The project's Cockpit login; null for the host login. */
  cockpit: z.union([githubLoginUnusableSchema, githubLoginChoiceSchema]).nullable(),
  /** The project's Agents login; null for the host login. */
  agents: z.union([githubLoginUnusableSchema, githubLoginChoiceSchema]).nullable(),
  logins: z.array(githubLoginSchema),
  /** Apps whose key is on this host without a login. Omitted when there are none, and without `settingsAdmin`. */
  unfinishedApps: z.array(z.object({ appId: githubAppIdSchema })).optional(),
});
export type GithubLoginResponse = z.infer<typeof githubLoginResponseSchema>;

/** `GET /github/login/apps/:appId/permissions`: what the App may do in this project's repository. */
export const githubAppPermissionsResponseSchema = z.object({ permissions: githubAppPermissionsSchema });
export type GithubAppPermissionsResponse = z.infer<typeof githubAppPermissionsResponseSchema>;

/** The most that a new App may do. A project then chooses a level of its own. */
export const githubAppRegistrationLevelSchema = githubAppLevelSchema.exclude(['custom']);
export type GithubAppRegistrationLevel = z.infer<typeof githubAppRegistrationLevelSchema>;

/** The longest name that GitHub takes for an App. */
export const GITHUB_APP_NAME_MAX = 34;

/** `POST /github/login/app-registrations`: begin a new App. Without `organization`, it belongs to the user who creates it. */
export const startGithubAppSchema = z.object({
  name: z.string().trim().min(1).max(GITHUB_APP_NAME_MAX),
  organization: z.string().regex(/^[A-Za-z0-9_-]{1,39}$/).optional(),
  level: githubAppRegistrationLevelSchema,
}).strict();
export type StartGithubAppInput = z.infer<typeof startGithubAppSchema>;

/** The form that the browser posts to GitHub. The page adds its own address to the manifest as `redirect_url`. */
export const startGithubAppResponseSchema = z.object({ action: z.string(), manifest: z.record(z.string(), z.unknown()) });
export type StartGithubAppResponse = z.infer<typeof startGithubAppResponseSchema>;

/** `GET /github/login/app-registrations`: whose repository the new App is for. */
export const githubAppOwnerResponseSchema = z.object({
  owner: z.string(),
  /** `owner/repo` */
  repository: z.string(),
  /** Omitted when GitHub did not say. */
  ownerType: z.enum(['user', 'organization']).optional(),
});
export type GithubAppOwnerResponse = z.infer<typeof githubAppOwnerResponseSchema>;

/** `POST /github/login/app-registrations/finish`: what GitHub sent back. The code gives the private key once. */
export const finishGithubAppRegistrationSchema = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  state: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
}).strict();
export type FinishGithubAppRegistrationInput = z.infer<typeof finishGithubAppRegistrationSchema>;

export const finishGithubAppRegistrationResponseSchema = z.object({
  appId: githubAppIdSchema,
  /** The account of the App, such as `acme[bot]`. */
  login: z.string(),
  /** The account that owns the App. Omitted when GitHub did not say. */
  owner: z.string().optional(),
  /** `owner/repo` of the project. */
  repository: z.string(),
});
export type FinishGithubAppRegistrationResponse = z.infer<typeof finishGithubAppRegistrationResponseSchema>;

/** The shell command that puts a login in a folder. Without `--insecure-storage` gh writes the token to the keyring that every folder shares. */
export function githubLoginCommand(folder: string): string {
  const home = folder.startsWith('~/') ? '~/' : '';
  const rest = folder.slice(home.length);
  const quoted = rest === '' || /^[\w./@:+-]+$/.test(rest) ? rest : `'${rest.replaceAll("'", String.raw`'\''`)}'`;
  return `GH_TOKEN= GITHUB_TOKEN= GH_CONFIG_DIR=${home}${quoted} gh auth login --insecure-storage`;
}
