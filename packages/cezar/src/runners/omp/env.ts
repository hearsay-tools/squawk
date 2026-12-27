import { type RunnerEnv, MULTI_PROVIDER_PREFIXES } from '@hearsay-tools/squawk/plugin';
export const OMP_ENV = { allowPrefixes: ['OMP_', 'PI_', ...MULTI_PROVIDER_PREFIXES], providerKeyFiles: [{ path: 'models.yml', format: 'yaml', collection: ['providers'], fields: ['apiKey'] }] } as const satisfies RunnerEnv;
