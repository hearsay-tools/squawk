import { npxCommand, productIdentity } from './identity.ts';

/** Render the CLI's command examples without changing paths or product prose. */
export function commandText(text: string): string {
  return text.replace(/(?<![\w./\\-])\bcez(?=\s|\]|`|$)/g, productIdentity().command)
    .replace(/\bnpx cezarion(?:@([\w.-]+))?(?![\w@-])/g, (_, version?: string) => npxCommand(version));
}
