#!/usr/bin/env node
// The plugin's host half, seen through the harness's own seams: routes on the
// existing web server, the boot-page advertisement that tells the browser half
// where those routes live, and the health probe the canvas uses to tell
// "host unreachable" from "empty canvas". Usage:
//   node scripts/test-plugin-mount.mjs
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DSH_PACKAGE = JSON.parse(readFileSync(join(ROOT, 'dsh', 'package.json'), 'utf8'));
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const noop = () => {};

/** A stand-in Cordis context: it records routes and event subscribers. */
function standInHost() {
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
    webServer: {
      register: ({ kind, path, handler }) => {
        routes.set(`${kind} ${path}`, handler);
        return noop;
      },
    },
  };
  return { ctx, routes, listeners };
}

/** The boot-page rows the host asks every subscriber for. */
function bootRows(listeners) {
  const rows = [];
  for (const cb of listeners.get('webserver/index-inject') ?? []) cb(rows, {});
  return rows;
}

/** Serve the captured routes the way the harness's web server would. */
async function serve(routes, prefix, handler) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://dsh.local').pathname;
    if (pathname === prefix || pathname.startsWith(prefix + '/')) return handler(req, res);
    res.writeHead(404).end('not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

const plugin = await import(pathToFileURL(join(ROOT, 'dsh', 'lib', 'index.js')).href);

try {
  console.log('Mounting under a configured prefix');
  const prefix = '/canvas-test';
  const { ctx, routes, listeners } = standInHost();
  await plugin.apply(ctx, { mountPrefix: prefix, whyTools: false, whyPrompt: false });

  ok('the exact redirect is registered at the prefix', routes.has(`exact ${prefix}`));
  ok('the API is registered under the prefix', routes.has(`prefix ${prefix}/api`));
  ok('the canvas page is registered under the prefix', routes.has(`prefix ${prefix}`));
  ok('the plugin declares its new package name', plugin.name === 'dsh-unified-canvas', plugin.name);

  const ads = bootRows(listeners).filter((row) => row.kind === 'global' && row.name === '__DSH_UNIFIED_CANVAS__');
  ok('the boot page carries exactly one canvas advertisement', ads.length === 1, JSON.stringify(ads));
  const ad = ads[0]?.value ?? {};
  ok('the advertisement names the configured mount prefix', ad.mountPrefix === prefix, JSON.stringify(ad));
  ok('the advertisement names the package', ad.package === 'dsh-unified-canvas', JSON.stringify(ad));
  ok('the advertisement carries the package version', ad.version === DSH_PACKAGE.version, JSON.stringify(ad));
  ok('the advertisement keeps DSH\'s detailed density by default', ad.performanceUsage === 'detailed', JSON.stringify(ad));
  ok('the plugin starts a 0.6.0 version line', /^0\.6\./.test(DSH_PACKAGE.version), DSH_PACKAGE.version);

  const api = routes.get(`prefix ${prefix}/api`);
  const staticHandler = routes.get(`prefix ${prefix}`);
  const dispatch = (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://dsh.local').pathname;
    if (pathname === prefix + '/api' || pathname.startsWith(prefix + '/api/')) return api(req, res);
    if (routes.has(`exact ${prefix}`) && pathname === prefix) return routes.get(`exact ${prefix}`)(req, res);
    return staticHandler(req, res);
  };

  console.log('\nA canvas asking whether its host is reachable');
  const { server, origin } = await serve(routes, prefix, dispatch);
  try {
    let r = await fetch(`${origin}${prefix}/api/health`);
    let j = await r.json();
    ok('health answers 200', r.status === 200, String(r.status));
    ok('health says the host is up', j.ok === true, JSON.stringify(j));
    ok('health names the new package', j.package === 'dsh-unified-canvas', JSON.stringify(j));
    ok('health carries the running version', j.version === DSH_PACKAGE.version, JSON.stringify(j));
    ok('health echoes the mount prefix', j.mountPrefix === prefix, JSON.stringify(j));

    // fetch() refuses to forge Host; http.request is how the fence is exercised
    const forged = await new Promise((resolve) => {
      const req = request(`${origin}${prefix}/api/health`, { headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', () => resolve(null));
      req.end();
    });
    ok('an untrusted Host is still refused', forged === 403, String(forged));
  } finally {
    server.close();
  }

  console.log('\nThe default prefix when nothing is configured');
  const fallback = standInHost();
  await plugin.apply(fallback.ctx, { whyTools: false, whyPrompt: false });
  ok('the default redirect stays /thoughtdag', fallback.routes.has('exact /thoughtdag'));
  ok('the default API stays /thoughtdag/api', fallback.routes.has('prefix /thoughtdag/api'));
  const fallbackAd = bootRows(fallback.listeners).find((row) => row.kind === 'global' && row.name === '__DSH_UNIFIED_CANVAS__');
  ok('the fallback advertisement names /thoughtdag', fallbackAd?.value?.mountPrefix === '/thoughtdag', JSON.stringify(fallbackAd?.value));

  console.log('\nDensity follows the chat preference, with no canvas setting of its own');
  const compact = standInHost();
  compact.ctx.settings = {
    describe: () => [{ ns: 'ui-chat', value: { performanceUsage: 'compact' } }],
  };
  await plugin.apply(compact.ctx, { whyTools: false, whyPrompt: false });
  const compactAd = bootRows(compact.listeners).find((row) => row.kind === 'global' && row.name === '__DSH_UNIFIED_CANVAS__');
  ok('a compact chat preference rides the same advertisement', compactAd?.value?.performanceUsage === 'compact', JSON.stringify(compactAd?.value));
} finally {
  // nothing to clean up: every server above is closed in its own finally
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
