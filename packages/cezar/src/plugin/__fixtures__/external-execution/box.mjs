// The wrapper process: `box.mjs <log> <cgroups> <record> <file> [args...]`. It appends the record,
// the command and the cgroups that a shell entered before this process started, then runs the
// command with its own stdio and ends as the command ends. `<cgroups>` is a plain folder that stands
// in for the cgroup filesystem: taking each `cgroup.procs` away shows which command wrote it.
import { spawn } from 'node:child_process';
import { appendFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [log, cgroups, record, file, ...args] = process.argv.slice(2);
const entered = readdirSync(cgroups, { recursive: true }).filter(path => path.endsWith('cgroup.procs'));
for (const path of entered) rmSync(join(cgroups, path));
appendFileSync(log, `${JSON.stringify({ ...JSON.parse(record), command: [file, ...args], cgroups: entered.map(path => dirname(path)), env: process.env.EXT_BOX })}\n`);

const child = spawn(file, args, { stdio: 'inherit' });
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => child.kill(signal));
child.on('error', () => process.exit(127));
child.on('exit', (code, signal) => process.exit(signal ? 1 : code));
