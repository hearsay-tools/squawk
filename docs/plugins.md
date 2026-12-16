# Plugins

A plugin adds a runner, an agent tool, a wait kind, a workflow step kind, a CLI command, an HTTP
route or Hono route bundle, a server lifecycle hook, a `/api/v1/health` capability, a launch part,
a cockpit item, a run removal slot, a run-lifecycle listener or a git forge to Squawk. Squawk loads plugins from one folder on the
host: `<config>/plugins/` (see the [platform roots](migration.md#home-directories); with
`HSQ_HOME` set, `$HSQ_HOME/config/plugins/`). Nothing needs to be configured: a folder that is
not there loads nothing.

[ADR 0070](adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md) records the loader and
runner kit design; [ADR 0071](adr/0071-keep-runner-folders-self-contained.md) records the
self-contained runner folder rules; [ADR 0072](adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md)
records the launch slot and bundled feature plugins; [ADR 0073](adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md)
records the server slots (`registerHttpRoute` bundles, `registerServerHook`, `registerCapability`),
typed client composition, and `automations` as a bundled feature;
[ADR 0074](adr/0074-put-the-git-forge-behind-the-plugin-api.md) records the forge registry
(`registerForge`) and GitHub as a bundled forge;
[ADR 0075](adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md) records
the core task file store, live WebSocket topics (`registerLiveTopic`), and bundled `reports` and
`webhooks`;
[ADR 0078](adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md) records task
supervision over `/runs*`, the shared `task_*` / `squawk_*` tool surfaces, and bundled `workers`
and `conversations`; and
[ADR 0081](adr/0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md) records how
plugins share the running contract.

## Trust: a plugin runs as Squawk

> **Warning.** A plugin runs inside the Squawk process, with all of Squawk's permissions and
> logins. It can read every file Squawk can read, start any process, and use every agent account
> and token Squawk holds. Put only code you trust in `<config>/plugins/`, as you would when you
> install Squawk itself.

- Squawk loads no plugin from a project or a repository, only from the host folder.
- The cockpit has no page and the API has no route to install, remove, enable or disable a
  plugin. This holds on a local cockpit and on a hosted one (`HSQ_REMOTE=1`). To add or remove
  a plugin, change the folder on the host and restart `hsq`.

## The plugin API is unstable

The plugin API and the runner and feature kits (`@hearsay-tools/squawk/plugin` and its subpaths) can change in
any release. They become a stable promise when Squawk installs plugin packages from npm or git
([ADR 0065](adr/0065-define-the-core-by-a-layer-map.md), rule 3). Check your plugins after each
upgrade.

## Write a plugin

A plugin is one folder in `<config>/plugins/`. The folder name is the plugin name. Its entry is
plain JavaScript: `index.mjs`, or `index.js` (Squawk tries them in that order). The entry
default-exports a setup function that receives the API object:

```js
// <config>/plugins/hello/index.mjs
export default function setup(api) {
  api.registerCliCommand({
    name: 'hello',
    usage: ['hsq hello'],
    parseMode: 'subcommand',
    homeMode: 'none',
    runtimeMode: 'none',
    // Returns the command: it receives the arguments after the name and returns the exit code.
    load: async () => async (argv) => {
      console.log('hello', ...argv);
      return 0;
    },
  });
}
```

The fields of each registration are in the types that `@hearsay-tools/squawk/plugin` exports
(`packages/cezar/src/plugin/index.ts`). The API object has `registerRunner`,
`registerAgentTool`, `registerWaitKind`, `registerStepKind`, `registerCliCommand`,
`registerHttpRoute`, `registerLiveTopic`, `registerServerHook`, `registerCapability`,
`registerCockpitScreen`, `registerCockpitNavigation`, `registerCockpitTaskLine`, `registerForge`, `registerRemovalSlots`, `registerLaunchPart`, `registerCompletionObligation`,
`registerTaskSpawnGate`, `registerActivityRequestReader`, `registerSessionRoute`,
`registerFamilyReconcileParticipant` and `onRunLifecycle`. The setup function may be `async`.

A server plugin imports Squawk code only from `@hearsay-tools/squawk/plugin` and these subpaths:
`/feature`, `/contract/<module>`, `/contract` (types only), `/runtime`, `/model-settings`,
`/managed-cli`, `/pi-rpc` and `/acp`. Squawk maps them to
its own running copy, so a plugin needs no installed copy of Squawk. Any other `@hearsay-tools/squawk` import
fails. `packages/cezar/src/plugin/__fixtures__/external-runner/` is a complete runner plugin in
plain JavaScript.

### Browser screens

For `registerCockpitScreen`, bundle all screen-local code into one browser ESM file
(`screen.mjs`) with a default React component export. Squawk serves only the entry
and optional stylesheet, not sibling modules or split chunks. Leave only `react`,
`react/jsx-runtime`, `react-router` and `@hearsay-tools/squawk/cockpit-kit` external.
The cockpit import map supplies those modules at runtime.

Serve the cockpit and its screen assets from the same origin. If you deploy the
cockpit separately, proxy `/api` through the cockpit origin and leave the API
base unset. A cross-origin API base cannot supply authenticated screen modules
through the browser's native `import()` loader.

To type-check a screen against the kit, install `react@19`, `@types/react@19` and
`react-router@7` as development dependencies in the screen project. The CLI does
not require these packages from users who install it.

### Outside runners

A runner plugin folder is self-contained and needs no `npm install` or `node_modules` folder:

- **Allowed imports.** Runner code may import only `node:*` built-ins, files inside its own
  plugin folder, and `@hearsay-tools/squawk/plugin` (plus its subpaths). `@hearsay-tools/squawk/plugin`
  re-exports `z` from `zod` so runners validate schemas without installing `zod`.
- **Runner-owned scripts.** Any script that the agent CLI itself loads (such as an extension or
  plugin) lives inside the runner's own folder and resolves through
  `new URL('./…', import.meta.url)`. For bundled runners, `packages/cezar/scripts/copy-runner-assets.mjs`
  copies every non-test `.mjs` asset from `src/runners/<id>/` to `dist/runners/<id>/` during
  `postbuild`, and `check:pack` verifies they ship in the tarball.
- **Tool client in agent processes (`HSQ_TOOL_CLIENT`).** Squawk's in-process import hook does
  not run inside a spawned agent CLI process. When a session asks for Squawk tools,
  `CiToolController.provision()` sets `HSQ_TOOL_CLIENT` (with `CEZ_TOOL_CLIENT` fallback) in the
  session environment to the `file:` URL of the running Squawk copy's tool client
  (`dist/ci-wait/client.js`, or `src/ci-wait/client.ts` under source). Out-of-process extensions
  import the client from that URL instead of a relative path into Squawk.
- **Dry-run mocks (`nativeMockPath`).** `@hearsay-tools/squawk/plugin/runtime` exports
  `nativeMockPath(mock)`. It resolves `RunnerMock.script` against the running Squawk
  installation's `scripts/` folder and throws an error naming the script when the installation does
  not ship it.
- **Bundled parity.** All six bundled runners (`claude`, `codex`, `opencode`, `pi`, `omp` and
  `antigravity`) follow these rules and load unchanged when their built `dist/runners/<id>/`
  folders are copied into `<config>/plugins/` with no `node_modules` ancestor
  (`packages/cezar/test/e2e/runner-copy-out.test.ts`).

### Outside forges

A forge plugin lets Squawk open and follow pull requests on a host that the bundled GitHub forge
does not serve, such as a self-hosted Forgejo or Gitea. `registerForge` takes one definition
object for every project on that forge; the types are `ForgeDefinition` and its members in
`@hearsay-tools/squawk/plugin`.

- **Matching.** A project's forge is the first definition whose `matchRemote({ host, owner, repo })`
  returns `true` for the project's `origin` remote. The bundled GitHub forge (`github.com` only)
  asks first, then host plugins by folder name. `matchRemote` is synchronous; a throw counts as
  no match.
- **Required members.** `id`, `label`, `matchRemote`, `parsePullRequestUrl`, `pullRequestUrl`,
  `readPullRequest`, `mergedPullRequests` and `open({ repoRoot, remote })`. `open` returns the
  project client: `detect`, `webUrl`, `createPullRequest` and `pullRequestComments`. With these
  Squawk opens a draft PR (it pushes the branch itself, then calls `createPullRequest`), shows PR
  links, state and comments, archives a task family on merge, and serves `squawk_wait` with
  `until: "merge"`.
- **Optional members.** Every other member adds one ability, such as `readChecks` for
  `until: "checks"`, `readLifecycle` / `readFeedback` for Standing PR Watch (`watch`), or `mergePR` / `enqueuePR` / `enableAutoMerge` for merge actions.
  Without it, a read route answers `{ available: false, reason }`, the merge route answers
  HTTP 409 with `{ error }`, auto-merge blocks with "forge `<id>` cannot merge pull
  requests", and the wait is refused with `unsupported_host`.
- **PR URLs.** Squawk accepts `https://<host>/<owner>/<repo>/pull/N` and `/pulls/N`.
- **Errors.** Throw `ForgeRateLimitedError` for a rate limit (pollers pause) and `PrWaitError` to
  choose a PR wait error code. Any other error from a PR wait read is a retried `command_failed`.

`packages/cezar/src/plugin/__fixtures__/external-forge/` is a complete forge plugin in plain
JavaScript. It implements the required members plus `prMergeState` and `mergePR` for merge cards.

## Cockpit items

To add a project link and a line in a task's Workflow section, save this example as
`<config>/plugins/notes/index.mjs` and restart Squawk:

```js
export default function setup(api) {
  const target = { kind: 'route', path: '/api/v1/notes' }
  api.registerHttpRoute({
    id: 'notes', method: 'GET', path: target.path,
    handle: () => new Response('Project notes'),
  })
  api.registerCockpitNavigation({
    id: 'notes', scope: 'project', label: 'Notes', icon: 'file-text', order: 75, target,
  })
  api.registerCockpitTaskLine({
    id: 'notes-line',
    render: run => ({ text: `Task status: ${run.status}`, link: { label: 'Notes', target } }),
  })
}
```

The Notes link appears between Workflows and Reports, in the command palette and under More
on phones. A `workspace` link belongs to the workspace rather than the selected project.
Lower orders come first. IDs break ties. Use `activity`, `zap` or `file-text` for a shipped
icon. An unknown name gets a generic icon. `mobile` defaults to `more`; `secondary` selects
the group after the divider. The phone shows at most five `tab` links plus More. Page tabs
take priority over handler tabs. Extra tabs appear under More.

Use a unique ID for each item across both kinds. Start with a lowercase letter, then use
lowercase letters, digits, dots, underscores or hyphens, up to 80 characters. Do not claim
the same destination twice in one scope. The server rejects the whole setup on a conflict.
Navigation labels can contain up to 80 characters. Keep navigation public: health exposes
the label and destination. An optional synchronous `enabled(env)` predicate can hide the link.

A `route` opens a new tab. Register the exact GET handler in the same setup. Use literal
segments under `/api/v1/` with letters, digits, underscores and hyphens. No URL parameters,
patterns or arbitrary URLs. If another route handles the GET first, the server omits the
navigation item or task line. A `page` target opens an existing cockpit page in place:
`/reports`, `/activity` or `/automations`. Task links can also open an automation log.
Registering a link does not add a page to the cockpit.

`render(run, env)` runs synchronously on the server. It receives the task ID, status and
optional `automationId`. Return `null` to omit the line or `{ text, link? }` to show it.
Use plain text, at most 240 characters including the space before the link and its label.
If a provider throws or returns an invalid line, other lines still appear. Removing the plugin
and restarting removes both items without editing any task. See [ADR 0082](adr/0082-cockpit-items.md).

## Feature routes and contract schemas

Use `@hearsay-tools/squawk/plugin/feature` for routes and the shared `artifactIndex`.

- Create a router with `createWorkspaceRoutes()`, `createProjectRoutes()` or
  `createSessionRoutes()`. The kit never exports the `Hono` constructor.
- Type handlers with `RouteContext`, `ProjectRouteContext`, `SessionRouteContext` and `RouteNext`.
- Use `queryZodValidator`, `jsonZodValidator` and `paramZodValidator` for query strings, JSON
  bodies and route parameters. For your own schemas, import `z` from `@hearsay-tools/squawk/plugin`.

Import shared schemas and types from `@hearsay-tools/squawk/plugin/contract/<module>`. Use the
root `@hearsay-tools/squawk/plugin/contract` only for `import type`. Squawk resolves only
[allowlisted modules](../packages/cezar/src/plugin/contract-modules.ts) whose full set of runtime
exports ships in the running host. Neither entry needs a local `node_modules`. Do not import
Hono, Zod or the private contract package directly.

The contract entry is unstable. In roadmap step 6, each feature's own schemas leave the entry
when its cockpit view moves. See [ADR 0081](adr/0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md).

## Read published artifacts

This route uses the artifact schema to validate the response and return only three fields per file.

```js
// <config>/plugins/text-files/index.mjs
import { artifactIndex, createProjectRoutes } from '@hearsay-tools/squawk/plugin/feature';
import { publishedArtifactSchema } from '@hearsay-tools/squawk/plugin/contract/artifacts';

const textFiles = publishedArtifactSchema.pick({ id: true, runId: true, name: true }).strip().array();

export default function setup(api) {
  api.registerHttpRoute({
    kind: 'bundle', id: 'text-files', scope: 'project',
    createRoutes: () => createProjectRoutes().get('/text-files', async c => {
      const { store } = c.get('project');
      if (store.unavailable) return c.json({ error: store.unavailable.message }, 409);
      const files = await artifactIndex(store).list();
      return c.json(textFiles.parse(files.filter(file => file.name.endsWith('.txt'))));
    }),
  });
}
```

The index reconciles pending changes before returning snapshot metadata. The route works
without reports. For the reverse example, use a host without bundled reports. Copy the entire
built `dist/features/reports/` folder unchanged to `<config>/plugins/reports/`. Restart Squawk
and check that `hsq plugins --json` lists `reports` once with source `host`. Normal installs
already bundle reports. Do not load both copies. See [ADR 0080](adr/0080-share-the-artifact-index-through-the-feature-kit.md)
for the index boundary and downgrade procedure.

## Load order and failures

- The bundled runners load first, then bundled features in ASCII folder-name order, then
  host plugins in `<config>/plugins/` in ASCII folder-name order. Missing bundled features are
  valid; a present bundled feature that fails to import or register stops boot.
- Squawk applies a plugin's registrations only when its setup finishes with no error and no
  registration conflicts with an earlier one. Otherwise it applies none of them and skips the
  plugin. The cockpit still starts.
- For each skipped plugin, `hsq` writes one line to stderr:
  `[hsq] plugin "<name>" skipped: <error>`.
- A runner's stored settings (default runner, models, accounts, disabled providers) stay on disk
  while its plugin does not load, and act again once it loads.

## See what loaded

- `hsq plugins` lists each loaded plugin with what it registered, and each skipped plugin with
  its full error. `hsq plugins --json` prints the same report as JSON.
- `GET /api/v1/health` sends `plugins: { loaded, failed }`. A skipped plugin's `error` there is a
  short fixed text for the kind of failure; run `hsq plugins` on the host for the full error. A
  hosted cockpit sends no plugin paths.
- `hsq --help` loads runtime and lists core, bundled feature and host plugin commands.
  It skips host discovery quietly if home cannot be resolved, without preparing home.
  A plugin's command runs as `hsq <name>` like a built-in.
