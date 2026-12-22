# Define the core by a layer map

Squawk is to have a small core, with every other feature built as a plugin. This record defines
the core and the rules that keep it small (hearsay-tools/squawk#3706). It moves no code.

## Decision

`packages/cezar/src/lint/layers.json`, the **layer map**, is the source of truth for what the
core is. It puts every non-test source file under `packages/cezar/src` in one layer:

| Layer | What it holds |
| --- | --- |
| `core` | The run engine and what every task needs: runs, workflows, the wait engine, the agent tools `squawk_ask`, `squawk_done` and `squawk_wait`, home and workspace state, git, worktrees and autosave, paths, launch config and the notes folder of each task |
| `runner` | Each runner's folder `runners/<id>/`: its definition, adapter and data ([ADR 0067](0067-register-each-runner-as-one-definition.md)) |
| `feature:<name>` | One feature that the core could run without: workers, GitHub, Preview, Activity, automations, skills and the others the map names |
| `shell` | The process and transport around the core: the HTTP server, CLI entry and dispatch, and `serve` |
| `tooling` | The repository's own lint rules |

The layers stay inside one package (`packages/cezar/src/lint/layers.json`). The
[spec](../../.ai/specs/2026-11-16-core-layer-map.md) explains the paths and the owner's
layer calls.

`cez/layer-import` holds two import rules:

- A `core` file imports no `feature:<name>` file. Type-only imports count: a type still ties the
  two layers.
- A `core` file imports no `runner` file. The core builds runners through the registry
  (`core/runner-registry.ts`), which boot fills by loading each runner folder's plugin entry
  (spec 2026-11-18-runner-definitions; spec 2026-11-24-plugin-loader-and-runner-kit § 5).

A source file with no layer fails `npm run lint`, so each new file gets a deliberate place.
[ADR 0079](0079-enforce-the-core-layer-without-exceptions.md) amends this decision:
step 5 of the [plugin plan](../../.ai/specs/2026-11-18-plugin-core-roadmap.md) removed the
last allowed imports. Both rules apply without exceptions, starting with the first import.

Three rules bind the later steps:

1. **Built-in features use the same API as outside plugins.** A feature that ships with Squawk
   gets no private hook into the core. When a feature needs something from the core, the API
   gains it for every plugin.
2. **Zero config and no extra dependencies stay for core and built-in plugins.** Core and built-in
   plugins ship enabled or discover what is present with no required configuration, system library,
   native dependency, external service, or feature-specific runtime dependency, as
   [AGENTS.md § Zero config](../../AGENTS.md#zero-config) and [VISION.md](../../VISION.md) say.
   Anything that requires configuration to work or extra dependencies — including first-party
   features — ships as an external plugin installed outside `@hearsay-tools/squawk`; a missing
   config or broken plugin still degrades or skips cleanly instead of failing boot.
   (Amended 2026-12-03 by owner decision. The rule first applied zero config to every plugin.)
3. **The API promise starts when Squawk installs plugin packages from npm or git.** Until then,
   the plugin API and the runner kit (`@hearsay-tools/squawk/plugin` and its subpaths) are
   unstable: they can change in any release, under the repository's no-compatibility rule. This
   holds for the host-folder loader too, although it runs code from outside this repository.
   (Amended 2026-11-24 by owner decision 1 of the
   [plugin loader spec](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-11-24-plugin-loader-and-runner-kit.md);
   [ADR 0070](0070-load-host-folder-plugins-and-export-the-runner-kit.md) records the loader.
   The rule first started the promise when a loader ran outside code.)
   (Amended 2026-12-22 by [ADR 0087](0087-installable-plugins.md): Squawk installs plugin packages from npm
   and git, so the promise has started. It covers the entries that ADR 0087 names as stable. The other
   entries, the runner kit's subpaths included, stay unstable.)

## Consequences

- A change that adds a core-to-feature import fails lint. It moves the shared code into core, or
  inverts the dependency: the core declares a slot, and the feature fills it.
- Bundled features register through the plugin API. The run engine no longer needs
  private Preview or Activity wiring in `workflows/run/compose.ts`.
- Rules between two features, rules for `shell` files and layers for the other three packages
  are not part of this record. Follow-up issues add them.
- The map is data. Moving a file to another layer is a reviewed one-line change, not a rename.
