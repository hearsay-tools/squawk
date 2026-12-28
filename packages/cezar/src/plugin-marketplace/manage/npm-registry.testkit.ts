import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** An npm registry on loopback that the real npm installs from. */
export class NpmRegistry {
  private readonly versions = new Map<string, Map<string, Buffer>>();
  private readonly held: Array<() => void> = [];
  /** Keep every archive back after its first bytes, so a command stays in its download. */
  holdArchives = false;
  private readonly server = createServer((request, response) => { this.answer(decodeURIComponent(request.url!.slice(1)), response); });
  origin = '';

  async start(): Promise<this> {
    this.server.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    this.server.close();
    await once(this.server, 'close');
  }

  /** Publish the archive at `path`, and make it the latest version. */
  publish(name: string, version: string, path: string): void {
    this.versions.set(name, (this.versions.get(name) ?? new Map<string, Buffer>()).set(version, readFileSync(path)));
  }

  /** The integrity that npm records for a published version. */
  integrity(name: string, version: string): string {
    return `sha512-${createHash('sha512').update(this.versions.get(name)!.get(version)!).digest('base64')}`;
  }

  get downloads(): number {
    return this.held.length;
  }

  releaseArchives(): void {
    this.holdArchives = false;
    for (const release of this.held.splice(0)) release();
  }

  private answer(path: string, response: ServerResponse): void {
    const [name, archive] = path.split('/-/') as [string, string | undefined];
    const versions = this.versions.get(name);
    if (!versions) return void response.writeHead(404).end('{}');
    if (archive === undefined) return void response.end(JSON.stringify(this.document(name, versions)));
    const bytes = versions.get(archive.replace('.tgz', ''))!;
    if (!this.holdArchives) return void response.end(bytes);
    response.writeHead(200, { 'content-length': bytes.length }).write(bytes.subarray(0, 100));
    this.held.push(() => { response.end(bytes.subarray(100)); });
  }

  private document(name: string, versions: ReadonlyMap<string, Buffer>) {
    return {
      name, 'dist-tags': { latest: [...versions.keys()].at(-1) },
      versions: Object.fromEntries([...versions.keys()].map(version =>
        [version, { name, version, dist: { tarball: `${this.origin}${name}/-/${version}.tgz`, integrity: this.integrity(name, version) } }])),
    };
  }
}
