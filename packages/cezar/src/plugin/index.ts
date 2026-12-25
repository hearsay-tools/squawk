/**
 * The public plugin entry, `@hearsay-tools/squawk/plugin` (spec 2026-11-24-plugin-loader-and-runner-kit).
 */
export type { SquawkPlugin, SquawkPluginApi } from './api.ts';
export type { RunnerDefinition } from '../core/runner-definition.ts';
export type { AgentToolDefinition, AgentToolResult, AgentToolRun, AgentToolSession } from '../ci-wait/tool-registry.ts';
export type { WaitKindRow, WaitKindRegistration, WaitLifecycle, WaitInputDescriptor, WaitDisplayContext, WaitRowActionContext, WaitRowActionResult } from '../workflows/run/wait-kind-registry.ts';
export type { StepKindDefinition, StepKindContext, StepKindOutcome } from '../workflows/step-kind-registry.ts';
export type { CapabilityContext, CapabilityDefinition } from '../core/capability-registry.ts';
export type { ExecutionPrepareContext, ExecutionProviderConfig, ExecutionProviderDefinition, ExecutionWrapContext, PreparedExecutionPolicy } from '../core/execution-policy-registry.ts';
export type {
  ForgeAppCredentials,
  ForgeAppPermissions,
  ForgeAvailability,
  ForgeCacheContextKey,
  ForgeCreatePullRequestInput,
  ForgeCreatePullRequestOutcome,
  ForgeDefinition,
  ForgeEnableAutoMergeInput,
  ForgeEnableAutoMergeResult,
  ForgeEnqueueInput,
  ForgeEnqueueResult,
  ForgeListOptions,
  ForgeLogin,
  ForgeLoginApp,
  ForgeLoginEnvironment,
  ForgeLoginIdentity,
  ForgeOpenInput,
  ForgeProjectLogin,
  ForgeUsedToken,
  ForgeMergeInput,
  ForgeMergeMethod,
  ForgeMergeResult,
  ForgePrChange,
  ForgePrDiffResult,
  ForgePrMergeState,
  ForgePrMergeStateResult,
  ForgePrOverview,
  ForgeProjectClient,
  ForgeProjectClientOptional,
  ForgePullRequest,
  ForgePullRequestIdentity,
  ForgeRemote,
  ForgeWebRefKind,
  ProjectLogins,
} from '../core/forge-registry.ts';
export type { RepoHandleDiscovery } from '../core/repo-handle-discovery.ts';
/** Throw it from a forge method to report a rate limit: pollers pause instead of failing. */
export { ForgeRateLimitedError } from '../core/forge-registry.ts';
/** Throw it from a project client's `prDiff` for a pull request the forge does not have. */
export { ForgePrNotFoundError } from '../core/forge-registry.ts';
export type {
  ForgeCheck,
  ForgeChecksObservation,
  ForgeFeedbackActorItem,
  ForgeFeedbackReadOptions,
  ForgeFeedbackReviewDelta,
  ForgeFeedbackThreadDelta,
  ForgeMergeProgress,
  ForgeMergeRequest,
  ForgeMergeState,
  ForgePrFeedbackDelta,
  ForgePrFeedbackFingerprint,
  ForgePrFeedbackObservation,
  ForgePrLifecycle,
  ForgePrWaitMethods,
  ForgeReviewDecision,
  ForgeReviewFingerprint,
  ForgeReviewThreadFingerprint,
  ForgeRunFailure,
  ForgeWorkflowRuns,
} from '../core/forge-pr-wait.ts';
/** Throw it from a forge's PR wait method to choose the wait error code. */
export { PrWaitError } from '../core/forge-pr-wait.ts';
export type { CliCommandDefinition, RootCommandContext, SubcommandRunner } from '../core/cli-registry.ts';
export type { CockpitSettingsField, CockpitSettingsSection, CockpitSettingsEmbeddedField } from '@open-mercato/cezar-contract/cockpit-items';
export type {
  CockpitComponentDefinition,
  CockpitNavigationDefinition,
  CockpitNewTaskOptionDefinition,
  CockpitPageActionDefinition,
  CockpitScreenDefinition,
  CockpitScreenEntityExists,
  CockpitSettingsFieldDefinition,
  CockpitSettingsSectionDefinition,
  CockpitTaskActionDefinition,
  CockpitTaskBadgeDefinition,
  CockpitTaskFilterDefinition,
  CockpitTaskLineDefinition,
  CockpitTaskRowLabelDefinition,
  CockpitTaskRowLabelOutput,
  CockpitTaskRowLabelProject,
  CockpitTaskRowLabelResolver,
  CockpitTaskSummary,
  CockpitTaskTabDefinition,
  CockpitTranscriptEventDefinition,
} from '../core/cockpit-places/index.ts';
export type {
  CockpitPageAction,
  CockpitScreenSubRoute,
  CockpitTaskAction,
  CockpitTaskTab,
  CockpitTaskTabGroup,
  CockpitTaskTabTarget,
} from '@open-mercato/cezar-contract/cockpit-items';
export type {
  HttpBundleRouteDefinition,
  HttpHandlerRouteDefinition,
  HttpRouteContext,
  HttpRouteDefinition,
  HttpRouteMethod,
  HttpRouteScope,
} from '../core/http-route-registry.ts';
export type {
  LiveTopicDefinition,
  LiveTopicPublisher,
  LiveTopicScope,
  ProjectLiveTopicDefinition,
  WorkspaceLiveTopicDefinition,
} from '../core/live-topic-registry.ts';
export type {
  ProjectPluginState,
  ResolvedProjectId,
  ServeBootContext,
  ServerForgePort,
  ServerHookDefinition,
  ServerPluginContext,
  ServerProjectEntry,
  ServerProjectFailure,
  ServerProjectHandle,
  ServerProjectManagerPort,
  ServerProjectStoreHandle,
  ServerStartContext,
  ServerUpgradeContext,
  ServerUpgradeRoute,
  ServerUpgradeRoutes,
  ServerWorkspaceEventsPort,
  ServerWorkspaceSummaryFeedPort,
} from '../core/server-hook-registry.ts';
export type { RunSlots, DeletionGate, DeletionGateContext, DeletionKind, ReclaimPreparation, ReclaimContext, RemovalCleanup, RemovalRelease } from '../runs/removal-slots.ts';
export type {
  LaunchCleanup,
  LaunchCockpitAddress,
  LaunchPartContext,
  LaunchPartContribution,
  LaunchPartDefinition,
  LaunchRunSnapshot,
  LaunchRunStore,
  LaunchSessionHandle,
  ResolvedLaunchParts,
} from '../core/launch-registry.ts';
export type {
  CompletionObligationBlocker,
  CompletionObligationContext,
  CompletionObligationDefinition,
} from '../core/completion-obligation-registry.ts';
export type {
  TaskSpawnContextOptions,
  TaskSpawnGateContext,
  TaskSpawnGateDefinition,
  TaskSpawnGateRefusal,
  TaskSpawnPreparedContext,
  TaskSpawnWorkspacePlanRequest,
  TaskSpawnWorkspaces,
} from '../core/task-spawn-registry.ts';
export type {
  ActivityRequestOptions,
  ActivityRequestRead,
  ActivityRequestReaderDefinition,
  ActivityRequestStore,
} from '../core/activity-requests-registry.ts';
export type {
  SessionRouteDefinition,
  SessionRouteEnv,
  SessionRouteHost,
} from '../core/session-route-registry.ts';
export type {
  FamilyReconcileParticipantDefinition,
  FamilyReconcileParticipantHandle,
  FamilyReconcileProject,
} from '../core/family-reconcile-registry.ts';
export type {
  AnyCardKindDefinition,
  CardCreateCheck,
  CardCreateContext,
  CardExecuteContext,
  CardExecutionResult,
  CardForgeServices,
  CardKindDefinition,
  CardOpenCheck,
  CardReconcileOutcome,
  CardUiContext,
} from '../core/card-kind-registry.ts';
/** Throw it from a card kind's `execute` to refuse a submit: the card stays open. */
export { CardSubmitRefusalError } from '../core/card-kind-registry.ts';
export type { FamilyReconcileContext, FamilyReconcileParticipant } from '../workflows/run/family-reconciler.ts';
export type { RunLifecycleHandlers, RunLifecycleHandler, RunLifecycleEvents, RunLifecycleEventType } from '../runs/lifecycle.ts';
export { squawkCommand } from '../home/squawk-command.ts';
export * from './runner-kit.ts';
