import type { RunnerEnv } from '@hearsay-tools/squawk/plugin';
export const CODEX_ENV = { allowPrefixes: ['OPENAI_', 'CODEX_', 'AZURE_OPENAI_'], providerKeyFiles: [{ path: 'config.toml', format: 'toml', collection: ['model_providers'], fields: ['env_key'] }] } as const satisfies RunnerEnv;
