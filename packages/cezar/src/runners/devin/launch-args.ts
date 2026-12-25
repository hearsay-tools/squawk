/** Always run in-process so isolated Squawk sessions never bleed into a shared background daemon. */
export function devinLaunchArgs(extra: readonly string[] = []): string[] {
  return ['acp', '--process-model', 'in-process', ...extra];
}
