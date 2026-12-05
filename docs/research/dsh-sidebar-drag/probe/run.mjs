// Minimal runtime probe: can a sidebar-style draggable row in the top document
// drop its custom MIME payload into a SAME-ORIGIN iframe (the ThoughtDAG canvas
// arrangement), or into a top-document overlay above that iframe?
//
// Run: node run.mjs  (needs the Playwright package + a system Chrome)
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { chromium } = require('/media/vdc/project/dsh/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright')
const here = dirname(fileURLToPath(import.meta.url))

const server = createServer((req, res) => {
  const file = req.url === '/' ? 'index.html' : req.url.replace(/^\//, '')
  try {
    const body = readFileSync(join(here, file))
    res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'text/plain' })
    res.end(body)
  } catch {
    res.writeHead(404); res.end('not found')
  }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/`

const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
})
const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
await page.goto(base)
await page.waitForTimeout(300)

async function dragRowIntoIframe() {
  const row = await page.locator('#row').boundingBox()
  const frame = await page.locator('#canvas').boundingBox()
  await page.mouse.move(row.x + row.width / 2, row.y + row.height / 2)
  await page.mouse.down()
  // Several moves so Chromium crosses the drag threshold before leaving.
  await page.mouse.move(row.x + row.width + 20, row.y + row.height / 2, { steps: 5 })
  await page.mouse.move(frame.x + frame.width / 2, frame.y + frame.height / 2, { steps: 10 })
  await page.waitForTimeout(300)
  await page.mouse.up()
  await page.waitForTimeout(500)
}

const results = {}

// A. Native drag from the top document into the same-origin iframe.
await dragRowIntoIframe()
const frame = page.frames()[1]
results.nativeCrossFrame = await frame.evaluate(() => document.body.dataset.dropResult ?? null)
results.nativeCrossFrameParent = await page.evaluate(() => window.__probeResult ?? null)
results.nativeLog = await page.evaluate(() => window.__probeLog ?? [])

// B. Fallback: a top-document overlay above the iframe accepts the drop and
// forwards the id with postMessage.
await page.evaluate(() => {
  window.__enableOverlayFallback = true
  window.__probeResult = undefined
  window.__probeLog = []
})
await dragRowIntoIframe()
results.overlayFallbackParent = await page.evaluate(() => window.__overlayDrop ?? null)
results.overlayFallbackMessage = await page.evaluate(() => window.__probeResult ?? null)
results.overlayLog = await page.evaluate(() => window.__probeLog ?? [])
results.forwardedInFrame = await frame.evaluate(() => document.body.dataset.forwarded ?? null)

await browser.close()
server.close()
console.log(JSON.stringify(results, null, 2))
