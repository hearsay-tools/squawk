# Ship the build, the package check and the test cockpit for plugin authors

The first plugin outside this repository, Webhooks, had its own copies of four things: the build of its
screens with the cockpit theme, a check of its package, a run of its tests with another Squawk, and a
cockpit for browser tests (hearsay-tools/squawk#5830). The next plugin needs the same code. A copy
of the theme or of the list of cockpit modules goes stale without a failure.

## Decision

**Squawk ships the tooling, in the package that a plugin author already has.** `hsq plugins build`,
`check` and `compat` are commands, and `startPluginTestCockpit` is in the stable entry
`@hearsay-tools/squawk/plugin/test`. [`docs/plugins.md`](../plugins.md#build-check-and-test-a-plugin-package)
lists what is stable.

**A plugin author brings the build tools.** esbuild, Tailwind and TypeScript come from the plugin's own
development dependencies. A user of Squawk installs none of them.

**There is one compiler, one theme and one list of cockpit modules.** Squawk's bundled screens and a
plugin's screens use the same functions. The Squawk build cuts the theme from the cockpit's styles. The
cockpit's import map and the list in the Reports package must stay separate, and a test compares them
with the list.

**`check` and `install` use the same function for the npm package.** So they agree on a package that npm
publishes. An install of a folder copies every file, so it also refuses a symlink that npm leaves out. The
test cockpit packs the plugin first, and so tests what a user gets.

**The author commands also run inside a Squawk task; `install`, `update` and `remove` still do not.** The
author commands load no plugin and use no Squawk home. The test cockpit installs a plugin and runs its
code, also when an agent starts it. That is acceptable for one reason: it never uses the real home. It
makes a new home, has no option for another one, and passes only `PATH` of the caller to the cockpit. A
test proves that the caller's homes, task and session credentials do not reach it.

## Consequences

- A plugin is built with the theme of the Squawk in its `node_modules`.
- `compat` needs the test cockpit in the other Squawk, if the plugin's tests use it. An older Squawk does
  not have it.
- The names in these commands follow semver. A release can add a rule to `check`.
