/**
 * The failures of `hsq plugins inspect`, `install`, `update` and `remove` (spec
 * 2026-12-25-plugin-marketplace § CLI). A program reads the code from `--json`, so a code is a
 * contract: the cockpit's management routes parse it from the child process.
 */
export const PLUGIN_ERROR_CODES = [
  /** The command line is wrong. */
  'usage',
  /** A command that changes plugins ran inside a Squawk task. */
  'task-context',
  /** The Squawk home has the layout from before installed plugins. */
  'legacy-home',
  /** The source text has no supported form. */
  'source-invalid',
  /** The source has a supported form, but git, npm or the file system did not give the package. */
  'fetch-failed',
  /** The package breaks a rule of plugin packages, or is another package than the installed one. */
  'package-refused',
  /** `engines.squawk` does not accept this Squawk. */
  'engine-mismatch',
  /** The package name gives no valid id, and `--name` is absent. */
  'id-required',
  /** A bundled, installed or manual plugin has the id. */
  'id-taken',
  'not-installed',
  /** The package is not the one that `--expect-digest` names. */
  'digest-mismatch',
  /** Nobody can answer the trust question, and `--yes` is absent. */
  'trust-required',
  /** The operator did not trust the package. */
  'declined',
  /** Another command holds the plugin lock. */
  'locked',
  /** `plugins.json` is damaged. */
  'manifest-invalid',
  /** A running Squawk process uses the release that the command must replace. */
  'release-in-use',
  'failed',
] as const;
export type PluginErrorCode = typeof PLUGIN_ERROR_CODES[number];

/** A refusal or failure of a plugin command, with its code. */
export class PluginCommandError extends Error {
  constructor(message: string, readonly code: PluginErrorCode) {
    super(message);
    this.name = 'PluginCommandError';
  }

  /** The exit status the CLI returns. 2: trust needs a terminal or --yes. */
  get exitCode(): 1 | 2 {
    return this.code === 'trust-required' ? 2 : 1;
  }
}

/** What a caller reports for any error of a plugin command. */
export function pluginFailure(error: unknown): { readonly code: PluginErrorCode; readonly message: string; readonly exitCode: 1 | 2 } {
  if (error instanceof PluginCommandError) return { code: error.code, message: error.message, exitCode: error.exitCode };
  return { code: 'failed', message: error instanceof Error ? error.message : String(error), exitCode: 1 };
}
