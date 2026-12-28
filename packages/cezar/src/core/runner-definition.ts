import type { AgentRunner, AgentRunSpecSupport } from './agent-runner.ts';
import type { ManagedCliSource } from './managed-cli-source.ts';
import type { RunnerFacts } from './runner-facts.ts';
import type { BackendModelMap } from './model-identity.ts';
import type { AgentModelSettingsStrategy } from './runner-model-settings.ts';
import type { ModelOption, ModelDiscoveryContext } from './runner-model-catalog.ts';
import type { SkillCatalog } from './runner-skill-catalog.ts';
import type { SkillDiscoveryOptions } from './skill-probe.ts';
import type { RunnerConfigFile } from './runner-config-files.ts';
import type { ProviderCommandResult, ProviderConnectionState } from './provider-auth.ts';
import type { RunnerAgentConfig, RunnerEntry, RunnerModelPreset } from '@open-mercato/cezar-contract/runners';

/**
 * Everything Squawk knows about one runner, in one object (spec 2026-11-18-runner-definitions).
 * Each runner's `runners/<id>/definition.ts` exports one, made with `defineRunner`, and an entry
 * registers it with `registerRunner` (`core/runner-registry.ts`). Plain data sits in the object;
 * the adapter loads on demand through `loadAdapter`. A definition module imports only types and
 * data, so importing it loads no adapter until `loadAdapter` runs. Later slices add parts.
 */
export interface RunnerDefinition {
  /** The runner id. */
  readonly id: string;
  /** What the runner's wire can do (`RunnerFacts`). */
  readonly facts: RunnerFacts;
  /** Imports the adapter module and builds a new runner. */
  loadAdapter(): Promise<AgentRunner>;

  // Facts, spec support, detection, CLI and install source (slice B1).
  /** Which `AgentRunSpec` fields the runner's wire honors. The adapter class reads the same data file. */
  readonly specSupport: AgentRunSpecSupport;
  /** How the host probe finds the runner's CLI and reads its version. Core runs the probe. */
  readonly detection: RunnerDetection;
  /** How a terminal starts the runner's CLI, and where the installer gets it. */
  readonly cli: RunnerCli;

  // Models, skills, config files and extra tools (hearsay-tools/squawk#3895).
  /** The model presets, the model id map and the reader of the native default model. */
  readonly models: RunnerModels;
  /** Imports the runner's model catalog adapter, which lists the models its CLI offers. */
  loadModelCatalog(): Promise<(options: { cwd: string } & ModelDiscoveryContext) => Promise<ModelOption[]>>;
  /** Runners whose native build/auth controls the list can invalidate before the ordinary TTL. */
  loadModelCatalogKey?(): Promise<(options: ModelDiscoveryContext) => Promise<string>>;
  /** Imports the runner's skill list adapter, which lists the skills its CLI sees. */
  loadSkillCatalog(): Promise<(options: SkillDiscoveryOptions) => Promise<SkillCatalog>>;
  /** The native config files that Settings → Agent config shows, and the runner's pane there. */
  readonly configFiles: RunnerConfigFiles;
  /** Extra tools unioned onto the default when a step does not set allowedTools. */
  readonly extraTools: readonly string[];

  // Login, accounts, home paths and environment (hearsay-tools/squawk#3894).
  /** Login and auth-status data (the `login` part). */
  readonly login: RunnerLogin;
  /** Imports the runner's status parser (`runners/<id>/login-probe.ts`). */
  loadLogin(): Promise<RunnerLoginStatus>;
  /** Optional native browser sign-in; no terminal command is invented for an ACP-only CLI. */
  loadBrowserSignIn?(): Promise<(accountHome?: string) => Promise<RunnerBrowserSignIn>>;
  /** Account folder layout, profile markers, home slot (the `accounts` part). */
  readonly accounts: RunnerAccounts;
  /** The environment allow-list prefixes (the `env` part). */
  readonly env: RunnerEnv;

  // The native mock and its scenario adapter (hearsay-tools/squawk#3899).
  /** The runner's native mock script and the prompts that drive it, for tests and lint (the `mock` part). */
  readonly mock: RunnerMock;

  // Display (hearsay-tools/squawk#3897).
  /** How the cockpit and server messages name the runner. Plain JSON: `GET /api/v1/runners` sends it as it is. */
  readonly display: RunnerDisplay;
}

/**
 * A runner's native mock (the `mock` part): the script in `packages/cezar/scripts/`, the variable
 * that points the runner at it, and the prompt each shared parity scenario sends it. Plain data in
 * `runners/<id>/mock.ts`. `core/skill-probe.ts` and the parity kit read it from the registry, and
 * `lint/mock-scenario-boundary.ts` parses `script` from the source of `runners/<id>/mock.ts`.
 */
export interface RunnerMock {
  /**
   * The mock script's file name in `packages/cezar/scripts/`. Runner dry-run code and
   * `core/skill-probe.ts` resolve it through `nativeMockPath(mock)`
   * (`@hearsay-tools/squawk/plugin/runtime`), which resolves `script` against the running
   * installation's `scripts/` folder and throws an error naming the script when absent.
   */
  readonly script: string;
  /** Permission-policy runners prove tool admission through recorded native responses. */
  readonly toolGrantObservation?: 'permission-policy';
  /** ACP idle session/prompt replies are turn completion, not an independent receipt
   * (Antigravity CLI cli-prompt-*.ndjson in its recorded fixtures). The turn's first agent work
   * acknowledges the prompt, so the mock's `hold-ack` holds only the turn end and its
   * `hold-response` holds the acknowledgement. */
  readonly promptResponseEndsTurn?: true;
  readonly defaultApprovalEcho?: string;
  /** The env var the runner reads to locate its binary; a test points it at the mock script. */
  readonly binEnv: string;
  /** Every human ask wire this runner exposes; squawk_ask when it has no native one. */
  readonly askResumeCases: readonly { kind: string; scenario: 'ask-resume'; answer: string; header?: string }[];
  /**
   * Scenario name -> the prompt text this runner's mock answers it with. The names are the parity
   * kit's `ScenarioName`s; `parity-classes.test.ts` checks each. The kit adds the `cezar-ask` and
   * `cezar-wait` prompts, which every mock answers the same way.
   */
  readonly scenarios: Readonly<Record<string, string>>;
  /** Scenario for rows that specifically require a native ask. Defaults to ask. */
  readonly nativeAskScenario?: 'ask' | 'ask-resume';
  /** P1: the option to pick (matched case-insensitively against its label) and the text the
   *  mock echoes once that native reply arrives. Required with `scenarios.approval`. */
  readonly approvalDecisions?: readonly { pick: string; echo: string }[];
  /** P6: the text the mock echoes once Squawk refuses its malformed request. Required with
   *  `scenarios['approval-malformed']`. */
  readonly malformedApprovalEcho?: string;
  /** P7: the text the mock sends once it settled its own early approval request. Required with
   *  `scenarios['permission-classify']`. */
  readonly selfSettledApprovalEcho?: string;
  /**
   * Where the mock keeps the sessions it resumes, for a mock that resumes only a session it knows
   * (a GET of an unknown id answers 404). `env` points the mock at a store file; without it the
   * mock uses `HSQ_MOCK_ARGS_FILE` plus `argsFileSuffix`. The file holds
   * `{ seq, sessions: { [id]: { id, title, prompts, permission? } } }`. Absent: the mock resumes any id.
   */
  readonly sessionStore?: { readonly env: string; readonly argsFileSuffix: string };
  /** Fixed native session id the mock binds its turn events to on resume (e.g. Codex `th_mock_1`).
   *  Absent: the mock binds to `PINNED_SESSION_ID`. */
  readonly resumeSessionId?: string;
  /** True when `step-default` bypasses the CLI allowlist so extension tools stay active (Pi's
   *  `--no-builtin-tools`). Selects the extra `step-default`/`empty` tool-admission cells. */
  readonly defaultToolsBypassAllowlist?: true;
  /** True when the wire can report restored history on a fresh start without `--resume` (OMP's
   *  `get_state.messageCount` implicit `autoResume`), running S21 live instead of exempt. */
  readonly implicitAutoResume?: true;
  /**
   * How a resume reaches a session this mock does not hold, so the runner opens a fresh one
   * (`fallback-bootstrap` in `core/runner-skill-trigger.testkit.ts`). `unknown-id`: an id the
   * mock's store lacks. `empty-file`: an empty session file. `env` is set on that launch. Absent:
   * the mock resumes any id, so no resume opens a fresh session and the row does not apply.
   */
  readonly missingSession?: { readonly session: 'unknown-id' | 'empty-file'; readonly env?: Readonly<Record<string, string>> };
  /**
   * Scenario name -> the variables the mock reads for a scenario that no prompt can drive (it acts
   * before the first prompt, at start). The parity kit sets them on that scenario's launch;
   * `{cwd}` in a value stands for the session's working directory.
   */
  readonly scenarioEnv?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * Parity cells this runner's wire cannot carry, by criterion id: how the matrix pins each and
   * why. The parity kit's `PARITY_EXEMPTIONS` adds them to the rows it selects by facts. A row
   * the kit selects by facts with a runner-specific reason (A9) reads that reason here.
   */
  readonly parityExemptions?: Readonly<Record<string, RunnerParityExemption>>;
}

/** One parity cell a runner's wire cannot carry; the parity kit's `ExemptionKind` says how each kind is pinned. */
export interface RunnerParityExemption {
  readonly kind: 'capability-absent' | 'scenario-unconstructible';
  /** Why this runner's wire cannot carry the cell. Never "not implemented yet". */
  readonly reason: string;
}

/**
 * The `display` part: a `GET /api/v1/runners` entry without its id, its model presets (the `models`
 * part) and its agent config pane (the `configFiles` part).
 */
export type RunnerDisplay = Omit<RunnerEntry, 'id' | 'models' | 'agentConfig'>;

/** A runner's `configFiles` part: its native files and the pane that groups them. Plain data. */
export interface RunnerConfigFiles {
  /** The native config files that Settings → Agent config shows, in presentation order. A file
   *  that several runners read is one shared object in each of their lists; the catalog lists it
   *  once, with each runner that lists it as a reader. */
  readonly files: readonly RunnerConfigFile[];
  /** The runner's tab in Settings → Agent config: its name, notes and groups. The cockpit filters
   *  the agent config route's files into the groups by each file's `runners` and `kind`. */
  readonly agentConfig: RunnerAgentConfig;
}

/** A runner's model data: plain data in `runners/<id>/models.ts`. */
export interface RunnerModelData {
  /** false: expensive live discovery is picker-only, never part of task/worker admission. */
  readonly catalogAtAdmission?: boolean;
  /**
   * The model picker's fallback suggestions, in order, before host discovery answers. The first is
   * auto (`id: ''`). The cockpit reads them from `GET /api/v1/runners`.
   */
  readonly suggested: readonly RunnerModelPreset[];
  /**
   * Retired model ids: no presets any more, but another runner still refuses them as known
   * foreign ids (`modelConflictsWithRunner` in the cockpit).
   */
  readonly retired: readonly string[];
  /**
   * Known preset ids, for mismatch checks (`core/model-presets.ts`). This is not a whitelist:
   * unknown custom ids remain valid. OpenCode uses native discovery plus a structural guard.
   */
  readonly known: readonly string[];
  /** How a model id maps to a provider and to the wire (`core/model-identity.ts`). */
  readonly idMap: BackendModelMap;
  /**
   * The provider quota pool a named model draws on, when one account holds several pools that
   * close apart (hearsay-tools/squawk#4343). A usage-limit hold then closes only that pool.
   * Undefined, or no function: the runner cannot name the pool, so the hold closes the account.
   */
  readonly quotaPool?: (model: string) => string | undefined;
}

/** A runner's `models` part: its model data and the reader of its native default model. */
export interface RunnerModels extends RunnerModelData {
  /** Imports the runner's native-settings policy: vendor precedence, environment and provider. */
  loadSettings(): Promise<AgentModelSettingsStrategy>;
}

/** How the host probe finds a runner's CLI (`detectEnvironment`, `core/backend-detect.ts`). */
export interface RunnerDetection {
  /** The CLI's name on PATH. */
  readonly binary: string;
  /** The executable the host configured through the runner's `*_BIN` setting, if any. It replaces `binary`. */
  readonly binOverride: () => string | undefined;
  /**
   * Where the CLI is when no override is set and `binary` on PATH is not it: a managed install, or
   * another name on PATH. Each candidate it returns is already known to be this CLI.
   */
  readonly locate?: () => string | undefined;
  /**
   * What `DRY_RUN=1` reports. `always`: the bundled mock stands in, so the CLI counts as present
   * without a spawn. `unless-bin-override`: the same, except that an explicit `binOverride`
   * outranks the mock in the runner, so the probe still spawns it.
   */
  readonly dryRun: 'always' | 'unless-bin-override';
  /**
   * A version line the CLI must print. A binary whose `--version` output does not match is not
   * this CLI (a shell wrapper or an unrelated tool on PATH), and the probe reports it absent.
   */
  readonly banner?: { readonly pattern: RegExp; readonly label: string };
  /** A check beyond the banner that a resolved executable is this CLI, such as its help text. */
  readonly identify?: (bin: string) => Promise<boolean>;
  /** First capture is the version in a multiline banner. Identity still checks the full banner. */
  readonly versionPattern?: RegExp;
  /** The hint that goes with a CLI that answered. */
  readonly availableHint: string;
  /** The hint that goes with a CLI that did not answer. */
  readonly missingHint: string;
}

/**
 * How a terminal starts each runner's own CLI, the take-over command of "Open in terminal" and
 * the cockpit's copyable resume line (hearsay-tools/squawk#3642), and where the installer gets it.
 */
export interface RunnerCli {
  /** false for protocol-only servers with no interactive terminal takeover. */
  readonly interactive?: false;
  /**
   * The executable a terminal runs. `path-name`: the CLI's name on PATH. `configured`: the
   * executable the server resolves from its `HSQ_*_BIN` override, so only the server can spell it.
   */
  readonly terminalExecutable: { readonly kind: 'path-name'; readonly name: string } | { readonly kind: 'configured'; readonly resolve: () => string };
  /** The arguments that reopen a recorded session, after the executable. */
  readonly resumeArgs: (sessionId: string) => string;
  /** Where the installer gets the CLI: an npm package, a site the operator installs from, or nowhere it knows. */
  readonly installSource: { readonly npm: string } | { readonly site: string; readonly label: string } | { readonly managed: ManagedCliSource } | null;
  /** The "Open in" menu entry (`cli:<id>`) that hands a session to this CLI: its label and its icon key. */
  readonly openTarget: { readonly label: string; readonly icon: string };
}

/** Login and auth status (the `login` part, spec 2026-11-18-runner-definitions): the data half of
 *  a `DESCRIPTORS` entry from `core/provider-auth.ts`, read by `ProviderAuthService`. */
export interface RunnerLoginData {
  /** Args that ask the CLI whether it is logged in. */
  readonly statusArgs: readonly string[];
  /** Args that log the CLI in. null means no terminal sign-in command exists. */
  readonly loginArgs: readonly string[] | null;
  /** Shown when the CLI is not installed. */
  readonly installHint: string;
  /** A larger output ceiling for a status command whose output grows with the user's setup. */
  readonly maxBuffer?: number;
}

/** {@link RunnerLoginData} plus the code half: the executable resolution. */
export interface RunnerLogin extends RunnerLoginData {
  /** The auth probe's executable, honoring the runner's `HSQ_*_BIN` override. Code, not data:
   *  it stays in the definition (`runners/<id>/definition.ts`) so its `productEnv` read keeps a
   *  literal suffix (cez/product-env-read). */
  executable(): string;
}

/** The code half of `login`: how a CLI's answer becomes a connection state. Loads from
 *  `runners/<id>/login-probe.ts`, so a definition module imports no parser code. */
export interface RunnerLoginStatus {
  /** An installed CLI may need credential presence checked outside its version output.
   * Receives the same account environment as its native status command. Never returns secrets. */
  inspect?(result: ProviderCommandResult, env: NodeJS.ProcessEnv): Promise<ProviderConnectionState | null>;
  parse(result: ProviderCommandResult): ProviderConnectionState | null;
  /** Explain the detected authentication mode without returning credentials. */
  hint?(env: NodeJS.ProcessEnv, status: ProviderConnectionState): string | undefined;
  requiresAccountHome?(env: NodeJS.ProcessEnv): boolean;
}

export interface RunnerBrowserSignIn {
  readonly url: string;
  readonly completion: Promise<void>;
  redirect(url: string): Promise<void>;
  close(): Promise<void>;
}

/** How one runner lays out an account, declared once per runner. Moved verbatim from
 *  `core/agent-profiles.ts` (`AccountLayout`). */
export interface AccountLayout {
  /**
   * The variable Squawk sets to the account folder so the CLI opens that login. null: the provider
   * carries no named accounts.
   */
  readonly envVar: string | null;
  /** Additional child-home variables, each relative to the selected account folder. */
  readonly envPaths?: Readonly<Record<string, string>>;
  /**
   * Whether a worker binding of the default account pins its discovered home. false: the default
   * spawns bare and follows the host env. A machine where the agent never ran has no home to pin.
   */
  readonly defaultBindsHome: boolean;
  /**
   * Where the login state file sits for the discovered home. `beside-home`: next to it (Claude's
   * `.claude.json`, see `claudeStateFilePath`), so a worker binds the home the child env resolves
   * and records that layout. `in-home`: inside the account folder.
   */
  readonly stateFile: 'in-home' | 'beside-home';
}

/** The data half of the `accounts` part (spec 2026-11-18-runner-definitions): account relocation,
 *  profile markers and the home slot, plain data in `runners/<id>/accounts.ts`. */
export interface RunnerAccountsData {
  /** How this runner lays out an account. */
  readonly layout: AccountLayout;
  /** What the agent drops into its home on first login. Any one is enough. */
  readonly dirMarkers: readonly string[];
  /** The key of this runner's home in `AgentHomePaths`, which `agentHomePaths()` (paths.ts) builds
   *  from the registered runners. No two registered runners share one. */
  readonly homeSlot: string;
}

/** {@link RunnerAccountsData} plus the code half: where the runner's default home resolves. */
export interface RunnerAccounts extends RunnerAccountsData {
  /**
   * The runner's default home under `env`, honoring the variables its vendor documents. `userHome`
   * is `HOME`, else `USERPROFILE`, else the OS user home. Code, not data: it stays in the definition
   * (`runners/<id>/definition.ts`), and `agentHomePaths()` calls it per read so env changes apply.
   */
  homeDir(env: NodeJS.ProcessEnv, userHome: string): string;
  /**
   * The files and folders outside the task's directories that the runner's CLI uses under `env`, for
   * a plugin that isolates the CLI (ADR 0090). Absolute; a path may not exist. Absent: `homeDir`,
   * read and write.
   */
  sandboxPaths?(env: NodeJS.ProcessEnv, userHome: string): RunnerSandboxPaths;
}

/** What a runner's CLI needs from the host. It holds no executable: a plugin gets that per launch. */
export interface RunnerSandboxPaths {
  readonly readOnly: readonly string[];
  readonly readWrite: readonly string[];
}

/** The environment allow-list prefixes (the `env` part, spec 2026-11-18-runner-definitions): the
 *  runner's row of `BACKEND_ALLOW_PREFIXES`, moved from `core/agent-env.ts`. */
export interface RunnerEnv {
  /** Per-backend auth/config the runner genuinely needs, by prefix. */
  readonly allowPrefixes: readonly string[];
  /** Runner-owned declarations for exact provider environment names in trusted user config. */
  readonly providerKeyFiles?: readonly {
    readonly path: string;
    readonly format: 'jsonc' | 'toml' | 'yaml';
    readonly collection: readonly string[];
    readonly fields: readonly string[];
    readonly pattern?: string;
  }[];
}

/** Declare one runner. */
export function defineRunner(definition: RunnerDefinition): RunnerDefinition {
  return definition;
}
