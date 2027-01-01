/**
 * The one text of the notice for a user of the OMP runner that Squawk bundled before (ADR 0094): the
 * cockpit banner and `hsq serve` both print it. It knows only the number of projects.
 *
 * No import, so the browser loads no schema for it.
 */
export const OMP_PLUGIN_PACKAGE = '@hearsay-tools/squawk-plugin-omp';
/** The plugin is too large for npm, so it installs from Git. */
export const OMP_PLUGIN_SOURCE = 'git+https://github.com/hearsay-tools/squawk-plugin-omp.git';

/** `updatePlugin`: the id of an installed OMP plugin from before it took over the runner. */
export function savedOmpNotice(projects: number, updatePlugin?: string): string {
  const use = projects === 1 ? '1 project uses' : `${projects} projects use`;
  if (updatePlugin !== undefined) {
    return `The OMP runner is now in the OMP plugin. ${use} it, and your version of the plugin is too old to run it. `
      + `On the host, run \`hsq plugins update ${updatePlugin}\`, then restart Squawk.`;
  }
  return `OMP is now a plugin. ${use} it, and Squawk cannot run it without the plugin. `
    + `On the host, run \`hsq plugins install ${OMP_PLUGIN_SOURCE}\`, then restart Squawk. `
    + 'The plugin includes OMP for Linux x64 and Apple Silicon.';
}
