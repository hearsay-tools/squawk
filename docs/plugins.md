# Plugins

This page is the reference for plugins. To write your first one, start with
[Write a Squawk plugin](plugin-guide.md).

A plugin adds [parts](#what-a-plugin-can-add) to Squawk, such as a page, a command, a runner or a git forge.
Nothing needs to be configured. A plugin comes to a host in one of two ways:

- **Installed package.** `hsq plugins install <source>` or **Settings → Plugins** fetches a built package,
  asks you to trust it and records it. See [Install, update and remove a plugin](#install-update-and-remove-a-plugin).
- **Host folder.** You put a folder in `<config>/plugins/` (see the
  [platform roots](migration.md#home-directories); with `HSQ_HOME` set,
  `$HSQ_HOME/config/plugins/`). See [Write a plugin](#write-a-plugin).

[Webhooks](https://github.com/hearsay-tools/squawk-plugin-webhooks) is an installed package: `hsq plugins install
@hearsay-tools/squawk-plugin-webhooks`, then restart Squawk. While a project has saved webhooks and
the plugin is not installed, the cockpit, `hsq serve` and `hsq webhook` say so. The saved webhooks
stay as they are, and Squawk sends nothing to them
([ADR 0088](adr/0088-unbundle-webhooks.md)).

[ADR 0070](adr/0070-load-host-folder-plugins-and-export-the-runner-kit.md) records the loader and
runner kit design; [ADR 0071](adr/0071-keep-runner-folders-self-contained.md) records the
self-contained runner folder rules; [ADR 0072](adr/0072-add-a-launch-slot-and-load-bundled-feature-plugins.md)
records the launch slot and bundled feature plugins; [ADR 0073](adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md)
records the server slots (`registerHttpRoute` bundles, `registerServerHook`, `registerCapability`),
typed client composition, and `automations` as a bundled feature;
[ADR 0074](adr/0074-put-the-git-forge-behind-the-plugin-api.md) records the forge registry
(`registerForge`) and GitHub as a bundled forge;
[ADR 0075](adr/0075-add-a-task-file-store-live-topics-and-bundled-reports-and-webhooks.md) records
the core task file store, live WebSocket topics (`registerLiveTopic`), and bundled `reports`;
[ADR 0078](adr/0078-supervise-tasks-through-the-task-api-and-bundled-features.md) records task
supervision over `/runs*`, the shared `task_*` / `squawk_*` tool surfaces, and bundled `workers`
and `conversations`; and
[ADR 0081](adr/0081-expose-the-running-contract-through-mirrored-plugin-subpaths.md) records how
plugins share the running contract; [ADR 0082](adr/0082-cockpit-items.md) records navigation and
task-line data items; [ADR 0083](adr/0083-plugin-screen-components.md) records browser screen
modules; and [ADR 0084](adr/0084-embedded-cockpit-places.md) records embedded cockpit data places
and the remote-host rule. [ADR 0085](adr/0085-component-places.md) adds components,
settings and task places. [ADR 0087](adr/0087-installable-plugins.md) records installable plugins,
the trust step and the stable package entries. [ADR 0091](adr/0091-ship-the-plugin-author-commands.md)
records the commands and the test cockpit for plugin authors. [ADR 0092](adr/0092-install-plugins-from-the-cockpit.md)
records plugin changes in the cockpit and the Marketplace.

## Trust: a plugin runs as Squawk

> **Warning.** A plugin runs inside the Squawk process, with all of Squawk's permissions and
> logins. It can read every file Squawk can read, start any process, and use every agent account
> and token Squawk holds. Install only plugins you trust, and put only code you trust in
> `<config>/plugins/`, as you would when you install Squawk itself.

- Squawk loads plugins that you installed and plugins in the host folder.
  It loads no plugin from a project or a repository. Installed and host plugins load on every
  runtime `hsq` command, not only `hsq serve`.
- **What the trust step protects against:**
  - Running plugin code, lifecycle scripts, or git hooks before you review the package metadata and
    digest.
  - Installing or updating without an explicit answer. On the command line, `--yes` is required without a
    terminal. A cockpit request must hold the digest of the reviewed files.
  - Accidental changes by a cooperating task agent. `hsq plugins install`, `update`, `remove`, and
    `hsq backup restore plugins.json` refuse when `HSQ_TASK_ID` is nonblank.
  - Storing or printing credentials in a git source URL (Squawk refuses them without printing the
    URL).
  - Changing plugins from a hosted cockpit (`HSQ_REMOTE=1`) that the host operator did not allow:
    the change routes answer 409 until someone runs `hsq remote-settings enable` on the host. A grant
    that exists already allows them too. `/api/v1/home/recovery/*` refuses `plugins.json` on every
    cockpit.
  - Booting an untrusted, tampered, corrupt, or version-mismatched installed package: Squawk checks
    the trust record, `engines.squawk`, and the SHA-256 tree digest before `import()`, skips any
    plugin that fails a check, and keeps its ID reserved so a folder in `<config>/plugins/` cannot
    load under that ID.
- **What the trust step does not protect against:**
  - A task process that clears `HSQ_TASK_ID`. The check is not a security boundary. A process
    running as your OS user already has your access ([ADR 0092 §2](adr/0092-install-plugins-from-the-cockpit.md)).
  - Another process running as the same OS user (including an unsandboxed task agent) that writes
    Squawk's home files directly. A folder placed in `<config>/plugins/` loads with no trust record
    and no check, and `<config>/plugins.json` is an unsigned file using a public digest algorithm.
  - Sandboxing plugin code once it loads. Every loaded plugin runs with Squawk's permissions and
    logins, and its cockpit screens run in the cockpit browser origin.
- If the live `plugins.json` changed outside Squawk, the only way to resolve the change is to run
  `hsq backup restore plugins.json` on the host outside a task. This restores the previous version.
  Squawk cannot accept the edited file because it could grant trust you never confirmed.
  Then use `hsq plugins install`, `update` or `remove` to make the changes you want. Restart `hsq serve`.
- If the **old home** changes after migration, run `hsq backup ignore plugins.json` on the host
  to keep the live file. Squawk refuses `hsq backup import plugins.json` even outside tasks:
  old-home edits could add trust records without your confirmation.
- The HTTP API of a local cockpit, or of a hosted one with the grant, can also review, install, update
  and remove plugins (`/api/v1/plugins/operations`). It takes only an npm package or
  `https://github.com/<owner>/<repo>[#ref]`, and it installs only the files that the review showed.
  Restart `hsq serve` after a change. Everyone whom such a cockpit admits can run code on the host.

## Install, update and remove a plugin

| Command | What it does |
| --- | --- |
| `hsq plugins` | Lists the plugins and their state |
| `hsq plugins inspect ./my-plugin` | Checks and shows the package, and installs nothing |
| `hsq plugins install ./my-plugin` | Shows the package and asks for trust. `--yes` trusts it without a question |
| `hsq plugins update my-plugin` | Fetches the plugin again from its source |
| `hsq plugins remove my-plugin` | Removes the plugin |

Restart `hsq serve` after each change. These commands also take `--json`.

| Source | Example |
| --- | --- |
| Remote git repository | `git+https://host/org/repo.git#v1.2.0` |
| Local folder | `./my-plugin` |
| Local archive | `./my-plugin-1.2.0.tgz` |
| npm registry package | `@scope/my-plugin@^1.2.0` |

A local source starts with a path (`./`, `../` or an absolute path) or with `file:`. Squawk refuses a
bare `my-plugin-1.2.0.tgz` and shows the path form. As in npm, `@scope/my-plugin.tgz` is a package name.

- **Built packages only.** Squawk runs no build, no lifecycle script and no `npm install`. The package
  must contain its built files. Runtime `dependencies` must ship in its `node_modules/`; Squawk
  refuses a package that ships none or only some of them.
- **Regular files only.** Squawk refuses a package that contains a symlink. If you ship
  `node_modules/`, delete the links in `node_modules/.bin/`.
- **Trust.** `install` shows the package, its source and its digest, then asks. Without a terminal it
  needs `--yes`; without `--yes` it exits with code 2 and installs nothing. `update` asks again when
  the source files changed or when it restores a missing or modified release on disk. `install`,
  `update` and `remove` refuse to run inside a Squawk task (`HSQ_TASK_ID` is nonblank).
- **Git credentials.** Do not put a user name or password in a git source URL. Squawk refuses
  credentials in git URLs without printing them (configure git or SSH credentials outside the URL;
  `git@host:org/repo.git` and `ssh://git@host/org/repo` remain supported for SSH keys).
- **Name.** The plugin ID is the package name without its scope. `--name <id>` sets another ID.
  Squawk refuses an ID that a bundled or host-folder plugin already uses.
- **Remove.** `remove` deletes the installed files, not the data that the plugin saved. A running
  Squawk keeps the files it uses. The next `install`, `update` or `remove` after it exits deletes them.
- **Recovery.** Squawk records installed plugins in `<config>/plugins.json`. When that file is damaged,
  no installed plugin loads. Restore it with `hsq backup restore plugins.json`.

### Change plugins in the cockpit

**Settings → Plugins** does the same in the browser.

- **Installed** lists the bundled, installed and host-folder plugins with their version, source and state. A
  state of **Restart needed** shows what changes when you restart `hsq serve`.
- **Marketplace** finds plugins on npm and GitHub. **Install from a name or URL** takes a package that the
  list does not show. The author guide explains [what each entry shows](plugin-guide.md#check-your-entry-in-the-marketplace).

Each install and update starts with a review: who made the package, its version, its source, its digest and
the supported Squawk versions. For a third-party package you must also select **I trust the author of this
plugin**. Squawk then installs only the reviewed files. If the package changed after the review, it stops and
asks for a new review.

The cockpit installs from npm and `https://github.com` only. For another source, use the commands. One plugin
change runs at a time on a server, and every open cockpit tab shows it. On a hosted cockpit without
`hsq remote-settings enable`, the page shows the commands and changes nothing.

### Change plugins on a connected server

With settings administration on the main server, open **Ground → Hosts**. Choose **Plugins** on
**This server** or on one connected host. Check the name and ID in the review or removal dialog.
The selected server fetches the package. Its operator must allow changes before you can fetch a
review, see operation details or change files. Without this grant you can still browse **Installed**
and **Marketplace**. The page shows the command to run on the selected server.

New commands use the change immediately. Restart the named server yourself to load it. Servers
that share its Squawk home share the installed files and also need a restart. No other home changes.

If the connection changes, reopen **Plugins**. Check **Installed** and any running operation before
you try again. A change that the server accepted can finish even if you lost its reply. Squawk does
not repeat the request. If the installed entry changed, review the new entry before you confirm.

### Review a package before you install it

`hsq plugins inspect <source>` fetches a package and runs the checks of `install`. It shows the package,
its source, its `engines.squawk` and its digest. `hsq plugins inspect --update <id>` does the same for an
installed plugin from its recorded source, and compares it with the installed version. `inspect` changes
nothing in the Squawk home, runs no plugin code, does not wait for another `hsq plugins` command, and
also works inside a Squawk task.

To install exactly the files that you reviewed, pass the digest:

```bash
hsq plugins inspect @scope/my-plugin --json
hsq plugins install @scope/my-plugin --expect-digest sha256:<64 hex characters>
hsq plugins update my-plugin --expect-digest sha256:<64 hex characters>
```

When the source gives other files, the command stops and changes nothing: review the package again. The
digest does not replace `--yes`, and `update` takes it only with an ID.

### Errors for scripts

With `--json`, a failed `inspect`, `install`, `update` or `remove` prints one object on stdout:
`{"error":{"code":"digest-mismatch","message":"…"}}`. After `update` has found the plugins to fetch, it
prints its list of results instead: each failed result has the `code` and the message in `error`. The exit
code is 2 for `trust-required` and 1 for every other failure.

| Code | Meaning |
| --- | --- |
| `usage` | The command line is wrong |
| `task-context` | `install`, `update` or `remove` ran inside a Squawk task |
| `legacy-home` | The Squawk home has the old layout, which holds no installed plugins |
| `source-invalid` | The source has no supported form |
| `fetch-failed` | git, npm or the file system did not give the package |
| `package-refused` | The package breaks a rule, or is not the installed package |
| `engine-mismatch` | `engines.squawk` does not accept this Squawk |
| `id-required` | The package name gives no valid ID. Choose one with `--name <id>` |
| `id-taken` | A bundled, installed or host-folder plugin has the ID |
| `not-installed` | No installed plugin has the ID |
| `digest-mismatch` | The files are not the ones that `--expect-digest` names |
| `trust-required` | The trust question needs a terminal or `--yes` |
| `declined` | You did not trust the package |
| `locked` | Another `hsq plugins` command runs |
| `manifest-invalid` | `<config>/plugins.json` is damaged |
| `release-in-use` | A running Squawk uses the files that the command must replace |
| `failed` | Any other failure |

## Stable and unstable entries

A **stable** entry follows semver: a patch release never breaks it. Before Squawk 1.0, a minor release
can break it; from 1.0, only a major release can. An **unstable** entry can change in any release.

| Entry | Status |
| --- | --- |
| `@hearsay-tools/squawk/plugin` | Stable |
| `@hearsay-tools/squawk/plugin/feature` | Stable |
| `@hearsay-tools/squawk/plugin/cli` | Stable |
| `@hearsay-tools/squawk/plugin/test` | Stable |
| `@hearsay-tools/squawk/cockpit-kit` | Stable |
| `@hearsay-tools/squawk/cockpit-kit/test` | Stable |
| `@hearsay-tools/squawk/plugin/contract/attention-constants` | Stable |
| `@hearsay-tools/squawk/plugin/contract/project-limits` | Stable |
| `@hearsay-tools/squawk/plugin/contract/zoned-time` | Stable |
| `@hearsay-tools/squawk/plugin/contract` | Unstable |
| `@hearsay-tools/squawk/plugin/contract/*`: every other module | Unstable |
| `@hearsay-tools/squawk/plugin/runtime` | Unstable |
| `@hearsay-tools/squawk/plugin/model-settings` | Unstable |
| `@hearsay-tools/squawk/plugin/managed-cli` | Unstable |
| `@hearsay-tools/squawk/plugin/pi-rpc` | Unstable |
| `@hearsay-tools/squawk/plugin/acp` | Unstable |

[Exports of the stable entries](plugin-entries.md) names what each stable entry exports. The first line
of each entry's declaration file states its status.

An installed plugin names the Squawk versions it works with in `engines.squawk`. Squawk refuses to
install a plugin whose range does not include the running version, and skips an installed one after
an upgrade. Prerelease Squawk builds (such as `0.19.0-nightly.20261222.1` or `0.19.1-pr42.1`) match
a range set by their base `major.minor.patch` unless that set explicitly names a prerelease tag on
the same `major.minor.patch` (in which case prerelease tags compare strictly). So a plugin with
`engines.squawk: "^0.19.0"` loads on `0.19.0-nightly.*` and `0.19.1-nightly.*`, and is skipped on
`0.20.0-nightly.*`. A host-folder plugin has no version check: check it after each upgrade.

## What a plugin can add

The setup function of a plugin receives an API object. Each of its functions adds one part. The types of
`@hearsay-tools/squawk/plugin` have the fields of each part.

| Function | Adds | More |
| --- | --- | --- |
| `registerCockpitScreen` | A page | [Browser screens](#browser-screens) |
| `registerCockpitNavigation` | A link in the **Ground** menu and the command palette | [Cockpit items](#cockpit-items) |
| `registerCockpitPageAction` | A link at the top of an existing page | [Embedded places](#embedded-cockpit-places) |
| `registerCockpitSettingsSection` | A section of the project settings or the global settings | [Settings places](#settings-and-task-places) |
| `registerCockpitSettingsField` | A group of fields in the General section of a project | [Settings places](#settings-and-task-places) |
| `registerCockpitComponent` | A browser component for a settings place or a task dialog | [Component assets](#component-assets-and-remote-hosts) |
| `registerCockpitTaskAction` | An item in the menu of a task | [Task places](#settings-and-task-places) |
| `registerCockpitTaskTab` | A tab on a task | [Embedded places](#embedded-cockpit-places) |
| `registerCockpitTaskBadge` | A badge in the header of a task | [Task places](#settings-and-task-places) |
| `registerCockpitTaskLine` | A line in the Workflow section of a task | [Cockpit items](#cockpit-items) |
| `registerCockpitTaskRowLabel` | A label on the rows of the task list | [Embedded places](#embedded-cockpit-places) |
| `registerCockpitTaskFilter` | A filter of the task list | [Embedded places](#embedded-cockpit-places) |
| `registerCockpitNewTaskOption` | A switch on the page New task | [Task places](#settings-and-task-places) |
| `registerCockpitTranscriptEvent` | The text of your older lines in a transcript | [Task places](#settings-and-task-places) |
| `registerCardKind` | A kind of card that asks the user for an answer | [Card kinds](#card-kinds) |
| `registerHttpRoute` | A route of the HTTP API, or a group of routes | [Feature routes](#feature-routes-and-contract-schemas) |
| `registerSessionRoute` | A group of routes that only the tools of a running task can call | [Feature routes](#feature-routes-and-contract-schemas) |
| `registerLiveTopic` | A channel that sends changes to open pages | Type `LiveTopicDefinition` |
| `registerCapability` | A name in `/api/v1/health` that tells the cockpit what the server can do | Type `CapabilityDefinition` |
| `registerServerHook` | Work that starts and stops with `hsq serve` | Type `ServerHookDefinition` |
| `registerCliCommand` | A command `hsq <name>` | [Write a plugin](#write-a-plugin), [Commands that call the cockpit](#commands-that-call-the-cockpit) |
| `registerAgentTool` | A tool that agents can call | Type `AgentToolDefinition` |
| `registerLaunchPart` | Variables and instructions for each agent that starts | Type `LaunchPartDefinition` |
| `onRunLifecycle` | A function that Squawk calls when a task starts, changes or ends | Type `RunLifecycleHandlers` |
| `registerWaitKind` | Something that a task can wait for | [Write a plugin](#write-a-plugin) |
| `registerStepKind` | A kind of workflow step | Type `StepKindDefinition` |
| `registerCompletionObligation` | A condition that a task must meet before it is done | Type `CompletionObligationDefinition` |
| `registerTaskSpawnGate` | A check before a task starts another task | Type `TaskSpawnGateDefinition` |
| `registerActivityRequestReader` | Requests between tasks in the live activity data for In flight | Type `ActivityRequestReaderDefinition` |
| `registerFamilyReconcileParticipant` | Work when a task and its workers change | Type `FamilyReconcileParticipantDefinition` |
| `registerRemovalSlots` | Work before Squawk removes a task | Type `RunSlots` |
| `registerRunner` | An agent CLI | [Outside runners](#outside-runners) |
| `registerForge` | A host for Git repositories and pull requests | [Outside forges](#outside-forges) |
| `registerExecutionProvider` | A sandbox for the commands of a task | [Execution providers](#execution-providers) |

## Write a plugin

The smallest plugin is one folder in `<config>/plugins/`. The folder name is the plugin name. Its
entry is plain JavaScript: `index.mjs`, or `index.js` (Squawk tries them in that order). The entry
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

The API object has a function for [each part](#what-a-plugin-can-add). The setup function may be `async`.

Keep the three modes of this command in your plugin. With `parseMode: 'subcommand'`, the command reads its own
arguments. The other values of `parseMode`, `homeMode` and `runtimeMode` are for the commands of Squawk itself.

A wait kind gets [`note`](waits.md#notes-and-repeats) from Squawk: do not declare the field, or
the registration fails. When the kind's `inputSchema` refuses a request, the agent reads the field
and the schema's message. Give each `regex` and `refine` a message that states the rule, and never
put the value that the agent sent in a message.

A server plugin imports Squawk code only from `@hearsay-tools/squawk/plugin` and these subpaths:
`/feature`, `/cli`, `/contract/<module>`, `/contract` (types only), `/runtime`, `/model-settings`,
`/managed-cli`, `/pi-rpc` and `/acp`. Squawk maps them to
its own running copy, so a plugin needs no installed copy of Squawk. Any other `@hearsay-tools/squawk` import
fails. `packages/cezar/src/plugin/__fixtures__/external-runner/` is a complete runner plugin in
plain JavaScript.

### Execution providers

An execution provider wraps the commands of a task, for example to run them in a sandbox. Squawk
ships none. A plugin registers one with `registerExecutionProvider`:

```js
export default function setup(api) {
  api.registerExecutionProvider({
    id: 'my-box',
    // Optional. Before each agent launch: compute mounts, start a proxy.
    async prepare({ runId, repoRoot, runner, cwd, env, additionalDirectories, config, signal }) {
      const proxy = await startProxy(config.network, { signal });
      return { state: { port: proxy.port }, dispose: () => proxy.stop() };
    },
    // At each spawn, synchronous.
    wrap(file, args, { runId, cwd, env, purpose, config, runner, additionalDirectories, prepared }) {
      return { file: 'my-box', argv: ['--workdir', cwd, '--', file, ...args], env: { MY_BOX: '1' } };
    },
  });
}
```

An operator selects the provider for one task when it starts, with `executionPolicy` on
`POST /api/v1/runs`: `{ "provider": "my-box", "config": { … } }`. A task has one provider or none.
`config` belongs to the provider: at most 16 KiB of JSON, stored with the task and readable through
the API, so put no secret in it. The policy of a task never changes. Its workers and the tasks it
starts from a card have the same one. A task cannot name a policy itself.

`purpose` says what the process is for:

| `purpose` | Process |
| --- | --- |
| `agent-session` | The runner's CLI, for a step or Continue |
| `agent-mcp` | A tool server that a runner's adapter starts beside the CLI |
| `worktree-setup`, `worktree-teardown` | The project's `worktreeSetup` and `worktreeTeardown` commands |
| `workflow-check` | A `check` step |
| `preview` | The task's preview server |

`runner`, `additionalDirectories` and `prepared` are set for the two agent purposes only. Squawk puts
the wrapper in the task's cgroup or Windows job, so it stops with the task. The entries of the
returned `env` replace those of the process.

A failure never runs a command without the wrapper. Squawk refuses the launch or the command when no
loaded plugin registers the provider, when `prepare` or `wrap` throws, when `wrap` returns no valid
command, and when the task has no process scope. A refused agent launch fails the run and shows the
reason. A refused `worktreeSetup` command is recorded as a failed setup. A refused
`worktreeTeardown` command gives a warning, and the removal goes on.

`runnerSandboxPaths(runnerId, env)` returns the host paths that a runner's CLI uses, as `readOnly` and
`readWrite` lists. A path may be absent on the host. The lists do not hold the CLI's own program
files, the worktree, or the repository's Git directory.

Know these limits before you write a sandbox:

- Block the sandbox from the cockpit's API. A process that reaches it as the operator can start a task
  without a policy.
- The agent needs the socket in `HSQ_TOOL_SOCKET`, and the folders in `HSQ_TASK_DIR` and `TMPDIR`.
- `prepare` receives the runner's curated child environment (including host settings such as
  `OMP_PROFILE`, `PI_CODING_AGENT_DIR`, and `XDG_DATA_HOME`) before the runner's adapter adds its
  own entries, plus an `AbortSignal` and a 30 s wait bound; `wrap` sees the final environment.
- `dispose` runs best-effort without blocking a fast Continue, so providers should key per-launch
  resources by launch rather than assuming serial disposal.
- Squawk checks that the original CLI exists on the host before calling `wrap`, so a provider
  cannot supply a CLI path that exists only inside its sandbox.
- These processes serve no task and are not wrapped: checks for installed CLIs, logins and models,
  automatic task names, and the browser that takes preview pictures. Also not wrapped is a plugin
  that runs inside Squawk: a step kind, or a runner that does not pass `spec.scope` to
  `spawnSessionLeader`.
- A task that an automation starts has no policy. A task under a policy cannot create, change or
  enable an automation or a schedule.

[ADR 0090](adr/0090-execution-policy-plugin-seam.md) has the reasons.
`packages/cezar/src/plugin/__fixtures__/external-execution/` is a complete example.

### Card kinds

A card asks the user to do or decide something. `registerCardKind` adds a kind of card with its own fields and its own
work on the answer:

```js
import { CardSubmitRefusalError, z } from '@hearsay-tools/squawk/plugin';

export default function setup(api) {
  api.registerCardKind({
    kind: 'pick-color',
    authority: 'operator',
    defaultBlocking: true,
    defaultNotify: 'while-open',
    inputSchema: z.object({ colors: z.array(z.string()).min(2) }).strict(),
    submitSchema: z.object({ color: z.string() }).strict(),
    describeUi: ({ colors }) => ({
      fields: [{ id: 'color', type: 'single_select', label: 'Color', options: colors.map(color => ({ value: color, label: color })) }],
      submitLabel: 'Use this color',
    }),
    async execute({ input, submit }) {
      if (!input.colors.includes(submit.color)) throw new CardSubmitRefusalError('unknown_color', 'Pick a color of the list.');
      return { outcomeSummary: `The color is ${submit.color}.` };
    },
  });
}
```

An agent opens the card with the tool `squawk_action`: `action: "set"`, the `kind`, a title and a `payload` that
`inputSchema` accepts. Tell your agents about the kind in a [launch part](#what-a-plugin-can-add).

- **Who answers.** Only the user answers a card with the authority `operator`. The parent task can also answer a card of its
  worker with the authority `supervisor`.
- **Blocking.** A blocking card holds the task until it is closed, and needs `defaultNotify: 'while-open'`.
- **The answer.** `submitSchema` validates it, and then `execute` does the work. The agent reads `outcomeSummary`. A non-blocking
  kind can set `skipDelivery` if no agent work is needed. `agentOutcome` projects only the data the agent needs on
  delivery and recovery, or returns `null` to suppress delivery. A
  `CardSubmitRefusalError` shows its message and keeps the card open.
- **Checks.** `checkCreate` can refuse a card. `checkOpen` checks an open card again, and two `blocked` results in a row
  close it. A non-blocking card can delay its alert with an ISO `attentionAfter` from `checkCreate`. While deferred,
  a confirmed `blocked` result clears the card immediately; `unknown` or `alert: true` releases the alert.
  For a retry bound to a PR head, `refreshHeadSha` updates `expectedHeadSha` and requires a fresh decision.
  The check runs only for a card that a `sweep` includes, so also give the kind a `sweep` (a field of the type
  `CardKindDefinition`).

### Browser screens

A screen is a page, not a navigation item. Register both in `setup` if the page
should appear in the **Ground** menu. For example, a host plugin can ship `index.mjs`,
`screen.mjs` and `style.css` in the same folder:

```js
import { fileURLToPath } from 'node:url'

export default function setup(api) {
  const file = name => fileURLToPath(new URL(name, import.meta.url))
  api.registerCockpitScreen({
    id: 'notes', scope: 'project', route: '/notes', title: 'Notes',
    entryPath: file('./screen.mjs'), stylePath: file('./style.css'),
  })
  api.registerCockpitNavigation({
    id: 'notes', scope: 'project', label: 'Notes', icon: 'file-text', order: 70,
    target: { kind: 'page', path: '/notes' },
  })
}
```

Project screens mount at `/p/:projectId/notes`; `scope: 'workspace'` mounts at
`/notes`. The screen owns the subpaths too. Use a unique id, a nonblank title
and a lowercase route that does not overlap a built-in page or another screen
in the same scope. Navigation targets the exact route; task links may target
its children. Both must belong to the same plugin. Use absolute paths to real
files (`.js` or `.mjs`; omit `stylePath` if there is no CSS). Invalid registrations
roll back the plugin setup. Only bundled features in a source checkout can
register TypeScript entries, which Squawk compiles on demand.

The cockpit reads `cockpitScreens` from health. A missing plugin gives Page not
found. To keep bookmarks working while a feature is disabled, register the
screen and gate only its navigation. The host shows a loading message while
it imports the module and waits up to three seconds for CSS. A load or render
error offers Retry. The host removes the stylesheet on exit or a host switch.
In-app task links automatically recognize every registered screen `route` prefix.

A screen registration may also declare optional metadata:

- **`subRoutes`** (max 16 per screen): array of `{ path, title?, checkEntity? }` where `path` is a
  relative literal or `:param` path (up to 160 characters; rejects reserved params `screenId`,
  `path`, `projectId`, `__proto__`, `constructor`, `prototype`, and duplicate names) and `title` is
  an optional page title suffix (up to 80 characters).
- **`entityExists(project, params, env)`**: required on project-scoped screens whenever any sub-route
  sets `checkEntity: true` (rejected on workspace-scoped screens). Returns `boolean | null` (or a
  Promise, 5 s timeout) and backs `GET /api/v1/p/:projectId/cockpit/screen-entity` during project
  switches (`true` keeps the sub-route, `false` falls back, `null` treats availability as unknown).
- **`workspaceEvents`** (max 16 per screen): array of workspace SSE event IDs
  (`cockpitItemIdSchema`, forbidding core workspace event names) that the cockpit forwards to
  `onWorkspaceEvent` listeners without invalidating project lists.

**Install only trusted code.** A screen shares the cockpit origin, DOM and API
session. It has no iframe or Shadow DOM boundary. Agent HTML still belongs in
the sandboxed reader, never in the screen DOM.

**Remote hosts (`/h/<hostId>/…`).** The cockpit loads screen modules and
stylesheets only from the main server, never through the host gateway. The
host gateway answers `404` for `/api/v1/cockpit/screens/` paths. When both the
main server and the remote host register a screen with the same `id`, `scope`
and `route` (bundled screens such as Reports and Automations, or a host plugin
installed on both machines), the cockpit runs the main server's module against
the remote host's API. A screen registered only on the remote host loads no
code and shows a notice in its place.

#### Build and compose a screen

For `registerCockpitScreen`, bundle all screen-local code into one browser ESM file
(`screen.mjs`) with a default React component export. Squawk serves only the entry
and optional stylesheet, not sibling modules or split chunks. Leave only `react`,
`react/jsx-runtime`, `react-router` and `@hearsay-tools/squawk/cockpit-kit` external.
The cockpit import map supplies those modules at runtime.

Serve the cockpit and its screen assets from the same origin. If you deploy the
cockpit separately, proxy `/api` through the cockpit origin and leave the API
base unset. A cross-origin API base cannot supply authenticated screen modules
through the browser's native `import()` loader.

To type-check a screen against the kit, install the [libraries of the cockpit](#test-a-plugin-package)
and `@types/react@19` as development dependencies in the screen project.

The kit supplies types at build time and shares React, project context, routing
and the query cache at runtime. Use the kit's `Link` and `useNavigate` for project links. Use
`pluginApiRequest` for JSON requests. Pass a path such
as `/notes` without the API prefix. The default scope is the current project;
pass `workspace` for a workspace endpoint.

- [Reports](../plugins/reports/src/screen/reports-screen.tsx)
  supplies pages and a metadata patch callback to `ListDetailScreen`. The kit
  handles search, paging, live updates and Back navigation. Reports sets `openTo`
  to open the task reader. Omit it to use the built-in full-screen reader.
- [Automations](../packages/cezar/src/features/automations/screen-src/index.tsx)
  uses nested `Routes`, `TablePage`, `FormPage`, `ReadingPage`, task controls,
  `useCapabilityAvailability`, `onWorkspaceEvent` and `onLiveReconcile`.
  Import contract types with `import type`. For values, bundle the Zod-free
  `@hearsay-tools/squawk/plugin/contract/` entries `automation-constants`,
  `automation-schedule-math`, `zoned-time`, `reports-constants`,
  `attention-constants` or `project-limits`. These resolve
  to `dist/contract/pure/`, not the schema bundle.

`hsq plugins build` does all of this for a [plugin package](#build-check-and-test-a-plugin-package).
With your own tool, compile Tailwind v4 against `dist/plugin/cockpit-theme.css` of the Squawk package:
its theme blocks are `@theme reference`, and it has the cockpit's custom variants. Scan screen source
for utility classes. Emit `@layer utilities { @tailwind utilities; }`, then wrap screen-specific
rules in `@layer components`. Wrap both layers in
`@scope ([data-slot="plugin-screen-host"], [data-slot="plugin-component-host"]) { … }` so late
utilities cannot hide the cockpit's bar or change its layout. The host supplies the scope
element with `display: contents`. Omit empty styles. Do not emit `:root`
tokens. This keeps theme changes and unlayered 44 px touch rules in control.
Host plugins supply the finished CSS; Squawk does not rewrite it.

#### Test a bundled screen

Keep tests next to `screen-src/index.tsx`. In the repository's browser unit
project, import `renderWithCockpitKit` from `@hearsay-tools/squawk/cockpit-kit/test`.
It provides a memory router and a fresh query client. Seed `capabilities`,
`runners` and `workflows` as needed. Set `initialEntries` and `routes` to test
a nested page. Handle `{ url, method, body, signal }` in `onPluginApi` and return
JSON data or a `Response` for errors and 204s. Unmount before installing another
handler. Import CSS with `?raw` and pass it to `cssRules`. The test helper is not
a browser import-map entry. Product browser specs stay in `packages/web/e2e/`.

### Make a plugin package

[Write a Squawk plugin](plugin-guide.md) goes from the plugin template to a release. This section describes what a
package needs.

A package that `hsq plugins install` accepts has a `package.json` beside its built files:

```json
{
  "name": "@scope/my-plugin",
  "version": "1.0.0",
  "type": "module",
  "exports": { ".": "./dist/index.js" },
  "files": ["dist"],
  "engines": { "squawk": "^<squawk-version>" },
  "devDependencies": { "@hearsay-tools/squawk": "^<squawk-version>" }
}
```

`<squawk-version>` is the Squawk version that you run and test the plugin with. It must be later than
0.19.0, which has no `hsq plugins install` and no test entries.

- `name`, `version` and `engines.squawk` are required.
- The entry is `squawk.entry`, then `exports["."]`, then `main`, then `index.mjs` or `index.js`.
- `@hearsay-tools/squawk` goes only in `devDependencies`. The running Squawk supplies it. Squawk refuses a
  package that lists it as a runtime dependency or ships a copy.
- Bundle other libraries into the entry, or ship them in `node_modules/`.

[Reports](../plugins/reports/) is a complete example. To use a copy of that folder outside this
repository, set both versions in its `package.json` to your `<squawk-version>`. Then it installs its
development dependencies, builds, checks its types and runs its tests.

#### Build, check and test a plugin package

Three commands do this work in the folder of your plugin. They load no plugin and read no Squawk home,
so they also run inside a Squawk task. `[<folder>]` is the plugin's folder; the default is the current
folder. They exit with 0 when all is done, and with 1 for a wrong argument, a missing tool, a failed step
or a problem in the package.

| Command | What it does |
| --- | --- |
| `hsq plugins build [<folder>]` | Writes `dist/` |
| `hsq plugins check [<folder>] [--allow-unstable] [--json]` | Packs the plugin as npm publishes it and names each file that breaks a rule |
| `hsq plugins compat [<folder>] --squawk <version or .tgz> [--plugin <npm package or .tgz>]` | Runs the plugin's tests with another Squawk |

Your plugin supplies:

| File | Content |
| --- | --- |
| `package.json` | `engines.squawk`; for `compat`, the scripts `build` and `test:built` |
| `tsconfig.build.json` | The server files in `include` or `files`, without `src/screen/`. Without a list, TypeScript also reads `test/`, and `dist/` with `allowJs` |
| `src/index.ts` | The setup function |
| `src/screen/index.tsx` | Optional: a page for `registerCockpitScreen` |
| `src/screen/components.tsx` | Optional: the components of `componentAssets()` |

Squawk installs no build tool. Add them as development dependencies: `typescript`, `@types/node` and
`esbuild`, and `tailwindcss` if you have a screen. An error names the missing one and the command that installs it.

**`build`** runs your TypeScript, which writes one module for each server file. Folders are kept:
`src/store/notes.ts` becomes `dist/store/notes.js`. `src/screen/index.tsx` becomes `dist/screen.mjs` and
`dist/style.css`; `src/screen/components.tsx` becomes `dist/components.mjs` and `dist/components.css`. A
screen without styles has no stylesheet. A build that fails keeps the old `dist/`. The theme is the one of
the Squawk that runs the command.

**`check`** looks at the package that npm publishes. An install of the plugin's folder copies every file, so
it also refuses a symlink that npm leaves out, such as `CLAUDE.md`. `check` prints each problem as
`<file>:<line>: <message> (<rule>)`; the line is there when it is known. Run it after `build`.

| Rule | Refuses |
| --- | --- |
| `manifest` | What `hsq plugins install` refuses in the npm package. Both use the same code |
| `syntax` | A file in `src/`, `test/` or `dist/` that cannot be parsed |
| `peer-dependency`, `lifecycle-script` | A peer dependency; a script that npm runs when it installs or packs |
| `package-files` | A file outside `package.json`, `README*`, `LICENSE*`, `CHANGELOG*`, `dist/` and `node_modules/`; a missing README, LICENSE, screen module or stylesheet; a `src/screen/` without an entry. `dist/` may have folders |
| `squawk-entry` | A private Squawk path in `src/`, `test/` or `dist/`; an [unstable entry](#stable-and-unstable-entries) without `--allow-unstable` |
| `computed-import` | `import(name)`, which no check can read |
| `shipped-import` | A server file that imports a file or a library that is not in the package; a screen that imports a module that the cockpit does not supply |
| `bundle-source` | A screen that contains a second React, router or query client, a Squawk file outside `contract/pure/`, or a server file other than `src/constants.ts`; a screen that imports a module that is not installed |
| `cockpit-version` | For a plugin with a screen: a `react`, `react-dom`, `react-router` or `@tanstack/react-query` that has another major version, or a newer minor version, than the one of the cockpit. The message has the command that installs the correct version |

**`compat`** replaces Squawk in your `node_modules` without a change of `package.json`, then runs your
scripts `build` and `test:built`. `test:built` must test the files in `dist/` and not build them. With
`--plugin` it unpacks that package of your plugin, does not build, and sets `HSQ_PLUGIN_DIR` to its
folder; your tests must read the plugin from there. Run `npm ci` to go back to the Squawk of the
lockfile. The other Squawk must have the names that your tests use.

These parts are stable, as [stable entries](#stable-and-unstable-entries) are: the commands, their
options and exit codes, `file`, `line` and `rule` in `--json`, the names of the input and output files,
`HSQ_PLUGIN_DIR` and `startPluginTestCockpit`. These can change in any release: the text of a message,
the bytes of the output, `dist/plugin/cockpit-theme.css` and `dist/plugin/cockpit-libraries.json`. A release
can also add a rule to `check`.

#### Test a plugin package

`@hearsay-tools/squawk/plugin/test` tests the server part. `createPluginTestHost` runs the plugin's setup in
an isolated temporary project and serves its routes, live topics, server hooks and cockpit items.
[The Reports API test](../plugins/reports/test/reports-api.test.ts) shows its use.

`@hearsay-tools/squawk/cockpit-kit/test` tests a screen in jsdom, as [Test a bundled screen](#test-a-bundled-screen)
describes. Squawk does not install the libraries that a screen test needs. Install them yourself as
development dependencies:

```bash
npm install --save-dev react@~19.2 react-dom@~19.2 react-router@~7.18 @tanstack/react-query@~5.101 @testing-library/react@16
```

A newer version can have functions that the cockpit does not have. `hsq plugins check` compares the versions
with the cockpit of your Squawk ([`cockpit-version`](#build-check-and-test-a-plugin-package)).

With Vitest, let it handle the kit in the project that tests the screen:

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'jsdom',
    server: { deps: { inline: [/\/node_modules\/@hearsay-tools\/squawk\//] } },
  },
});
```

Without this setting, Node and Vitest can load two different copies of `react-router`, and then the screen
under test finds no router.

Use only the names that the entry's declarations contain. At run time,
`@hearsay-tools/squawk/cockpit-kit/test` also exports `createCockpitTestClient`. It has no declaration
and is not part of the stable entry.

##### The server test host

Call `createProject()` once, then seed what the test needs. `close()` stops the hooks and removes every
temporary folder. The host has no run engine: it saves tasks and runs no agent.

| To test | Use |
| --- | --- |
| A task, its status and title | `seedRun({ title, task, status, options, workerOf })`, `setRunStatus`, `updateRunTitle` |
| A new-task option | `newTaskOptions`, `checkNewTaskOptions`, `taskOptions` |
| A question that waits for the user | `askQuestion(runId, { questions, context })`. It returns `{ id, answer(text) }` |
| Transcript lines | `appendRunEvent`, `runEvents` (as saved), `publicTranscript` (as the cockpit shows them) |
| Keys that the plugin saves on a project | `setProjectKeys`, `projectKeys` |
| The items of a task | `taskTabs`, `taskBadges`, `taskRowLabels`, `taskActions`, `runTaskAction` |
| Launch parts | `launchPrompt(runId)`. Pass `{ cockpit: false }` for a launch without a cockpit |
| A command | `runCommand(['notes', 'list'], { runId, env })`. It returns `{ exitCode, stdout, stderr }` |
| Routes and live topics | `request(path, init)`, `subscribeLiveTopic(topic)` |
| Artifacts | `publishArtifact` and the helpers that damage one |
| What the plugin registers | `navigation`, `capabilities`, `screens`, `components` |

The host refuses what the product refuses: an option that the plugin does not register, a worker of a
worker, or a question after the limit of open questions. A refused call saves nothing.

`runCommand` starts a loopback listener for the host and runs the command in the test process. The
command must read the environment it gets as an argument, not `process.env`. With `runId`, the command
runs as an agent of that task does.

##### The test cockpit

`startPluginTestCockpit()` starts a real cockpit for browser tests, with your plugin installed:

```ts
import { startPluginTestCockpit } from '@hearsay-tools/squawk/plugin/test';

const cockpit = await startPluginTestCockpit();
await page.goto(`${cockpit.origin}/p/${cockpit.project}`);
await cockpit.close();
```

- It uses the Squawk in your `node_modules` and the built plugin in `HSQ_PLUGIN_DIR`, or in the current
  folder. `{ plugin }` names another folder. It packs that folder as npm does and installs the package,
  so you test what a user gets. No script of the plugin runs.
- It has a new home, one Git project with one commit, and a Claude Code agent that has a login and fails
  each turn. So a task starts, ends and changes its status without a model.
- It copies only `PATH` from your environment. Your Squawk home, your logins and the task that you work
  in never reach it. There is no option for another home.
- It fails when the plugin cannot be installed or loaded, and shows why.
- `get(path)` reads `/api/v1<path>` as JSON. `pluginDir` is the folder of the installed package, and
  `squawkVersion` is the version that runs.
- `close()` stops the cockpit and removes its files. When the test process is killed, the cockpit stops
  too, but its folder `hsq-plugin-cockpit-*` stays in the temporary directory.
- It runs on Linux and macOS.

##### Test a runner in the cockpit

Put mock CLI executables in a dedicated folder. Pass it as `binDir` to put it first on the
cockpit server's `PATH` without changing the environment of other tests. Use only a trusted
folder: it can override any executable, including Git. Other commands still resolve on the
inherited `PATH`. Supply a mock for every CLI the test uses.

```ts
const cockpit = await startPluginTestCockpit({ binDir: './test/bin' });
try {
  const id = await cockpit.startTask({ runner: 'my-runner', task: 'wait for input' });
  const run = await cockpit.get(`/p/${cockpit.project}/runs/${id}`);
  // Check the task state here, then stop it if it is still running.
  await cockpit.cancelTask(id);
} finally {
  await cockpit.close();
}
```

`startTask` submits a `quick-task` through the same route as the browser. It accepts optional
`model` and `effort` strings. It returns the task id on acceptance, not on completion. An unknown
runner rejects the request. A CLI failure after acceptance appears on the task. Wait for the
state you need with your test framework's bounded assertion. `cancelTask` returns whether the
server accepted cancellation, not whether the agent process has exited. Always close the cockpit.

##### The browser test kit

- `renderWithCockpitKit(ui, options)` renders a screen or a component. `onPluginApi` answers its requests.
- `seedCockpitTestState(client, state)` puts cockpit state in a query client that the test made.
- `SettingsDraftScope` gives a settings component the scope and the save bar of the settings page.
- `trackTyping()` records what the user types, as the cockpit does. `hasUnsentInput()` then tells if a
  reload would lose input. Use both to test `useUnsentDraft`.
- `cssRules(css)` lists the rules of a stylesheet.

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
  `CiToolController.provision()` sets `HSQ_TOOL_CLIENT` in the
  session environment to the `file:` URL of the running Squawk copy's tool client
  (`dist/ci-wait/client.js`, or `src/ci-wait/client.ts` under source). Out-of-process extensions
  import the client from that URL instead of a relative path into Squawk.
- **Dry-run mocks (`nativeMockPath`).** `@hearsay-tools/squawk/plugin/runtime` exports
  `nativeMockPath(mock)`. It resolves `RunnerMock.script` against the running Squawk
  installation's `scripts/` folder and throws an error naming the script when the installation does
  not ship it.
- **Bundled parity.** All five bundled runners (`claude`, `codex`, `opencode`, `pi` and
  `antigravity`) follow these rules and load unchanged when their built `dist/runners/<id>/`
  folders are copied into `<config>/plugins/` with no `node_modules` ancestor
  (`packages/cezar/test/e2e/runner-copy-out.test.ts`).

#### Runner logos

Set `display.logo` on each runner you register. Keep `display.icon` for menus on older hosts.
For example, `logo: { viewBox: [0, 0, 16, 16], path: 'M8 0L16 8L8 16L0 8Z' }` draws a diamond.
Use one SVG path (up to 8192 characters) with the even-odd fill rule. Squawk supplies the text
color and size. Do not send an SVG document or URL. Without a logo the cockpit keeps the runner
name beside the model. The logo identifies the runner, not the model provider.

#### ACP runners

`@hearsay-tools/squawk/plugin/acp` has the parts of a runner whose CLI speaks the Agent Client
Protocol (ACP v1) on stdin and stdout. The entry is unstable: it can change in each release.

| Export | Use |
| --- | --- |
| `AcpRunner` | The base class of the adapter. It finds the executable and starts the session. Your class extends it and declares `implements AgentRunner` |
| `AcpAgentSession` | One CLI process with one ACP session, from spawn to exit. Describe your CLI in an `AcpAgent` |
| `acpToolPolicy` | Answers permission requests from the tool grant of the step. You give it the tool names of your CLI |
| `acpPromptUsage`, `acpTextFailure` | Hooks for the token usage of a prompt response, and for a CLI that reports a failure as text |
| `createAcpReplay`, `mapAcpFrame`, `statelessReplay` | Map recorded frames to cockpit events, for the tests of the runner |
| `acpMcpBridge` | Offers Squawk's tools to a CLI that accepts only HTTP MCP servers. `AcpAgentSession` starts it for you |
| `AcpSession`, `AcpTransport`, `AcpEvents`, `AcpRpcError`, `addUsage` and the schemas | The wire below the session, for a runner that needs its own session |

An `AcpAgent` holds only what differs between CLIs: how to start the process, the `AcpHooks` for its
frames, its tool policy, and the system prompt of the opening turn. Its optional parts are an input
gate, start options, a start note, and functions that run when the process exits or fails. To add a
method of `AgentSession`, extend `AcpAgentSession`, as
`packages/cezar/src/runners/antigravity/antigravity-session.ts` does.

If the CLI opens a session before it finishes setup, implement `beforeConfigure(signal, sessionId)`.
Squawk waits for this check on new and resumed sessions before it sets the mode or sends input.
Check the actual session ID, set a time limit and release resources when the signal aborts. Reject
if setup fails. If the check enforces a tool grant, also refuse to start on older hosts that skip it.

`facts.ts` and `spec-support.ts` load when Squawk starts, so they must not import `/acp`. Spread
`ACP_SESSION_FACTS` and `ACP_SESSION_SPEC_SUPPORT` from `@hearsay-tools/squawk/plugin` there.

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
  `until: "checks"`, `readLifecycle` / `readFeedback` for Standing PR Watch (`watch`), `prOverview` for the size,
  reviews and threads on a merge card, `prReviewThreads` and `mutateReviewThread` for the `review_threads` card, or `mergePR` /
  `enqueuePR` / `enableAutoMerge` for merge actions.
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

The Notes link appears in the **Ground** menu, between Workflows and Reports, and in the command
palette. The Ground menu has a group for the open project and one for the workspace: `scope`
selects the group. Lower orders come first. IDs break ties. Use `activity`, `zap` or `file-text`
for a shipped icon. An unknown name gets a generic icon. From 768 px a link is always in the
Ground menu, whatever `mobile` says. On a phone, `mobile: 'tab'` asks for a tab. The phone shows at
most five tabs and **Ground**. The core pages have the first tabs, page links come before handler
links, and a link without a tab stays in the Ground sheet.

Use a unique ID for each item across both kinds. Start with a lowercase letter, then use
lowercase letters, digits, dots, underscores or hyphens, up to 80 characters. Do not claim
the same destination twice in one scope. The server rejects the whole setup on a conflict.
Navigation labels can contain up to 80 characters. Keep navigation public: health exposes
the label and destination. An optional synchronous `enabled(env)` predicate can hide the link.

A `route` opens a new tab. Register the exact GET handler in the same setup. Use literal
segments under `/api/v1/` with letters, digits, underscores and hyphens. No URL parameters,
patterns or arbitrary URLs. If another route handles the GET first, the server omits the
navigation item or task line. A `page` target opens a screen in place. Register that screen in the
same setup: a link cannot open a page of Squawk or of another plugin.

`render(run, env)` runs synchronously on the server. It receives the task ID, status and
optional `automationId`. Return `null` to omit the line or `{ text, link? }` to show it.
Use plain text, at most 240 characters including the space before the link and its label.
If a provider throws or returns an invalid line, other lines still appear. Removing the plugin
and restarting removes both items without editing any task. See [ADR 0082](adr/0082-cockpit-items.md).

### Embedded cockpit places

These four places use validated data from the server
([ADR 0084](adr/0084-embedded-cockpit-places.md)). Each place owns its own unique-ID namespace
(`taskTab`, `taskFilter`, `taskRowLabel`, `pageAction`, separate from navigation/task lines),
validates atomically inside `setup`, and seals at boot. Invalid, colliding, or unowned
registrations roll back the whole plugin setup. All text fields are trimmed, nonblank,
control-character-free plain text rendered as text.

- **`registerCockpitTaskTab({ id, order, groupLabel?, icon?, targetKind?, enabled?, tabs, watch? })`**
  contributes per-task tab groups on `GET /api/v1/p/:projectId/runs/:id/cockpit-items` (`tabGroups`).
  `tabs(project, run, env)` may be sync or async (5 s timeout; isolated per provider). Each tab has
  `id` (<= 80 chars), `title` (<= 120 chars), optional `matchIds` (max 64 entries), and `target`:
  `{ kind: 'artifact', artifactId }` (opens core `ReportReader`), `{ kind: 'page', path }` (a
  project screen owned by the plugin), or `{ kind: 'route', path }` (a literal `GET` handler owned
  by the plugin). At most 100 tabs per provider per run and 64 `matchIds` per tab; overflow
  truncates deterministically and sets `truncated: true`. A failing or timed-out `targetKind: 'artifact'`
  provider emits `incomplete: true` so the cockpit suppresses false missing-target redirects.
  Optional sync `watch(project, context)` runs while task pages are open and returns a disposer;
  call `context.notifyCockpitTaskItemsChanged(projectId, runId?, opts?)` to push live updates.
  Groups with 1 tab (or without `groupLabel`) render inline in the task header; labeled groups with
  2+ tabs render as a `<groupLabel> · N` dropdown.
- **`registerCockpitTaskFilter({ id, label, emptyText?, order, enabled?, matches })`** adds a
  server-applied task-list origin filter chip (`health.cockpitTaskFilters`, max 16 per host) and
  bulk-route filter predicate (`POST /runs/archive-finished` and `POST /runs/read-all` accept
  `{ filter?: string }`, returning HTTP 400 on unknown or disabled IDs). `id` forbids reserved
  `'all'` and `'direct'`; `label` <= 40 chars; `emptyText` <= 160 chars. Sync `matches(run, env)`
  projects `RunSummary.cockpitFilters` in memory; if a predicate throws on a run, that run is
  marked `cockpitFilterUnknown: true` and excluded from `direct` and that filter's bulk sweeps.
  With no active plugin filters, the origin filter strip hides automatically.
  On Hangar, **Archive read results** uses the filtered list instead of sending a filter.
  It sends `{ results: { id, expectedResult }[] }` to `POST /runs/archive-finished`, without `scope` or `filter`.
  Each request names 1 to 1,000 results in one project. `expectedResult` is the result on the
  screen (`observedResult`). The server checks that each task still has that result, and is still
  read and eligible, after it claims the family. `ids` in the reply names the archived parent tasks
  and `receipts` holds the receipt of each one for Undo. `skipped` names each result that stays,
  with the reason; `archived` also counts workers.
- **`registerCockpitTaskRowLabel({ id, order, enabled?, prepare })`** projects batch task-row
  labels onto `RunSummary.cockpitRowLabels` (max 4 per row, sorted by `(order, id)`) with zero
  extra client HTTP requests. Sync `prepare(project, env)` runs once per project (open or cold)
  per list response and returns `(run) => { text, icon?, title?, sidebarMark?, sidebarOnly?, searchText? } | null`
  (`text` <= 80 chars, `icon` <= 80 chars, `title` <= 160 chars, `searchText` <= 160 chars). Labels
  power archive table pills, marks in the task list beside a thread (`sidebarMark: true`), and list search text. Call
  `context.notifyCockpitTaskRowLabelsChanged(projectId)` to refresh open lists after entity renames.
- **`registerCockpitPageAction({ id, page, label, order, target, enabled? })`** adds action
  links published in `health.cockpitPageActions` (max 8 per page, sorted by `(order, id)`).
  The page decides where they appear. Intake shows them below the pull requests, on the
  Pull requests tab when the page has one column.
  `page` is a lowercase route path such as `/github`, `label` <= 60 chars, and `target` (`page` or
  `route`) must be owned by the same plugin.

#### Settings and task places

Use data fields for ordinary controls. Use a component only when the plugin needs
its own browser state, for example a list of draft destinations with a test button.
[ADR 0085](adr/0085-component-places.md) records the split. See the
[host-folder example](../packages/web/e2e/component-places-plugin.testkit.ts) and
[Webhooks plugin](https://github.com/hearsay-tools/squawk-plugin-webhooks), an installable package in its own repository.

- `registerCockpitSettingsSection` adds a `project` or `global` section after the
  core sections. Supply `id`, `scope`, `order`, `title`, `description` and `icon`.
  `registerCockpitSettingsField` adds a group to General. Supply `id`, `order`
  and `section: 'project-general'`. Both accept either of these forms:
  - `kind: 'fields'`: provide `fields`, `readRoute` and `writeRoute`. Register distinct read and write
    routes in the same plugin. Project paths start with `/api/v1/p/:projectId/`;
    global paths start with `/api/v1/`. GET returns `{ values, editable? }` keyed
    by field ID. PATCH or PUT receives `{ values }` with only the changed fields.
    `toggle` and `select` save immediately. `number` and `text` use the shared
    save bar. Set `advanced: true` to put a field under More options.
  - `kind: 'component'`: supply a `componentId` from this plugin with the matching
    place. The cockpit supplies the draft scope and save bar. Register drafts
    with `useSettingsDraft` from the cockpit kit.
  - Set `requiresSettingsAdmin: true` for restricted settings. Without a grant,
    the hosted cockpit shows `hsq remote-settings enable`. The server automatically
    rejects writes to the registered data `writeRoute` with HTTP 409 before
    calling the handler. For custom writes outside that policy, check
    `context.settingsAdmin()` and return HTTP 409 on denial.
- `registerCockpitTaskAction({ id, order, actions, handlers? })` adds rows to
  Run actions. Return rows from `actions(project, run, env)`. A `dialog` action
  names a `task-dialog` component in this plugin. A `request` action names an
  `actionId` in `handlers`.
  Core posts `{ providerId, payload? }` to `/api/v1/p/:projectId/runs/:id/cockpit-actions/:actionId`. The row
  cannot supply a URL. A request needs no browser module.
- `registerCockpitNewTaskOption({ id, group, order, describe, validate? })`
  contributes a toggle to `run` or `access`. Return `null` from `describe` to
  hide it. The cockpit reads `/api/v1/p/:projectId/cockpit/new-task-options` and
  sends boolean choices in `pluginOptions` on `POST /runs`. Unknown or disabled
  keys fail with HTTP 400. Return `{ error }` from `validate(project, value, env)`
  to refuse a choice. Accepted `pluginOptions` persist on `run.pluginOptions`,
  arrive at task start in `onRunLifecycle({ 'run.created': ({ run }) => ... })`,
  and are exposed on frozen task summaries for other cockpit places. A start
  accepts at most 16 choices. A saved task holds at most 32.
- `registerCockpitTaskBadge({ id, order, describe })` supplies a header badge
  through `cockpit-items`. Return `{ icon, label, title?, tone? }` or `null`.
  For a mark in the task list beside a thread, without a table pill or search term, return `sidebarMark: true`
  and `sidebarOnly: true` from a task row label provider.
- `registerCockpitTranscriptEvent({ id, eventTypes, createTranslator })` reads
  legacy log entries without rewriting them. Each translator returns a public
  `cockpit.note` payload or `null`. Use a self-contained `cockpit.note` for new
  entries so the message remains readable after plugin removal. Any plugin can
  claim `handoff` and `webhook.*`. Core hides those lines when no plugin claims
  them. When the `evidence.type` of a note is an event type that a plugin claims,
  core passes that evidence to the translator of that plugin only, and ignores
  what the translator returns.

#### Component assets and remote hosts

Call `registerCockpitComponent({ id, place, title, entryPath, exportName?, stylePath? })`
with `place` set to `settings-section`, `settings-field` or `task-dialog`. Use a
unique ID across all three places. Supply absolute paths to a built browser ES module
and optional CSS. Follow the [screen build rules](#build-and-compose-a-screen).
The export defaults to `default`; named exports can share one bundle. The cockpit
owns the dialog frame, dismissal and focus return. A failed component shows Retry
without replacing its screen.

Data places exchange validated JSON through the host gateway. Components run in the
cockpit origin with the operator's trust. On `/h/<hostId>/…` the cockpit matches
`id` and `place` in the **main server's** `health.cockpitComponents`. Only that
server supplies `/api/v1/cockpit/components/:id/entry.mjs` and optional `style.css`.
Use `pluginApiRequest` to read the active host's data. The gateway rejects component
asset paths with 404. A remote-only component shows a notice without fetching code.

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

### Saved project keys

`projectPluginData(project, keys)` from `/plugin/feature` reads and changes your plugin's own keys of a
saved project. Name every key that belongs together, also an old key that a write replaces.

```js
const data = projectPluginData(project, ['notes', 'oldNotes']);
const notes = (await data.read())?.values.notes;
await data.update(saved => ({ notes: [...(saved.notes ?? []), 'new'] })); // Deletes `oldNotes`.
```

`read()` resolves to `{ projectId, values }`, or to `undefined` when the project is not registered. A key
that is not saved is absent from `values`. Check each value before you use it.

`update` takes a synchronous function and writes the file once, under the lock of the config. The function
gets the saved values and returns the full new set: a named key that is absent is deleted, and `undefined`
writes nothing. `update` resolves to what it saved, as `read()` does, or to `undefined` when it wrote
nothing. A key of Squawk's own project schema throws. No Squawk route sends these values to a browser, so a value can hold a
token. Your own routes decide what they send.

### Tasks

These helpers are in `/plugin/feature`:

- `setTaskOption(store, runId, option, value)` turns one of your new-task options on or off after the
  start, for a running or a finished task. `option` is the definition that you passed to
  `registerCockpitNewTaskOption`. The answer has `ok: false` and a `reason` when the server does not have
  the task, or when the task already holds 32 options.
- `openTaskQuestion(store, runId)` resolves to the question that a task waits on, or to `undefined`. Call it when
  you decide to send the question: an answer can close it later.
- `taskStatus(run, url, question?)` gives the task as `hsq task status` prints it, for data that leaves the
  cockpit.
- `componentAssets(import.meta.url)` gives the `entryPath` and `stylePath` of your components for
  `registerCockpitComponent`. A built plugin has `components.mjs`, and `components.css` when it has styles,
  beside its entry.
- `parseSemVer(text)` reads a strict semantic version, or gives `undefined`. `compareSemVer(a, b)` orders two
  parsed versions, with their prerelease parts: negative, zero or positive.

`squawkCommand()` from `/plugin` gives the POSIX shell command that starts the running Squawk, with each
part quoted. Use it in text for an agent, which can have no `hsq` on its `PATH`.

## Commands that call the cockpit

`@hearsay-tools/squawk/plugin/cli` gives a plugin command the address, errors and exit codes of `hsq task`.
It loads no HTTP server and no run store.

```js
import { EXIT, refuse, request, resolveCockpit, TaskCliError } from '@hearsay-tools/squawk/plugin/cli';

export async function run(argv, env) {
  try {
    const cockpit = await resolveCockpit(env, { repo: '.' }, undefined, 'no cockpit address');
    const result = await request(cockpit, '/notes');
    if (result.status !== 200) refuse(result);
    console.log(JSON.stringify(result.data));
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof TaskCliError)) throw error;
    console.log(JSON.stringify(error.body));
    return error.exitCode;
  }
}
```

- `resolveCockpit(env, { url, repo }, discover, message)` uses `HSQ_COCKPIT_URL` and `HSQ_PROJECT_ID`, then
  `url` or `HSQ_URL`, then the cockpit that serves the folder `repo`. `message` is the error when none of
  them is given. Pass `undefined` as `discover`; a test can pass its own function.
- For a command that a task must not run, call `resolveSessionCockpit(env)` when `HSQ_TASK_ID` is nonblank or
  `hasTaskSessionCredential(env)` is true. The session address knows that a task calls, and the cockpit
  refuses each route that a task cannot use.
- `request(cockpit, path, { method, body })` calls a route of the project. `refuse(result)` and
  `invalidResponse(what)` throw a `TaskCliError` with a `body` to print and an `exitCode`.
- `resolveTaskId(cockpit, address, operation)` resolves to the task ID of a Squawk code or an ID.
  `operation` names what you do with the task, for example `'inspect'`. `workerParent(run)`
  gives the task that started a worker.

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
built `dist/features/reports/` folder unchanged to `<config>/plugins/reports/`, or install a built
copy of [`plugins/reports/`](../plugins/reports/) with `hsq plugins install`. Restart Squawk
and check that `hsq plugins --json` lists `reports` once, with source `host` or `installed`. Normal
installs already bundle reports. Do not load two copies. See [ADR 0080](adr/0080-share-the-artifact-index-through-the-feature-kit.md)
for the index boundary and downgrade procedure.

## Load order and failures

- The bundled runners load first, then bundled features in ASCII folder-name order, then
  installed plugins in ASCII ID order, then host plugins in `<config>/plugins/` in ASCII
  folder-name order. Missing bundled features are valid; a present bundled feature that fails to
  import or register stops boot.
- Squawk applies a plugin's registrations only when its setup finishes with no error and no
  registration conflicts with an earlier one. Otherwise it applies none of them and skips the
  plugin. The cockpit still starts.
- For each skipped plugin, `hsq` writes one line to stderr:
  `[hsq] plugin "<name>" skipped: <error>`.
- Squawk also skips an installed plugin that you did not trust, whose files changed after you
  trusted it, whose installed release files are missing, or whose `engines.squawk` does not include
  the running version. Its ID stays reserved, so a folder in `<config>/plugins/` with the same name
  does not load in its place. Run `hsq plugins update <id>` to restore a missing or modified release
  from its recorded source (or to fetch a compatible version), and restart `hsq serve`.
- A runner's stored settings (default runner, models, accounts, disabled providers) stay on disk
  while its plugin does not load, and act again once it loads.

## See what loaded

- `hsq plugins` lists each loaded plugin with what it registered, and each skipped plugin with
  its full error. Each plugin has a source: `bundled`, `installed` or `host`. An installed plugin
  also shows its package source, version and trust state. `hsq plugins --json` prints the same
  report as JSON.
- `GET /api/v1/health` sends `plugins: { loaded, failed }`. A skipped plugin's `error` there is a
  short fixed text for the kind of failure; run `hsq plugins` on the host for the full error. A
  hosted cockpit sends no plugin paths.
- `hsq --help` loads runtime and lists core, bundled feature, installed and host plugin commands.
  It skips installed and host plugins quietly if home cannot be resolved, without preparing home.
  A plugin's command runs as `hsq <name>` like a built-in.
