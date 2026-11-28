// @vitest-environment node
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Streamdown } from 'streamdown'
import { expect, it } from 'vitest'

it('scans the installed Streamdown files that supply the compact code header utility', () => {
  const stylesheet = new URL('./index.css', import.meta.url)
  const css = readFileSync(stylesheet, 'utf8')
  const source = css.match(/@source "([^"]*streamdown\/dist\/)\*\.js"/)
  expect(source).not.toBeNull()
  const directory = new URL(source![1]!, stylesheet)
  const scripts = readdirSync(directory).filter((name) => name.endsWith('.js'))
  expect(scripts.length).toBeGreaterThan(0)
  const streamdown = scripts.map((name) => readFileSync(fileURLToPath(new URL(name, directory)), 'utf8')).join('\n')
  expect(streamdown).toContain('-mt-10')
})

it('places code actions in the negative-margin row beside the language header', () => {
  const html = renderToStaticMarkup(createElement(Streamdown, { children: '```js\nconst value = 1\n```' }))
  expect(html).toContain('data-streamdown="code-block-header"')
  expect(html).toMatch(/class="[^"]*-mt-10[^"]*"[^>]*><div[^>]*data-streamdown="code-block-actions"/)
  expect(html).toContain('data-streamdown="code-block-copy-button"')
})
