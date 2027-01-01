/** Navigation labels used by user-facing directions. Checked against the cockpit. */
export const CONTROL_LOCATIONS = {
  general: ['Settings', 'General'],
  providers: ['Settings', 'Agents'],
  projects: ['Settings', 'Projects'],
  worktrees: ['Settings', 'Worktrees'],
} as const;

export function controlLocation(
  control: keyof typeof CONTROL_LOCATIONS,
  separator = ' → ',
): string {
  return CONTROL_LOCATIONS[control].join(separator);
}
