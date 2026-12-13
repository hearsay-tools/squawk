import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessPreview } from '../../core/harness-parity-registrar.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { previewAgentTools } from './agent-tools.ts';
import { PreviewHost } from './host.ts';
import { previewLaunchPart } from './launch-part.ts';
import { closePreviewRuntime, previewRuntime, startPreviewRuntime } from './runtime.ts';

/**
 * The bundled Preview feature for the shared harness parity cells, which import no feature: its
 * tool names, and one session's CDP address from the feature's own launch part in a serve runtime
 * of the current process env. A runner's `harness-<runner>-session-parity.test.ts` passes it as
 * `scope.preview` and imports `features/preview/agent-tools.testkit.ts` first.
 */
export const previewHarness: HarnessPreview = {
  toolNames: previewAgentTools.map(tool => tool.name),
  async cdpSession(session, { runId, cockpitOrigin }) {
    const worktree = mkdtempSync(join(tmpdir(), 'cez-preview-parity-wt-'));
    const runtime = startPreviewRuntime({ home: testHome(), env: process.env, cockpitPort: () => undefined },
      home => new PreviewHost({ home, launchBrowser: async () => { throw new Error('R125 starts no browser'); } }));
    const store = { getRun: (id: string) => (id === runId ? { id, title: 'R125', worktreePath: worktree } : undefined), eventLog: { appendEvent: () => { throw new Error('R125 appends no event'); } } };
    const part = await previewLaunchPart.contribute({
      runId, dataDir: worktree, repoRoot: worktree, home: testHome(), env: {},
      store: store as never, cockpit: { origin: cockpitOrigin, projectId: 'parity' },
    });
    const endSession = part?.endsWithSession ? part.revoke : undefined;
    return {
      env: { ...session.env, ...part?.env },
      // As `provisionCiSession` composes it: the session's tools, then what ends with them.
      revoke: () => { session.revoke(); endSession?.(); },
      granted: token => runtime.host?.hasAgentGrant(token) ?? false,
      close: async () => {
        if (previewRuntime() === runtime) await closePreviewRuntime();
        rmSync(worktree, { recursive: true, force: true });
      },
    };
  },
};
