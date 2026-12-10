import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Chrome flag making the primary pointer hover-capable, so `(hover: hover)` matches in headless. */
export const HOVER_POINTER_ARGS = ['--blink-settings=primaryHoverType=2']

/** Chrome flag for the default session's device: it cannot hover and has no pointer, so
 *  `(hover: none)` matches and `(pointer: fine)` does not. Headless Chrome reported this itself
 *  up to 159; from 160 it reports a fine hover mouse. Every attached session launches with it
 *  first, and Chrome keeps the last `--blink-settings`, so `HOVER_POINTER_ARGS` replaces it.
 *  Values are Blink's `HoverType` (1 none) and `PointerType` (1 none) bit flags. */
export const NO_HOVER_POINTER_ARGS = ['--blink-settings=primaryHoverType=1,availableHoverTypes=1,primaryPointerType=1,availablePointerTypes=1']

/** agent-browser v0.39.4 ignores args in auto-discovered project config. */
export function captureLaunchArguments(browser: { launchArgs?: string[] | undefined }, env: NodeJS.ProcessEnv): string[] {
  if (browser.launchArgs?.length || env.AGENT_BROWSER_ARGS !== undefined) return sessionLaunchArguments(browser, env)
  const explicit = env.AGENT_BROWSER_CONFIG
  const path = explicit ?? join(env.HOME ?? homedir(), '.agent-browser', 'config.json')
  let args: string | null | undefined
  try {
    const config: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('invalid config')
    const value = 'args' in config ? config.args : undefined
    if (value != null && typeof value !== 'string') throw new Error('invalid args')
    args = value
  } catch {
    if (explicit !== undefined) throw new Error(`cezar e2e: cannot read agent-browser config: ${path}`)
  }
  return args ? [args] : []
}

export function sessionLaunchArguments(browser: { launchArgs?: string[] | undefined }, env: NodeJS.ProcessEnv): string[] {
  const extra = env.AGENT_BROWSER_ARGS
  return [...(browser.launchArgs ?? []), ...(extra ? [extra] : [])]
}

