/** Product settings accept the new name immediately, including an explicitly empty value.
 * HOME is special: resolution uses the two home accessors below, never ordinary fallback.
 * Generated child names remain controller-owned; reading a setting grants no child authority.
 */
export function productEnv(suffix: string, env: NodeJS.ProcessEnv = process.env, caseInsensitive = false): string | undefined {
  const read = (name: string) => {
    if (!caseInsensitive || env[name] !== undefined) return env[name];
    return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
  };
  return read(`HSQ_${suffix}`) ?? read(`CEZ_${suffix}`);
}

/** The migration source always selects the legacy locator alone. */
export function legacyHomeEnv(env: NodeJS.ProcessEnv): string | undefined { return env.CEZ_HOME; }

/** Split layout handles empty locators and the legacy-default exception itself. */
export function preferredHomeEnv(env: NodeJS.ProcessEnv): string | undefined { return env.HSQ_HOME; }

/** Collect independently of reads: include shadowed, empty and no-longer-read names, never values. */
export function legacyEnvNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter(name => name.startsWith('CEZ_') && env[name] !== undefined).sort();
}

/** Controller-generated entries keep legacy children working during the rename window.
 * Both names carry the exact value, including intentional clears. */
export function productEnvEntries(suffix: string, value: string): Record<string, string> {
  return { [`HSQ_${suffix}`]: value, [`CEZ_${suffix}`]: value };
}

/** Hosted mode fails closed across old service files and inherited preferred names.
 * Neither an empty value nor 0 may disable a hosted-mode pin under the other prefix. */
export function remoteEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HSQ_REMOTE === '1' || env.CEZ_REMOTE === '1';
}

/** Task-context guards fail closed: an empty `HSQ_TASK_ID` never masks a live `CEZ_TASK_ID`. */
export function inTaskContext(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.HSQ_TASK_ID?.trim() || env.CEZ_TASK_ID?.trim());
}

/** Fail-closed presence check: an empty `HSQ_*` never masks a non-empty `CEZ_*`. */
export function hasNonEmptyProductEnv(suffix: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env[`HSQ_${suffix}`]?.trim() || env[`CEZ_${suffix}`]?.trim());
}

/** Distinct non-empty values for a secret env var across both `HSQ_*` and `CEZ_*` prefixes. */
export function productEnvValues(suffix: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  for (const raw of [env[`HSQ_${suffix}`], env[`CEZ_${suffix}`]]) {
    if (raw) values.add(raw);
  }
  return [...values];
}
