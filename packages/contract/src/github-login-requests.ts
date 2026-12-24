import { z } from 'zod';

export const githubLoginSettingsSchema = z.object({
  configDir: z.string().min(1).max(4096).optional(),
  loginId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  clear: z.boolean().optional(),
}).strict();
export type GithubLoginSettings = z.infer<typeof githubLoginSettingsSchema>;
