import { MULTI_PROVIDER_PREFIXES, type RunnerEnv } from '@hearsay-tools/squawk/plugin';
export const PI_ENV = { allowPrefixes: ['PI_', ...MULTI_PROVIDER_PREFIXES], providerKeyFiles: [{ path: 'models.json', format: 'jsonc', collection: ['providers'], fields: ['apiKey'] }] } as const satisfies RunnerEnv;
