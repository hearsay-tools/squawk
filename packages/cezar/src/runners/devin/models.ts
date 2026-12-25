import type { RunnerModelData } from '@hearsay-tools/squawk/plugin';

export const DEVIN_MODELS: RunnerModelData = {
  catalogAtAdmission: false,
  suggested: [{ id: '', label: 'auto', desc: 'Use your Devin default model' }],
  known: [],
  retired: [],
  idMap: { nativeIdNamespace: 'devin' },
};
