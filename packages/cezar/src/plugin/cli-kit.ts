/**
 * Helpers for a plugin command, `@hearsay-tools/squawk/plugin/cli`: the address, request, error and
 * exit-code rules of `hsq task`, so a plugin's command finds the same cockpit and fails the same way.
 * It loads no HTTP server and no run store.
 *
 * Two addresses exist inside a task. `resolveCockpit` finds the cockpit, as an operator does. Call
 * `resolveSessionCockpit` when `hasTaskSessionCredential()` is true for a command that the cockpit
 * must refuse to a task: it reaches the private session address, which knows that a task asks.
 */
export { EXIT } from '../task-cli/cli.ts';
export { resolveCockpit, type DiscoverOptions } from '../task-cli/discovery.ts';
export {
  hasTaskSessionCredential,
  invalidResponse,
  refuse,
  request,
  resolveSessionCockpit,
  TaskCliError,
  type Cockpit,
  type HttpResult,
} from '../task-cli/http.ts';
export { resolveTaskId, workerParent } from '../task-cli/operations.ts';
