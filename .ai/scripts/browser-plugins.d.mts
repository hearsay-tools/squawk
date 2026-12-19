export function resolvePlugins(file: string): string[] | null
export function selection(files: readonly string[]): string
export function installation(plugins: string[] | null): string
export function verifyPlugins(expected: string[], plugins: unknown, runners: string[]): void
