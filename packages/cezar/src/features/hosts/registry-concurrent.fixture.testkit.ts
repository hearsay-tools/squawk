import { Home } from '../../home/home.ts';
import { installPluginResolveHook } from '../../plugin/resolve-hook.ts';

// This child runs outside Vitest, so resolve plugin imports as boot does.
installPluginResolveHook();
const { addHost } = await import('./registry.ts');

const [root, prefix, countRaw] = process.argv.slice(2) as [string, string, string];
const home = Home.sandbox(root);
const count = Number(countRaw);
for (let i = 0; i < count; i++) {
  addHost(home, { sshAlias: `${prefix}-${i}` });
}
