import { cockpitScreenEntityResponseSchema } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import type { RunnerSkillList } from '@open-mercato/cezar-api-client/contract/runner-skills'
import type {
  AgentConfigFileContent,
  AgentConfigListing,
  ChangesPayload,
  CockpitScreenEntityResponse,
  ConfigResponse,
  DeleteBranchesInput,
  DeleteBranchesResponse,
  DeleteWorkflowResponse,
  ParsedWorkflow,
  PlanResponse,
  ReclaimWorktreeResponse,
  ReclaimWorktreesResponse,
  RepoBranchResponse,
  RepoBranchesResponse,
  RepoCommitPayload,
  RepoPullBranchesResponse,
  RepoPullConfirmation,
  RepoPullInput,
  RepoPullResponse,
  RepoResponse,
  Runner,
  SaveWorkflowInput,
  SaveWorkflowResponse,
  SessionContextPreview,
  SessionContextPreviewRequest,
  SessionContextState,
  SetAgentConfigInput,
  SetConfigInput,
  SetConfigResponse,
  SetSessionContextInput,
  UiState,
  WorkflowsResponse,
  WorktreeFileEntry,
  WorktreesResponse,
} from '@open-mercato/cezar-api-client'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { FinishGithubAppRegistrationInput, FinishGithubAppRegistrationResponse, GithubAppOwnerResponse, GithubAppPermissionsResponse, GithubLoginResponse, SetGithubLoginInput, StartGithubAppInput, StartGithubAppResponse } from '@open-mercato/cezar-api-client/contract/github-login-requests'
import {
  repoPullBranchesResponseSchema,
  repoPullConfirmationSchema,
  repoPullResponseSchema,
} from '@open-mercato/cezar-api-client/contract/repo'
import {
  ApiError,
  cez,
  clientForHost,
  errorFor,
  init,
  parseJson,
  unwrap,
  unwrapValidated,
  type ReadOptions,
} from './client-core'

export async function getUiState(opts?: ReadOptions, scope = queryScope()): Promise<UiState> {
  return unwrap(
    await clientForHost(opts?.hostId).api.v1.p[':projectId']['ui-state'].$get(
      { param: { projectId: scope } },
      init(opts),
    ),
    '/ui-state',
  )
}

/** Merges server-side (the stored object spread under the patch) and answers the merged state. */
export async function putUiState(patch: UiState, scope = queryScope(), hostId?: string): Promise<UiState> {
  return unwrap(
    await clientForHost(hostId).api.v1.p[':projectId']['ui-state'].$put({
      param: { projectId: scope },
      json: patch,
    }),
    '/ui-state',
  )
}

export async function getWorkflows(opts?: ReadOptions): Promise<WorkflowsResponse> {
  return unwrap(
    await clientForHost(opts?.hostId).api.v1.p[':projectId'].workflows.$get(
      { param: { projectId: opts?.projectId ?? queryScope() } },
      init(opts),
    ),
    '/workflows',
  )
}

export async function getRunnerSkills(
  runner: Runner,
  account?: string | null,
  opts?: ReadOptions & { refresh?: boolean },
): Promise<RunnerSkillList> {
  return unwrap(
    await clientForHost(opts?.hostId).api.v1.p[':projectId']['runner-skills'].$get(
      { param: { projectId: opts?.projectId ?? queryScope() }, query: {
        runner, ...(account ? { account } : {}), ...(opts?.refresh ? { refresh: '1' as const } : {}),
      } },
      init(opts),
    ),
    '/runner-skills',
  )
}

export async function getRepo(
  opts?: ReadOptions,
  /** An explicit project scope (the Git section list); else `queryScope()`. */
  projectId?: string,
): Promise<RepoResponse> {
  return unwrap(
    await clientForHost(opts?.hostId).api.v1.p[':projectId'].repo.$get({ param: { projectId: projectId ?? queryScope() } }, init(opts)),
    '/repo',
  )
}

/** The Git view's classified branch list (issue 08 §B2): Not landed, Cleanup's branch card and
 *  All branches' class labels all read it. Never an error outside a repository (an empty list). */
export async function getRepoBranches(opts?: ReadOptions, projectId?: string): Promise<RepoBranchesResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].repo.branches.$get({ param: { projectId: projectId ?? queryScope() } }, init(opts)),
    '/repo/branches',
  )
}

/** Delete local branches (issue 08 §B3). The server re-classifies every name: `merged`/`empty` go
 *  in bulk, a `not-landed`/`orphan` branch only alone with `confirm` equal to its name. A 409
 *  (nothing deleted) throws an `ApiError` carrying the server's reason. */
export async function deleteRepoBranches(input: DeleteBranchesInput): Promise<DeleteBranchesResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].repo.branches.delete.$post({
      param: { projectId: queryScope() },
      json: input,
    }),
    '/repo/branches/delete',
  )
}

/** Local branches eligible for the Git header's pull target picker. */
export async function getRepoPullBranches(opts?: ReadOptions): Promise<RepoPullBranchesResponse> {
  return unwrapValidated(
    await cez.api.v1.p[':projectId'].repo.pull.$get(
      { param: { projectId: queryScope() } },
      init(opts),
    ),
    '/repo/pull',
    repoPullBranchesResponseSchema,
  )
}

/**
 * Switch to (when needed) and pull one local branch. A structured 409 is an expected decision
 * point for the UI, while every other refusal keeps the client-wide ApiError contract.
 */
export async function pullRepo(
  input: RepoPullInput,
  /** An explicit project scope (the Git section list); else `queryScope()`. */
  projectId?: string,
): Promise<RepoPullResponse | RepoPullConfirmation> {
  const response = await cez.api.v1.p[':projectId'].repo.pull.$post({
    param: { projectId: projectId ?? queryScope() },
    json: input,
  })
  // The route type knows only its own 200/409 answers. The transport can still receive any HTTP
  // status from a proxy or stale server, so keep that runtime fallback typed as the Response it is.
  const transport = response as Response
  const body = await transport.text()
  const parsed = parseJson(body)

  if (transport.status === 409) {
    const confirmation = repoPullConfirmationSchema.safeParse(parsed)
    if (confirmation.success) return confirmation.data
    throw errorFor(transport.status, transport.statusText, body)
  }
  if (!transport.ok) throw errorFor(transport.status, transport.statusText, body)
  if (parsed === undefined) {
    throw new ApiError(transport.status, `the Squawk server answered /repo/pull with a non-JSON body`)
  }
  const result = repoPullResponseSchema.safeParse(parsed)
  if (!result.success) {
    throw new ApiError(transport.status, `the Squawk server answered /repo/pull with an unexpected body`)
  }
  return result.data
}

/** Repo-view branch action (R5): switch to an existing branch, or create one (from `from` or
 *  HEAD) and switch. Invalid names, unknown start points and dirty-tree checkout conflicts
 *  all come back as 409 whose ApiError carries git's own reason. */
export async function createRepoBranch(
  input: { name: string; from?: string },
  /** An explicit project scope (the Git section list); else `queryScope()`. */
  projectId?: string,
): Promise<RepoBranchResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].repo.branch.$post({
      param: { projectId: projectId ?? queryScope() },
      json: input,
    }),
    '/repo/branch',
  )
}

/** The main working tree's structured uncommitted diff vs HEAD (R5 repo view). 409 (as an
 *  ApiError with the reason) when the server runs outside a git repository. */
export async function getRepoChanges(opts?: ReadOptions): Promise<ChangesPayload> {
  return unwrap(
    await clientForHost(opts?.hostId).api.v1.p[':projectId'].repo.changes.$get(
      { param: { projectId: opts?.projectId ?? queryScope() } },
      init(opts),
    ),
    '/repo/changes',
  )
}

/** One commit's structured diff (R5 repo view): `?structured=1` on the legacy commit route —
 *  additive, the text-blob answer stays for the legacy UI. 409 + reason for unknown shas. */
export async function getRepoCommit(sha: string, opts?: ReadOptions): Promise<RepoCommitPayload> {
  return unwrap(
    await cez.api.v1.p[':projectId'].repo.commit[':sha'].$get(
      { param: { projectId: opts?.projectId ?? queryScope(), sha: encodeURIComponent(sha) }, query: { structured: '1' } },
      init(opts),
    ),
    '/repo/commit/:sha',
  )
}

/** One file of the main checkout's working tree (`GET /repo/files`). */
export async function getRepoFile(path: string, opts?: ReadOptions): Promise<WorktreeFileEntry> {
  return unwrap(
    await cez.api.v1.p[':projectId'].repo.files.$get({ param: { projectId: opts?.projectId ?? queryScope() }, query: { path } }, init(opts)),
    '/repo/files',
  )
}

/** One file as commit `sha` holds it (`GET /repo/commit/:sha/file`). */
export async function getRepoCommitFile(sha: string, path: string, opts?: ReadOptions): Promise<WorktreeFileEntry> {
  return unwrap(
    await cez.api.v1.p[':projectId'].repo.commit[':sha'].file.$get(
      { param: { projectId: opts?.projectId ?? queryScope(), sha: encodeURIComponent(sha) }, query: { path } },
      init(opts),
    ),
    '/repo/commit/:sha/file',
  )
}

/** The Settings → Agent defaults knobs in one read (`GET /api/config`, additive R6 route). */
export async function getConfig(opts?: ReadOptions): Promise<ConfigResponse> {
  return unwrap(
    await clientForHost(opts?.hostId).api.v1.p[':projectId'].config.$get({ param: { projectId: opts?.projectId ?? queryScope() } }, init(opts)),
    '/config',
  )
}

/** Set/clear the agents' config knobs — base branch, default runner, system prompt, per-runner
 *  model presets (Settings → Agent defaults, R6 1.5). Merged into the raw config.json server-side so
 *  unrelated user keys survive; `null` clears a knob back to its default. */
export async function putConfig(
  patch: SetConfigInput,
  /** An explicit project scope (the Git section list); else `queryScope()`. */
  projectId?: string,
  hostId?: string,
): Promise<SetConfigResponse> {
  return unwrap(
    await clientForHost(hostId).api.v1.p[':projectId'].config.$put({
      param: { projectId: projectId ?? queryScope() },
      json: patch,
    }),
    '/config',
  )
}

/** The selected project's Cockpit and Agents logins, and the logins saved on this host. */
export async function getGithubLogin(opts: ReadOptions = {}): Promise<GithubLoginResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].github.login.$get({ param: { projectId: queryScope() } }, init(opts)),
    '/github/login',
  )
}

/** Check a login with GitHub, then save its folder or choose it for one setting of the project; or go back to the host login. */
export async function putGithubLogin(body: SetGithubLoginInput): Promise<GithubLoginResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].github.login.$put({ param: { projectId: queryScope() }, json: body }),
    '/github/login',
  )
}

const appParam = (appId: number) => ({ param: { projectId: queryScope(), appId: String(appId) } })

/** Save the login of an App whose key is on the host. */
export async function finishGithubApp(appId: number): Promise<GithubLoginResponse> {
  return unwrap(await cez.api.v1.p[':projectId'].github.login.apps[':appId'].finish.$post(appParam(appId)), '/github/login/apps/:appId/finish')
}

/** Delete the login, the key and the tokens of an App from the host. */
export async function deleteGithubApp(appId: number): Promise<GithubLoginResponse> {
  return unwrap(await cez.api.v1.p[':projectId'].github.login.apps[':appId'].$delete(appParam(appId)), '/github/login/apps/:appId')
}

/** What GitHub lets an App do in the selected project's repository. Each call asks GitHub. */
export async function getGithubAppPermissions(appId: number, opts: ReadOptions = {}): Promise<GithubAppPermissionsResponse> {
  return unwrap(await cez.api.v1.p[':projectId'].github.login.apps[':appId'].permissions.$get(appParam(appId), init(opts)), '/github/login/apps/:appId/permissions')
}

const registrations = () => cez.api.v1.p[':projectId'].github.login['app-registrations']
const projectParam = () => ({ param: { projectId: queryScope() } })

/** Whose repository a new App is for. Each call asks GitHub. */
export async function getGithubAppOwner(opts: ReadOptions = {}): Promise<GithubAppOwnerResponse> {
  return unwrap(await registrations().$get(projectParam(), init(opts)), '/github/login/app-registrations')
}

/** Begin a new App: the form that the browser posts to GitHub. */
export async function startGithubApp(json: StartGithubAppInput): Promise<StartGithubAppResponse> {
  return unwrap(await registrations().$post({ ...projectParam(), json }), '/github/login/app-registrations')
}

/** Exchange what GitHub sent back for the App and its key. */
export async function finishGithubAppRegistration(json: FinishGithubAppRegistrationInput): Promise<FinishGithubAppRegistrationResponse> {
  return unwrap(await registrations().finish.$post({ ...projectParam(), json }), '/github/login/app-registrations/finish')
}

/** The selected project's agent-owned config catalog and current file state. */
export async function getAgentConfig(opts: ReadOptions = {}): Promise<AgentConfigListing> {
  return unwrap(
    await cez.api.v1.p[':projectId']['agent-config'].$get(
      { param: { projectId: queryScope() } },
      init(opts),
    ),
    '/agent-config',
  )
}

/** One selected-project config file's raw contents and optimistic version. */
export async function getAgentConfigFile(
  id: string,
  opts: ReadOptions = {},
): Promise<AgentConfigFileContent> {
  return unwrap(
    await cez.api.v1.p[':projectId']['agent-config'][':id'].$get(
      { param: { projectId: queryScope(), id: encodeURIComponent(id) } },
      init(opts),
    ),
    `/agent-config/${encodeURIComponent(id)}`,
  )
}

/** Save inside the selected project scope; send() adds /api/p/:projectId. */
export async function putAgentConfigFile(
  id: string,
  body: SetAgentConfigInput,
): Promise<AgentConfigFileContent> {
  return unwrap(
    await cez.api.v1.p[':projectId']['agent-config'][':id'].$put({
      param: { projectId: queryScope(), id: encodeURIComponent(id) },
      json: body,
    }),
    `/agent-config/${encodeURIComponent(id)}`,
  )
}

/** The selected project's shared `context.yaml` and local `context.local.yaml` (hearsay-tools/squawk#4308, hearsay-tools/squawk#4341). */
export async function getSessionContext(opts: ReadOptions = {}): Promise<SessionContextState> {
  return unwrap(
    await cez.api.v1.p[':projectId']['session-context'].$get({ param: { projectId: queryScope() } }, init(opts)),
    '/session-context',
  )
}

/** Save `context.local.yaml` over the version the editor read; 409 on a newer disk version, 400 on problems. */
export async function putSessionContext(body: SetSessionContextInput): Promise<SessionContextState> {
  return unwrap(
    await cez.api.v1.p[':projectId']['session-context'].$put({ param: { projectId: queryScope() }, json: body }),
    '/session-context',
  )
}

/** Render a draft for one role without saving it. */
export async function postSessionContextPreview(body: SessionContextPreviewRequest, opts: ReadOptions = {}): Promise<SessionContextPreview> {
  return unwrap(
    await cez.api.v1.p[':projectId']['session-context'].preview.$post({ param: { projectId: queryScope() }, json: body }, init(opts)),
    '/session-context/preview',
  )
}

/** Chain-from-prompt: the planner proposes 1–5 steps for the task. Degraded answers come back
 *  as a one-step plan with `fallback: true`, never as an error — only transport/validation fail. */
export async function postPlan(task: string, projectId: string, agentProfile?: string | null, hostId?: string): Promise<PlanResponse> {
  return unwrap(
    await clientForHost(hostId).api.v1.p[':projectId'].plan.$post({
      param: { projectId },
      json: { task, ...(agentProfile ? { agentProfile } : {}) },
    }),
    '/plan',
  )
}

/** Check whether a plugin screen sub-route entity exists in the target project. */
export async function getCockpitScreenEntity(
  screenId: string,
  path: string,
  params: Readonly<Record<string, string>>,
  opts?: ReadOptions,
): Promise<CockpitScreenEntityResponse> {
  return unwrapValidated(
    await clientForHost(opts?.hostId).api.v1.p[':projectId'].cockpit['screen-entity'].$get(
      {
        param: { projectId: opts?.projectId ?? queryScope() },
        query: { ...params, screenId, path },
      },
      init(opts),
    ),
    '/cockpit/screen-entity',
    cockpitScreenEntityResponseSchema,
  )
}

/** Save an approved plan as a reusable chain. A 409 carries `exists: true` on the ApiError —
 *  ask the user, then retry with `overwrite: true`. */
export async function createWorkflow(input: SaveWorkflowInput, projectId: string, hostId?: string): Promise<SaveWorkflowResponse> {
  return unwrap(
    await clientForHost(hostId).api.v1.p[':projectId'].workflows.$post({
      param: { projectId },
      json: input,
    }),
    '/workflows',
  )
}

/** Import support for the builder (spec 012): the server parses + validates pasted workflow
 *  YAML (either form) and answers the normalized definition. */
export async function parseWorkflow(yaml: string): Promise<ParsedWorkflow> {
  return unwrap(
    await cez.api.v1.p[':projectId'].workflows.parse.$post({
      param: { projectId: queryScope() },
      json: { yaml },
    }),
    '/workflows/parse',
  )
}

/** Delete a saved workflow file (spec 012 follow-up). Built-ins answer 400 — they have no
 *  file and always come back. */
export async function deleteWorkflow(name: string): Promise<DeleteWorkflowResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].workflows[':name'].$delete({
      param: { projectId: queryScope(), name: encodeURIComponent(name) },
    }),
    `/workflows/${encodeURIComponent(name)}`,
  )
}

/** The worktree management panel (#483): every materialized task worktree with disk usage,
 *  retention state, the total, and the current keep-limit. */
export async function getWorktrees(
  opts?: ReadOptions,
  /** An explicit project scope (the Git section list); else `queryScope()`. */
  projectId?: string,
): Promise<WorktreesResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].worktrees.$get(
      { param: { projectId: projectId ?? queryScope() } },
      init(opts),
    ),
    '/worktrees',
  )
}

/** "Reclaim now": force the retention enforcer to reclaim over-limit finished worktrees
 *  (directory only — branch kept). Returns the reclaimed run ids. Always 200. */
export async function reclaimWorktrees(opts?: { discardWork: true; runIds: string[] }): Promise<ReclaimWorktreesResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].worktrees.reclaim.$post({
      param: { projectId: queryScope() },
      json: opts ? { discardWork: true, runIds: opts.runIds } : {},
    }),
    '/worktrees/reclaim',
  )
}

/** Cleanup's per-row Reclaim (issue 08 §B4): one finished run's worktree DIRECTORY, by
 *  retention's own rule. The branch is kept. 409 while the run is live or at review. */
export async function reclaimRunWorktree(runId: string, opts?: { discardWork?: boolean }): Promise<ReclaimWorktreeResponse> {
  return unwrap(
    await cez.api.v1.p[':projectId'].worktrees[':runId'].reclaim.$post({
      param: { projectId: queryScope(), runId: encodeURIComponent(runId) },
      json: opts?.discardWork ? { discardWork: true } : {},
    }),
    `/worktrees/${encodeURIComponent(runId)}/reclaim`,
  )
}
