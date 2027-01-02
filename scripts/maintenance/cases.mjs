// Declared cases for contributors to exercise. These are not observations or gaps.
// Each row names its applicable channels and what an update means on that launcher.
const profiles = [
  'terminal/direct restart guidance', 'terminal/hosted restart guidance', 'terminal/ssh guidance',
  'service/direct restart update', 'service/hosted restart update', 'service/ssh restart update',
  'managed/ssh restart update',
];
export const declared = `direct-grant both-grants main-only target-only neither stale-review duplicate lost-reply busy unknown
  inspect direct-lock managed-lock package-lock pause forget queue ctrl-c interrupt-before kill-before interrupt-after kill-after
  service-exit invalid-handle stage promote close stop switch trial drain rollback interrupted-twice
  hosts-ui launch-capabilities stable-default dev-missing dev-invalid dev-zero dev-one pins offline
  admission-races direct-activation package-results managed-activation port-reuse linux-service macos-service windows-service migration
  signed-channels pr-snapshot moved-tag bad-signature full-disk old-node plugin-incompatible previous-home failed-trial rollback-refused
  recovery flag-removal dev-locked follow-after-commit independent-opt-in delegation windows-ssh mixed-peers unowned-guidance`.split(/\s+/);
for (const row of profiles) {
  const [profile, ...actions] = row.split(' ');
  for (const action of ['install-plugin', 'update-plugin', 'remove-plugin', ...actions]) {
    for (const channel of ['stable', 'nightly', 'dev']) {
      for (const os of ['windows', 'macos', 'linux']) declared.push(`${os}/${profile}/${action}/${channel}`);
    }
  }
}

// Add { id, file, test } or { id, file, signedBy } only after review. One case per
// native record: Case: <id>, Result: pass, Log: <reference>, Signed-off-by: <name>.
const discovery = 'packages/cezar/src/update-check.test.ts';
const review = 'packages/cezar/src/update-check/review.test.ts';
export const evidence = [
  { id: 'stable-default', file: discovery, test: 'checks only the public Stable tag at startup and compares against prereleases' },
  { id: 'dev-missing', file: review, test: 'hides Dev and refuses lookups with no launcher flag' },
  { id: 'dev-invalid', file: review, test: 'hides Dev and refuses lookups with an invalid launcher flag' },
  { id: 'dev-zero', file: review, test: 'hides Dev and refuses lookups with a zero launcher flag' },
  { id: 'dev-one', file: review, test: 'unlocks Dev only for explicit review on the opted-in launcher' },
  { id: 'pins', file: review, test: 'never offers a replacement for a pinned build' },
  { id: 'offline', file: discovery, test: 'leaves discovery silent offline, on timeout and on malformed or excessive replies' },
];
