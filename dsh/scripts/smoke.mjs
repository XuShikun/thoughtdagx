#!/usr/bin/env node
// Browser smoke for the canvas entry, without a full DeepSeek Harness
// install: a stand-in host serves a harness-like page, the plugin's captured
// web-server routes, and the canvas bundle built by `npm run dsh:build`.
//
// Checks the two promises of the entry slice:
//   1. a healthy host opens an empty canvas through a same-origin iframe under
//      the configured mount prefix, and the host page's tab title is untouched
//   2. a host that answers the static page but fails its health route still
//      boots the canvas, which shows a diagnosable banner and forbids sending
//
// Run: npm run dsh:build && node dsh/scripts/smoke.mjs
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(HERE, '..');
const ROOT = join(PLUGIN_DIR, '..');
const APP_DIR = join(PLUGIN_DIR, 'dist-app');
const PREFIX = '/canvas-smoke';

if (!existsSync(join(APP_DIR, 'index.html'))) {
  console.error('dsh/dist-app is missing — run `npm run dsh:build` first');
  process.exit(1);
}

const CHROME = process.env.CHROME_PATH
  ?? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    .find((p) => existsSync(p));
if (!CHROME) {
  console.error('Google Chrome not found; set CHROME_PATH');
  process.exit(1);
}

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};

const noop = () => {};
const plugin = await import(pathToFileURL(join(PLUGIN_DIR, 'lib', 'index.js')).href);

/** Apply the plugin to a stand-in host and collect its routes + advertisement. */
async function mountPlugin() {
  const routes = new Map();
  const listeners = new Map();
  const ctx = {
    effect: (fn) => fn(),
    on: (event, cb) => {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return noop;
    },
    inject: noop,
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    webServer: { register: ({ kind, path, handler }) => { routes.set(`${kind} ${path}`, handler); return noop; } },
  };
  await plugin.apply(ctx, { mountPrefix: PREFIX, whyTools: false, whyPrompt: false });
  const rows = [];
  for (const cb of listeners.get('webserver/index-inject') ?? []) cb(rows, {});
  const advertisement = rows.find((row) => row.kind === 'global' && row.name === '__DSH_UNIFIED_CANVAS__')?.value;
  return { routes, advertisement };
}

/** A harness-like page that loads the plugin's browser half and applies it. */
function hostPage(advertisement) {
  const ad = JSON.stringify(advertisement).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>DeepSeek Harness</title>
<script>globalThis.__DSH_UNIFIED_CANVAS__ = ${ad}</script>
<script>
window.__ModuleLoader__ = { load: ({ factory }) => {
  const module = { exports: {} };
  const require = (id) => { throw new Error('stand-in host does not lend ' + id) };
  const exposed = factory(require);
  const api = exposed && exposed.apply ? exposed : module.exports;
  window.__tdClient = api;
} };
window.__applyCanvasClient = () => window.__tdClient.apply({
  effect: (fn) => fn(),
  sessions: { list: { getSnapshot: () => ({ current: undefined, byId: {} }) } },
  uiWorkspace: {}, slots: {}, locale: {}, layout: {},
});
</script></head>
<body>
<script src="/plugins/dsh-unified-canvas/client.js"></script>
<script>window.__applyCanvasClient()</script>
</body></html>`;
}

/** One stand-in host. `health` may override the READY api's /health answer. */
async function startHost({ health } = {}) {
  const { routes, advertisement } = await mountPlugin();
  const api = routes.get(`prefix ${PREFIX}/api`);
  const staticHandler = routes.get(`prefix ${PREFIX}`);
  const exact = routes.get(`exact ${PREFIX}`);
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://dsh.local').pathname;
    if (pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(hostPage(advertisement));
      return;
    }
    if (pathname === '/plugins/dsh-unified-canvas/client.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(readFileSync(join(PLUGIN_DIR, 'lib', 'client.js')));
      return;
    }
    if (pathname === PREFIX + '/api/health' && health) return health(req, res);
    if (pathname === PREFIX) return exact(req, res);
    if (pathname === PREFIX + '/api' || pathname.startsWith(PREFIX + '/api/')) return api(req, res);
    if (pathname.startsWith(PREFIX + '/')) return staticHandler(req, res);
    res.writeHead(404).end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const context = await browser.newContext({ locale: 'en-US' });
await context.addInitScript(() => localStorage.setItem('thoughtdag.seeded', 'yes'));

try {
  console.log('A healthy host');
  {
    const { server, origin } = await startHost();
    const page = await context.newPage();
    try {
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.locator('.dsh-td-switch button[data-view="map"]').first().click();
      const frame = page.frameLocator('iframe[title="ThoughtDAG"]');
      await frame.getByPlaceholder('What would you like to explore?').waitFor({ timeout: 45_000 });
      check('the empty canvas opens under the configured prefix',
        await frame.getByPlaceholder('What would you like to explore?').isVisible());
      check('the iframe is same-origin and on that prefix',
        page.frames().some((f) => f.url().startsWith(origin + PREFIX + '/')), page.frames().map((f) => f.url()).join(', '));
      await frame.getByPlaceholder('What would you like to explore?').fill('hello');
      const send = frame.getByRole('button', { name: 'Send' });
      check('a reachable host leaves sending enabled', await send.isEnabled());
      check('the host page tab title is untouched', (await page.title()) === 'DeepSeek Harness', await page.title());
    } finally {
      await page.close();
      server.close();
    }
  }

  console.log('\nA host whose health route fails');
  {
    const { server, origin } = await startHost({
      health: (_req, res) => { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":"host offline"}'); },
    });
    const page = await context.newPage();
    try {
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.locator('.dsh-td-switch button[data-view="map"]').first().click();
      const frame = page.frameLocator('iframe[title="ThoughtDAG"]');
      await frame.getByPlaceholder('What would you like to explore?').waitFor({ timeout: 45_000 });
      await frame.getByText('Host unreachable').waitFor({ timeout: 15_000 });
      check('the canvas still loads and names the unreachable host',
        await frame.getByText('Host unreachable').isVisible());
      await frame.getByPlaceholder('What would you like to explore?').fill('hello');
      const send = frame.getByRole('button', { name: 'Send' });
      check('an unreachable host forbids sending', await send.isDisabled());
      check('the host page tab title is still untouched', (await page.title()) === 'DeepSeek Harness', await page.title());
    } finally {
      await page.close();
      server.close();
    }
  }
} finally {
  await browser.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
