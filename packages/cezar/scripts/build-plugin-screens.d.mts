export function discoverScreens(features?: string): { id: string; entry: string }[];
export function compileScreen(entry: string): Promise<string>;
export function compileScreenStyle(entry: string, stylePath?: string): Promise<string>;
export function screenAssets(id: string, entry: string): Promise<string[]>;
export function buildScreen(entry: string, out: string): Promise<void>;
export function cockpitTheme(): string;
export function cockpitLibraries(): Record<string, string>;
