import type { RunnerLoginStatus } from '@hearsay-tools/squawk/plugin';

const hasKey = (env: NodeJS.ProcessEnv) => !!(env.DEVIN_API_KEY || env.DEVIN_AUTH_TOKEN);

export const devinLogin: RunnerLoginStatus = {
  requiresAccountHome: env => !hasKey(env),
  parse(result) {
    if (result.exitCode !== 0) return null;
    const text = `${result.stdout}\n${result.stderr}`;
    if (/^Logged in\b/m.test(text)) return 'connected';
    if (/^Not logged in\b/m.test(text)) return 'disconnected';
    return null;
  },
  async inspect(result, env) {
    if (result.exitCode !== 0) return null;
    if (hasKey(env)) return 'connected';
    return this.parse(result);
  },
  hint(env, status) {
    if (status === 'connected' && hasKey(env)) {
      return `Uses ${env.DEVIN_API_KEY ? 'DEVIN_API_KEY' : 'DEVIN_AUTH_TOKEN'} from the Squawk host environment.`;
    }
    return status === 'connected'
      ? 'Uses your stored Devin CLI login.'
      : 'Run `devin auth login` or set DEVIN_API_KEY on the Squawk host.';
  },
};
