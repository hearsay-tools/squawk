/**
 * The bundled multi-host feature (`packages/cezar/src/features/hosts/`, spec
 * `.ai/specs/2026-11-30-multi-host-cockpit.md`, hearsay-tools/squawk#4537): registers `hsq host`
 * and workspace-scoped `/api/v1/hosts*` routes solely through `SquawkPluginApi`. Nothing outside
 * this folder imports it.
 */
import type {
  CliCommandDefinition,
  HttpBundleRouteDefinition,
  SquawkPluginApi,
} from '../../plugin/index.ts';
import { createHostsRoutes } from './routes.ts';

/** `hsq host`: operator CLI for `<config>/hosts.json`. */
export const hostCliCommand: CliCommandDefinition = {
  name: 'host',
  usage: [
    '  cez host add <ssh-alias> [--id <id>] [--label <text>] [--port <n>]  add a remote host',
    '  cez host list [--json]                   list saved remote hosts',
    '  cez host remove <id>                     remove a saved remote host',
  ],
  parseMode: 'subcommand',
  homeMode: 'conditional',
  runtimeMode: 'none',
  load: async (home) => async (argv, env) =>
    (await import('./cli.ts')).runHostCommand(argv, env, { home: () => home(env) }),
};

/** `hsq host-server`: remote-side lifecycle and runtime installer for a managed host server. */
export const hostServerCliCommand: CliCommandDefinition = {
  name: 'host-server',
  usage: [
    '  cez host-server ensure|status|stop|resume --json  manage a remote hosted Squawk server',
  ],
  parseMode: 'subcommand',
  homeMode: 'conditional',
  runtimeMode: 'none',
  load: async (home) => async (argv, env) =>
    (await import('./host-server-cli.ts')).runHostServerCommand(argv, env, { home: () => home(env) }),
};

/** Workspace-scoped `/api/v1/hosts` and `/api/v1/hosts/:id` HTTP route bundle. */
export const hostsHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'hosts',
  scope: 'workspace',
  createRoutes: (context) => {
    if (!context.server) {
      throw new Error('HTTP routes: hosts bundle requires server plugin context.');
    }
    return createHostsRoutes({
      home: context.home,
      capabilities: context.server.capabilities,
    });
  },
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCliCommand(hostCliCommand);
  api.registerCliCommand(hostServerCliCommand);
  api.registerHttpRoute(hostsHttpRoute);
}
