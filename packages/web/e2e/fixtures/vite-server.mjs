// The child owns the listener. Report its actual port after Vite starts.
//
// node vite-server.mjs <fixture dir> <name> serves <fixture dir>/index.html at
// /.e2e-fixtures/<name>/index.html and its modules under the same prefix. The files stay in
// <fixture dir>, outside the repository: the module ids sit under packages/web/.e2e-fixtures/<name>/
// so relative imports such as `../../src/...` resolve, but nothing is written there. A folder
// created under packages/web/ during a run makes Squeal leave the spec out of the shared results
// (hearsay-tools/squawk#4768).
import { readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { createServer } from 'vite'

const [fixtureDir, name] = process.argv.slice(2)
if (!fixtureDir || !name || !/^[\w.-]+$/.test(name)) {
  process.stderr.write('usage: vite-server.mjs <fixture dir> <name>\n')
  process.exit(2)
}
const webRoot = resolve(import.meta.dirname, '../..')
const urlPrefix = `/.e2e-fixtures/${name}/`
const virtualDir = join(webRoot, '.e2e-fixtures', name)

/** The fixture file behind a module id under the virtual folder, or undefined. */
function fixtureFile(id) {
  const path = id.split('?')[0]
  if (!path.startsWith(virtualDir + sep)) return undefined
  return join(fixtureDir, relative(virtualDir, path))
}

/** @type {import('vite').Plugin} */
const fixturePlugin = {
  name: 'cez-e2e-fixture',
  enforce: 'pre',
  resolveId(id) {
    if (id.startsWith(urlPrefix)) return join(webRoot, id.split('?')[0])
    return fixtureFile(id) ? id : undefined
  },
  load(id) {
    const file = fixtureFile(id)
    return file ? readFileSync(file, 'utf8') : undefined
  },
  configureServer(server) {
    server.middlewares.use(async (req, res, next) => {
      if (new URL(req.url ?? '/', 'http://fixture').pathname !== `${urlPrefix}index.html`) return next()
      try {
        const html = await server.transformIndexHtml(req.url, readFileSync(join(fixtureDir, 'index.html'), 'utf8'))
        res.setHeader('content-type', 'text/html')
        res.end(html)
      } catch (error) {
        next(error)
      }
    })
  },
}

const server = await createServer({ plugins: [fixturePlugin], server: { host: '127.0.0.1', port: 0, strictPort: false } })
await server.listen()
const { port } = server.httpServer.address()
console.log(`fixture → http://127.0.0.1:${port}`)
