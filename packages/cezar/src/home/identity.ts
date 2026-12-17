/** Historical identity for native build tooling and source workspace names. */
export type LegacyProductIdentity = {
  rebrand: false;
  displayName: 'Cezarion';
  command: 'cez';
  npmPackage: '@wjarka/cezarion';
  npmAlias: 'cezarion';
  npmAliasDirectory: 'alias-cezarion';
  npx: 'npx cezarion';
  envPrefix: 'CEZ_';
};

/** The new identity. npm refuses the unscoped name `hsq`, so it has no alias package. */
export type RebrandProductIdentity = {
  rebrand: true;
  displayName: 'Squawk';
  command: 'hsq';
  npmPackage: '@hearsay-tools/squawk';
  npmAlias: null;
  npmAliasDirectory: null;
  npx: 'npx -p @hearsay-tools/squawk hsq';
  envPrefix: 'HSQ_';
};

/** Shared product names for the CLI and the browser. */
export type ProductIdentity = LegacyProductIdentity | RebrandProductIdentity;

/** The new identity by default; `false` names the old one, for native builds only. */
export function productIdentity(rebrand?: true): RebrandProductIdentity;
export function productIdentity(rebrand: false): LegacyProductIdentity;
export function productIdentity(rebrand: boolean): ProductIdentity;
export function productIdentity(rebrand = true): ProductIdentity {
  return rebrand ? {
    rebrand, displayName: 'Squawk', command: 'hsq', npmPackage: '@hearsay-tools/squawk',
    npmAlias: null, npmAliasDirectory: null, npx: 'npx -p @hearsay-tools/squawk hsq', envPrefix: 'HSQ_',
  } : {
    rebrand, displayName: 'Cezarion', command: 'cez', npmPackage: '@wjarka/cezarion',
    npmAlias: 'cezarion', npmAliasDirectory: 'alias-cezarion', npx: 'npx cezarion', envPrefix: 'CEZ_',
  };
}

/** Runs the scoped package once. It has no binary named after it, so the new
 *  package names its `hsq` binary; the old package's `cezarion` binary matches its name. */
export function scopedNpxCommand(identity: ProductIdentity, version?: string): string {
  const spec = `${identity.npmPackage}${version ? `@${version}` : ''}`;
  return identity.rebrand ? `npx -p ${spec} ${identity.command}` : `npx ${spec}`;
}

/** The one-off command that runs `version` (or the latest) without a global install. */
export function npxCommand(version?: string): string {
  return scopedNpxCommand(productIdentity(), version);
}

/** The command and package accepted by current launchers. */
export const BINARY_NAMES = [productIdentity().command] as const;
export type BinaryName = typeof BINARY_NAMES[number];
export const NPM_LAUNCH_PACKAGES = [productIdentity().npmPackage] as const;
export type NpmLaunchPackage = typeof NPM_LAUNCH_PACKAGES[number];

export function npmPackageIdentity(name: string): RebrandProductIdentity | undefined {
  const identity = productIdentity();
  return name === identity.npmPackage ? identity : undefined;
}
