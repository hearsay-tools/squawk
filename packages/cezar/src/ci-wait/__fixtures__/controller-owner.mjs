import '../../built-in-wait-kinds.testkit.ts';
import { installPluginResolveHook } from '../../plugin/resolve-hook.ts';
import { CiToolController } from '../controller.ts';

installPluginResolveHook();
await import('../../features/automations/agent-tools.testkit.ts');
await import('../tools.testkit.ts');
const controller = await CiToolController.start();
const refuse = async () => { throw new Error('No registration in lifetime fixture'); };
const session = controller.provision({ registerWait: refuse, cancelWait: refuse });
process.send(session);
// IPC control channel deliberately keeps the otherwise-unrefed owner alive.
process.on('message', () => {});
