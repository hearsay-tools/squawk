import { Home } from '../../home/home.ts';
import { addHost } from './registry.ts';

const [root, prefix, countRaw] = process.argv.slice(2) as [string, string, string];
const home = Home.sandbox(root);
const count = Number(countRaw);
for (let i = 0; i < count; i++) {
  addHost(home, { sshAlias: `${prefix}-${i}` });
}
