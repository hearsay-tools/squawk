# Enforce the core layer without exceptions

## Context

[ADR 0065](0065-define-the-core-by-a-layer-map.md) allowed 145 existing pairs
of files while the core shed dependencies. After task supervision, 17 remained.
The [last epic of step 5](../../.ai/specs/2026-12-12-empty-layer-baseline.md)
(hearsay-tools/squawk#5014) resolved them by asking two questions: can a task
run safely without this code, and who should supply it?

## Decision

1. **Preview is optional (5 imports).** `features/preview/` registers its
   tools, launch part, capability, server hooks, sockets and pre-removal release
   through `SquawkPluginApi`. One host serves all projects. The browser and dev
   server code stay separate within the plugin so they can split later. With
   Preview installed, unset or `1` enables it; `HSQ_PREVIEW` takes precedence
   over `CEZ_PREVIEW`. Off or absent means no controls, tools or session address.
   Waiting does not release Preview. A settled execution end closes the browser
   and stops only servers Squawk started. A user can reopen Preview while the
   checkout remains. Removal waits for cleanup separately.
2. **Activity is optional (2).** `features/activity/` projects redacted
   `run.event` notifications from each served store, not a feed passed to the
   run engine. It registers its capability, store hook, HTTP route and workspace
   and project topics. It does not replay on restart or poll cold projects.
   Without it, both Activity URLs show Not Found and task Overview still works.
3. **Autosave is core (4).** Losing uncommitted changes is not an optional
   failure mode. Keep `autosave-*` in every install, with the same commit, ref,
   recovery and cleanup behavior. This is not a new plugin hook.
4. **Agent configuration splits at launch (2).** Launch must resolve models
   and seed the checkout without the Settings editor. Keep `models.ts`, `seed.ts`,
   `catalog.ts`, `read.ts`, `jsonc.ts` and `model-settings/shared.ts` in core
   under `agent-config/`. Editing, validation and the Settings service stay in
   `feature:agent-config`. Both sides read the same files.
5. **Runner installation belongs behind the shell (2).** `home-migration.ts`
   supplies launcher, PATH, manifest and package operations from `managed-install/`.
   Core `home/migrate.ts` still owns the synchronous migration and commit order.
6. **Server installation belongs behind the shell (2).** The same adapter
   supplies `home/migration-boot.ts` with installed-server detection. Only a
   completed, non-dry-run install on a supported platform requires group
   migration. The engine keeps lock order, staging and rollback policy.

## Consequences

`cez/layer-import` rejects every direct core import of a feature or runner in
its static scope, including type-only and repeated imports. There is no list
of allowances to edit. Change the dependency or review the classification in
[the map](../../packages/cezar/src/lint/layers.json). The independent
`cez/bundled-feature-import` rule also keeps outside production files and
shared testkits out of bundled folders, including imports from shell files.
Neither rule proves runtime independence. Keep the absent-folder browser tests,
launch and saved-data parity checks, and live Preview evidence alongside the
[structural check](../../.ai/specs/2026-12-12-empty-layer-baseline.md#structural-check).

No saved data moves. These decisions do not make all feature layers plugins,
move cockpit views or stabilize the plugin API. The [roadmap](../../.ai/specs/2026-11-18-plugin-core-roadmap.md#step-5-move-features-out)
records the remaining paths and the measured cost of each move.
