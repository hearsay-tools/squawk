// SemVer precedence for the startup notice and Ground only. Numeric identifiers
// have no precision limit. Build metadata never affects precedence.
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*))?(?:\+[\da-zA-Z-]+(?:\.[\da-zA-Z-]+)*)?$/;

export function parseUpdateVersion(version: string) {
  const match = semver.exec(version);
  if (!match) return null;
  const pre = match[4]?.split('.') ?? [];
  if (pre.some(id => /^0\d+$/.test(id))) return null;
  return { core: match.slice(1, 4), pre };
}

function compareId(a: string, b: string) {
  if (a === b) return 0;
  const numeric = /^\d+$/.test(a);
  if (numeric !== /^\d+$/.test(b)) return numeric ? -1 : 1;
  if (numeric && a.length !== b.length) return a.length > b.length ? 1 : -1;
  return a > b ? 1 : -1;
}

export function compareUpdateVersions(candidate: string, current: string) {
  const a = parseUpdateVersion(candidate);
  const b = parseUpdateVersion(current);
  if (!a || !b) return null;
  for (const [i, id] of a.core.entries()) {
    const diff = compareId(id, b.core[i]!);
    if (diff) return diff;
  }
  if (!a.pre.length || !b.pre.length) return Math.sign(b.pre.length - a.pre.length);
  for (const [i, id] of a.pre.entries()) {
    if (i >= b.pre.length) return 1;
    const diff = compareId(id, b.pre[i]!);
    if (diff) return diff;
  }
  return Math.sign(a.pre.length - b.pre.length);
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareUpdateVersions(candidate, current) === 1;
}
