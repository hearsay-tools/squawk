import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isAbsolute, relative, sep } from 'node:path';

/**
 * A smart-HTTP git server for tests: `git http-backend` behind a Node HTTP server on 127.0.0.1.
 * It serves the repositories under one root folder, so a test can fetch a local repository over
 * a remote transport. The backend reads no user or system git config.
 */
export interface GitHttpServer {
  /** The http URL of the repository at `repo`, a folder under the server root. */
  url(repo: string): string;
  close(): Promise<void>;
}

/** The CGI header block ends at the first blank line. */
function headerEnd(buffer: Buffer): { at: number; length: number } | undefined {
  const crlf = buffer.indexOf('\r\n\r\n');
  if (crlf !== -1) return { at: crlf, length: 4 };
  const lf = buffer.indexOf('\n\n');
  return lf === -1 ? undefined : { at: lf, length: 2 };
}

function writeCgiHeaders(head: string, res: ServerResponse): void {
  res.statusCode = 200;
  for (const line of head.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === 'status') res.statusCode = Number.parseInt(value, 10);
    else res.setHeader(name, value);
  }
}

function serveGit(root: string, backends: Set<ChildProcess>, req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const header = (name: string) => { const value = req.headers[name]; return typeof value === 'string' ? value : ''; };
  const child = spawn('git', ['http-backend'], {
    env: {
      PATH: process.env.PATH, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      REQUEST_METHOD: req.method ?? 'GET', PATH_INFO: decodeURIComponent(url.pathname), QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: header('content-type'), HTTP_CONTENT_ENCODING: header('content-encoding'), GIT_PROTOCOL: header('git-protocol'), REMOTE_ADDR: '127.0.0.1',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  backends.add(child);
  child.on('close', () => backends.delete(child));
  // An aborted request never ends the backend's stdin, so stop the backend with its response.
  res.on('close', () => child.kill());
  child.stdin.on('error', () => { /* the backend ended before it read the whole request */ });
  req.pipe(child.stdin);
  let head: Buffer | undefined = Buffer.alloc(0);
  child.stdout.on('data', (chunk: Buffer) => {
    if (head === undefined) { res.write(chunk); return; }
    head = Buffer.concat([head, chunk]);
    const end = headerEnd(head);
    if (end === undefined) return;
    writeCgiHeaders(head.subarray(0, end.at).toString('latin1'), res);
    res.write(head.subarray(end.at + end.length));
    head = undefined;
  });
  child.stdout.on('end', () => res.end());
  child.on('error', () => { res.statusCode = 500; res.end(); });
}

export async function startGitHttpServer(rootFolder: string): Promise<GitHttpServer> {
  const root = realpathSync(rootFolder);
  const backends = new Set<ChildProcess>();
  const server = createServer((req, res) => serveGit(root, backends, req, res));
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address() as AddressInfo;
  return {
    url: repo => {
      const inside = relative(root, realpathSync(repo));
      if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`${repo} is outside the git server root ${root}`);
      return `http://127.0.0.1:${port}/${inside.split(sep).join('/')}`;
    },
    close: async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
      await Promise.all([...backends].map(async backend => {
        const ended = once(backend, 'close');
        backend.kill();
        await ended;
      }));
    },
  };
}
