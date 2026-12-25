import { z } from 'zod';
import type { InstalledPluginSource } from '../../plugin/trust-store.ts';
import { PUBLIC_REGISTRIES, type RegistryEndpoints } from '../discovery/discovery.ts';
import { githubTier, isOfficialRepository, npmSourceName, npmTier, ownedRefs, secureGithubRepository } from '../discovery/provenance.ts';
import { jsonReply, MAX_MANIFEST_BYTES } from '../discovery/registry-reply.ts';
import { SourceClient, SourceError } from '../discovery/source-client.ts';
import type { Inspection } from './command.ts';

/** The longest that a review waits for the proof, after its command ended. */
export const PROOF_LIMIT_MS = 10_000;

/** `not-claimed`: the source has no official name, so there is nothing to prove. */
export type ProofResult = 'passed' | 'failed' | 'unavailable' | 'not-claimed';

const versionSchema = z.object({ dist: z.object({ integrity: z.string() }) });
const repositorySchema = z.object({ full_name: z.string(), fork: z.boolean() });

/**
 * Asks npm's public registry or GitHub whether a reviewed package with an official name is the
 * official one (spec 2026-12-25-plugin-marketplace § Provenance, ADR 0092 § 5). The host can fetch
 * from a private registry or through a rewritten URL, so the name alone proves nothing. It has its
 * own clients: a paused search takes no badge away.
 */
export class OfficialProof {
  private readonly npm = new SourceClient();
  private readonly github = new SourceClient();
  private readonly endpoints: RegistryEndpoints;
  private readonly limitMs: number;

  constructor({ endpoints = PUBLIC_REGISTRIES, limitMs = PROOF_LIMIT_MS }: { endpoints?: RegistryEndpoints | undefined; limitMs?: number | undefined } = {}) {
    this.endpoints = endpoints;
    this.limitMs = limitMs;
  }

  async check({ source, version }: Pick<Inspection, 'source' | 'version'>): Promise<ProofResult> {
    const claim = this.claim(source, version);
    if (!claim) return 'not-claimed';
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<'unavailable'>(resolve => { timer = setTimeout(() => { resolve('unavailable'); }, this.limitMs); });
    const answer = claim().then(proved => proved ? 'passed' as const : 'failed' as const, () => 'unavailable' as const);
    try {
      return await Promise.race([answer, limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** End a running proof and refuse later ones. */
  close(): void {
    this.npm.close();
    this.github.close();
  }

  private claim(source: InstalledPluginSource, version: string): (() => Promise<boolean>) | undefined {
    if (source.kind === 'npm') {
      const name = npmSourceName(source.spec);
      return name !== null && npmTier(name) === 'official' ? () => this.npmHolds(name, version, source.integrity) : undefined;
    }
    const fullName = source.kind === 'git' ? secureGithubRepository(source.url) : null;
    if (source.kind !== 'git' || fullName === null || !isOfficialRepository(fullName)) return undefined;
    return () => this.githubHolds(fullName, source.ref, source.commit);
  }

  private async npmHolds(name: string, version: string, integrity: string): Promise<boolean> {
    const reply = await this.npm.request(`${this.endpoints.npm}/${name.replace('/', '%2f')}/${encodeURIComponent(version)}`, { maxBytes: MAX_MANIFEST_BYTES });
    return reply.status !== 404 && jsonReply(reply, versionSchema).dist.integrity === integrity;
  }

  /** The repository is ours, and the inspected commit is the head of its default branch, or of the branch or tag that the source names. */
  private async githubHolds(fullName: string, ref: string | undefined, commit: string): Promise<boolean> {
    const refs = ownedRefs(ref);
    if (refs === null) return false;
    const repository = `${this.endpoints.githubApi}/repos/${fullName}`;
    const reply = await this.github.request(repository, { maxBytes: MAX_MANIFEST_BYTES, headers: { accept: 'application/vnd.github+json' } });
    if (reply.status === 404) return false;
    const found = jsonReply(reply, repositorySchema);
    if (githubTier({ fullName: found.full_name, fork: found.fork }) !== 'official') return false;
    for (const name of refs) if (await this.commitOf(repository, name) === commit) return true;
    return false;
  }

  /** The commit that GitHub gives for `refs/heads/<branch>`, `refs/tags/<tag>` or `HEAD`, an annotated tag resolved; null when there is none. */
  private async commitOf(repository: string, name: string): Promise<string | null> {
    const path = name.split('/').map(encodeURIComponent).join('/');
    const { status, body } = await this.github.request(`${repository}/commits/${path}`, { maxBytes: MAX_MANIFEST_BYTES, headers: { accept: 'application/vnd.github.sha' } });
    if (status === 200) return body.trim();
    if (status === 404 || status === 422) return null;
    throw new SourceError(`the source answered ${status}`);
  }
}
