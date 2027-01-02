/** Windows child environments may use a different spelling of the same key. */
export function productEnv(suffix: string, env: NodeJS.ProcessEnv = process.env, caseInsensitive = false): string | undefined {
  const name = `HSQ_${suffix}`;
  if (!caseInsensitive || env[name] !== undefined) return env[name];
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

export function preferredHomeEnv(env: NodeJS.ProcessEnv): string | undefined { return env.HSQ_HOME; }

/** Report even shadowed and empty settings, never their values. */
export function legacyEnvNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env).filter(name => /^CEZ_/i.test(name) && env[name] !== undefined).sort();
}

/** Refuse an ambiguous upgrade before loading plugins or writing to a different home. */
export function assertStartupEnv(env: NodeJS.ProcessEnv): void {
  if (env.CEZ_HOME && !env.HSQ_HOME?.trim()) {
    throw new Error('CEZ_HOME is no longer supported. Check the migration guide and set HSQ_HOME for a custom home or unset CEZ_HOME for the platform default.');
  }
  if (env.CEZ_REMOTE === '1' && env.HSQ_REMOTE !== '1') {
    throw new Error('Set HSQ_REMOTE=1 and remove CEZ_REMOTE before starting a hosted cockpit.');
  }
}

export function productEnvEntries(suffix: string, value: string): Record<string, string> {
  return { [`HSQ_${suffix}`]: value };
}

export function remoteEnvEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HSQ_REMOTE === '1';
}

export function inTaskContext(env: NodeJS.ProcessEnv = process.env): boolean {
  return hasNonEmptyProductEnv('TASK_ID', env);
}

export function hasNonEmptyProductEnv(suffix: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(productEnv(suffix, env)?.trim());
}

/** A launch decision, not an inherited setting. Strip shadow spellings too. */
export function consumeDevChannel(env: NodeJS.ProcessEnv, windows = process.platform === 'win32'): boolean {
  const key = 'HSQ_ENABLE_DEV_CHANNEL';
  const keys = Object.keys(env).filter(name => name.toUpperCase() === key);
  const enabled = keys.length === 1 && (windows || keys[0] === key) && env[keys[0]!] === '1';
  for (const name of keys) delete env[name];
  return enabled;
}
