import { previewSessionHandlers } from './tool-session.ts';
import { productEnvEntries } from '../../core/product-env.ts';
import { previewStopResult } from './registration.ts';
import { previewInvalidInput, previewOversized, previewRefusal } from './tool-errors.ts';
import { servedPreviewEnabled } from './runtime.ts';
import { previewStopRequestSchema, previewStopResultSchema, previewServeRequestSchema, previewServeResultSchema } from '@hearsay-tools/squawk/plugin/contract/preview';
import type { AgentToolDefinition } from '../../ci-wait/tool-registry.ts';

import { PREVIEW_TOOL, PREVIEW_STOP_TOOL, formatPreviewTool, formatPreviewStopTool } from './tools.ts';
import { bind, metadata } from '../../ci-wait/tool-definition.ts';

/** Catalog slot: after the core lifecycle tools (10), before the session task tools (30). */
export const PREVIEW_AGENT_TOOL_ORDER = 20;

export const previewAgentTools: AgentToolDefinition[] = [
  { ...metadata(PREVIEW_TOOL, previewServeResultSchema, formatPreviewTool), ...bind(previewServeRequestSchema, async (h, input, signal) => h.registerPreview ? previewServeResultSchema.parse(await h.registerPreview(input, signal)) : previewRefusal('headless')),
    order: PREVIEW_AGENT_TOOL_ORDER, sessionHandlers: previewSessionHandlers,
    // The effective bit under both prefixes: an omitted `0` would turn the tools back on in a default-on child.
    sessionEnv: env => productEnvEntries('PREVIEW', servedPreviewEnabled(env) ? '1' : '0'),
    enabled: servedPreviewEnabled, envNames: () => ['HSQ_PREVIEW'], maxBodyBytes: 16_384,
    invalid: previewInvalidInput, oversized: previewOversized, disabled: () => previewRefusal('preview_disabled'), unavailable: () => previewRefusal('unavailable') },
  { ...metadata(PREVIEW_STOP_TOOL, previewStopResultSchema, formatPreviewStopTool), ...bind(previewStopRequestSchema, async (h, input, signal) => h.stopPreview ? previewStopResultSchema.parse(await h.stopPreview(input, signal)) : previewStopResult('headless')),
    order: PREVIEW_AGENT_TOOL_ORDER, enabled: servedPreviewEnabled, maxBodyBytes: 16_384, invalid: () => previewStopResult('invalid_input'), oversized: () => previewStopResult('invalid_input'), disabled: () => previewStopResult('preview_disabled'), unavailable: () => previewStopResult('unavailable') },
];
