# Exports of the stable entries

These tables name each value that a [stable entry](plugins.md#stable-and-unstable-entries) exports: functions,
components, hooks, constants and classes. They do not name the types, because the declarations list them. Your editor
shows the fields and the parameters.

## `@hearsay-tools/squawk/plugin`

For the setup function and for runners, forges and card kinds. It also exports the types of
[each part](plugins.md#what-a-plugin-can-add).

| Export | Use |
| --- | --- |
| `z` | The Zod of Squawk, for your schemas |
| `squawkCommand` | The shell command that starts the running Squawk ([Tasks](plugins.md#tasks)) |
| `productEnv` | Reads the variable `HSQ_<name>` from an environment |
| `defineRunner` | Gives a runner definition its types |
| `agentHome`, `agentHomeDir`, `agentUserHome` | The home folder of an agent CLI from a list of homes or from a runner ID, and the user's home folder |
| `runnerSandboxPaths` | The host paths that a runner's CLI uses ([Execution providers](plugins.md#execution-providers)) |
| `PROJECT_AGENTS_FILE`, `EDITOR_PLUS_COMMIT_NOTE` | For the config files of a runner: the entry of the repository's `AGENTS.md`, and the note that a task reads the committed files |
| `MULTI_PROVIDER_PREFIXES` | The variables with model credentials, by prefix, for a runner that can use the models of many providers |
| `SQUAWK_SIDE_SPEC_SUPPORT` | The entries of `specSupport` that are the same for each runner |
| `ACP_SESSION_FACTS`, `ACP_SESSION_SPEC_SUPPORT` | Unstable: the facts and the entries of `specSupport` that `AcpAgentSession` sets for each [ACP runner](plugins.md#acp-runners) |
| `MOCK_BASELINE_PROMPT`, `COMMON_MOCK_SCENARIOS`, `STDIO_ASK_MOCK_SCENARIOS`, `PROVIDER_ERROR_MOCK_SCENARIOS`, `NATIVE_APPROVAL_MOCK_SCENARIOS` | The prompts that start each scenario of a runner's mock CLI |
| `ForgeRateLimitedError`, `ForgePrNotFoundError`, `PrWaitError` | The errors that a forge throws ([Outside forges](plugins.md#outside-forges)) |
| `CardSubmitRefusalError` | The error that refuses the answer to a card ([Card kinds](plugins.md#card-kinds)) |

## `@hearsay-tools/squawk/plugin/feature`

For routes and saved data ([Feature routes](plugins.md#feature-routes-and-contract-schemas)).

| Export | Use |
| --- | --- |
| `createWorkspaceRoutes`, `createProjectRoutes`, `createSessionRoutes` | A router for the routes of the workspace, a project or a task session |
| `queryZodValidator`, `jsonZodValidator`, `paramZodValidator` | Validate the query string, the JSON body or the route parameters |
| `runIdParamSchema` | The schema of the route parameter `id` of a task |
| `projectPluginData` | Your keys of a saved project ([Saved project keys](plugins.md#saved-project-keys)) |
| `setTaskOption`, `openTaskQuestion`, `taskStatus` | A task's options, open question and public status ([Tasks](plugins.md#tasks)) |
| `matchesRunSearch`, `RUN_SEARCH_FIELDS` | The search of the task list, and the fields that it reads |
| `cockpitNoteEventSchema` | The schema of a `cockpit.note` line in a transcript. It removes the fields that are not public |
| `artifactIndex` | The published files of a project ([Read published artifacts](plugins.md#read-published-artifacts)) |
| `componentAssets` | The files of your components for `registerCockpitComponent` |
| `parseSemVer`, `compareSemVer` | Read a semantic version, and order two of them ([Tasks](plugins.md#tasks)) |

## `@hearsay-tools/squawk/plugin/cli`

For commands ([Commands that call the cockpit](plugins.md#commands-that-call-the-cockpit)).

| Export | Use |
| --- | --- |
| `resolveCockpit`, `resolveSessionCockpit` | The cockpit that a command calls, for a user or for a task |
| `hasTaskSessionCredential` | Whether a task runs the command |
| `request` | Calls a route of the project |
| `refuse`, `invalidResponse`, `TaskCliError` | Stop the command with an error that it can print |
| `EXIT` | The exit codes of `hsq task` |
| `resolveTaskId`, `workerParent` | The task that an address names, and the task that started a worker |

## `@hearsay-tools/squawk/plugin/test`

For [tests](plugins.md#test-a-plugin-package).

| Export | Use |
| --- | --- |
| `createPluginTestHost` | Runs the server part of a plugin in a temporary project |
| `startPluginTestCockpit` | Starts a real cockpit with your plugin, for browser tests |

## `@hearsay-tools/squawk/plugin/contract/attention-constants`

| Export | Use |
| --- | --- |
| `TASK_STATES` | The states of a task, as the cockpit names them |
| `ATTENTION_RUNGS` | The detailed states that the cockpit shows, in order |
| `ATTENTION_BUCKETS`, `ATTENTION_RANK` | The groups that sort the tasks by urgency, and the rank of each group |

## `@hearsay-tools/squawk/plugin/contract/project-limits`

| Export | Use |
| --- | --- |
| `PROJECT_ID_PATTERN`, `PROJECT_NAME_PATTERN` | The form of a project's ID and of a new project's name |
| `PROJECT_TAGS_MAX`, `PROJECT_TAG_MAX_LENGTH` | The largest number of tags, and the longest tag |

## `@hearsay-tools/squawk/plugin/contract/zoned-time`

| Export | Use |
| --- | --- |
| `zonedParts`, `isoWeekday` | The date, the time and the weekday in a time zone; the weekday of a date, from 1 (Monday) to 7 |
| `zonedWallTimeToUtc`, `timeZoneOffsetMs` | The instant of a local time; the offset of a zone from UTC |
| `isValidTimeZone`, `localTimeZone` | Whether a time zone exists; the zone of this computer |

## `@hearsay-tools/squawk/cockpit-kit`

For screens and components ([Build and compose a screen](plugins.md#build-and-compose-a-screen)).

| Export | Use |
| --- | --- |
| `TablePage`, `ReadingPage`, `FormPage` | The page layouts for a list, a text and a form |
| `pageShellDensity`, `PageShellSparseFooter`, `PageShellActionButton` | The layout of a page with few items, its footer, and a button for the page header |
| `ListDetailScreen` | A complete page with a list, a search and a preview |
| `CenteredState` | A message in the middle of a page, for an empty list or an error |
| `Button`, `Input`, `Textarea`, `Label`, `Switch` | Form controls |
| `Select`, `SelectTrigger`, `SelectValue`, `SelectContent`, `SelectItem` | The parts of a select field |
| `SegmentedControl` | A choice between a few options that are all visible |
| `PickerPill`, `PickerPillGroup` | A compact choice with a menu, and a row of them |
| `Disclosure`, `DisclosureTrigger`, `DisclosureButton`, `DisclosureSummary`, `DisclosureContent` | The parts of a section that opens and closes |
| `Badge`, `Pill`, `ARCHIVED_STATUS` | Labels, a label with a status dot, and the status of an archived task |
| `CheckIcon`, `CopyIcon`, `CpuIcon`, `GithubIcon`, `InfoIcon`, `PlusIcon`, `RefreshCwIcon`, `SendIcon`, `SlidersHorizontalIcon`, `TerminalIcon`, `WorkflowIcon`, `ZapIcon` | Icons |
| `toast` | Shows a short message |
| `cn` | Joins CSS classes, and lets the last Tailwind class win |
| `relativeIn` | The time until an instant, such as `in 3h` |
| `productCommand` | The name of the Squawk command |
| `Link`, `useNavigate`, `useActiveProjectId` | Links and navigation in the current project, and the ID of that project |
| `isHostPrefixed` | Whether the page shows a remote host |
| `pluginApiRequest`, `ApiError` | Call your routes, and the error of a refused call |
| `useCapabilityAvailability`, `useCapabilityAvailable` | Whether the server has a capability: the state, or yes or no |
| `onWorkspaceEvent`, `onLiveReconcile` | Listen to the events of the server, and read your data again when the cockpit does |
| `useInvalidateCockpitQueries` | Makes the cockpit read its projects, tasks or settings again |
| `useConfig`, `useWorkflows` | The settings and the workflows of a project |
| `useRunners`, `useResolvedRunner`, `useRunnerAvailability`, `useRunnerModels` | The runners, the one that a saved name means, which ones are ready, and the models of a runner |
| `modelsForRunner`, `runnerPickerLabel`, `RUNNER_DEFAULT_LABEL` | The models and labels for a runner and model choice |
| `UnavailableRunnerLinks`, `agentCardPath` | Links to the settings of runners that are not ready, and the path of one. Use that path with `Link` of `react-router` |
| `CompletionControls`, `TaskAccessControls` | The switches of a new task: archive and merge after Done, workers and messages |
| `SpawnGrantLayers`, `spawnGrantDraft` | The editor of worker limits, and the functions that read and write its value |
| `SettingsField` | A row of a settings page |
| `useSettingsDraft`, `ImplicitSubmit` | Connect a form to the save bar of the settings page, and save it with Enter |
| `useSavedDraft`, `useSavedCue`, `sameJson` | A local copy of a saved value, the sign "Saved", and a comparison of JSON values |
| `useUnsentDraft` | Keeps a reload, or a key that opens another page, from losing the input of your component. A field with `type="search"` never counts |

## `@hearsay-tools/squawk/cockpit-kit/test`

For [tests of a screen](plugins.md#the-browser-test-kit).

| Export | Use |
| --- | --- |
| `renderWithCockpitKit`, `seedCockpitTestState` | Render a screen, and set the state of the cockpit around it |
| `SettingsDraftScope` | The save bar around a settings component |
| `trackTyping`, `hasUnsentInput` | Test `useUnsentDraft` |
| `cssRules` | The rules of a stylesheet |
