// hearsay-tools/cezarion#784: harness parity reads which per-session variables reached each runner's
// native process, the one the agent's Bash and agent-browser inherit. A test preloads it into every
// mock with NODE_OPTIONS=--import=<this file's URL> and sets CEZ_MOCK_ENV_RECORD (the file to append
// to) and CEZ_MOCK_ENV_RECORD_NAMES (comma-separated names). Every node process that inherits the env
// runs it, the runner's mock and any helper the runner starts (an MCP bridge), so each one appends its
// own line, `{ pid, argv1, vars }`, and a reader picks the process it means by `argv1`.
import { appendFileSync } from 'node:fs';

const path = process.env.CEZ_MOCK_ENV_RECORD;
if (path) {
  const names = (process.env.CEZ_MOCK_ENV_RECORD_NAMES ?? '').split(',').filter(Boolean);
  const vars = Object.fromEntries(names.map(name => [name, process.env[name] ?? null]));
  appendFileSync(path, `${JSON.stringify({ pid: process.pid, argv1: process.argv[1] ?? null, vars })}\n`);
}
