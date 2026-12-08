#!/usr/bin/env node
// Seam S1 (#25, #45): the usage/compaction display projection, run against
// plain snapshots and fake events. These are golden tests for the numbers the
// canvas is allowed to show — the context footprint formula, the
// latest-completed selection, per-turn unreported fields, compaction mapping
// and the rule that DSH's shadowedTokenCount never becomes droppedTokens.
//
// No host, no model, no bridge: the display layer consumes the same
// SessionSnapshot / CompactionRecord values a host hands it.
//
// Run: node scripts/test-canvas-usage.mjs
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0, failed = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const tmp = mkdtempSync(join(tmpdir(), 'tdag-usage-'));
const bundle = join(tmp, 'client.mjs');
try {
  await build({
    stdin: {
      contents: `export * from './lib/unified/usage';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  });
  const mod = await import(pathToFileURL(bundle).href);
  const {
    contextFootprint,
    frameUsageHeader,
    turnUsageDisplay,
    usageRows,
    frameCompactionHeader,
    compactionsForTurn,
  } = mod;

  const usage = (over = {}) => ({
    uncachedInputTokens: 100,
    cacheReadTokens: 20,
    cacheWriteTokens: 5,
    outputTokens: 7,
    totalTokens: 132,
    ...over,
  });
  const compaction = (over = {}) => ({
    compactionId: 'cmp-1',
    turnId: 'turn-1',
    trigger: 'auto',
    outcome: 'completed',
    ...over,
  });

  console.log('Context footprint is the prompt-side buckets of one turn');
  {
    ok('the footprint is uncached input plus both cache buckets',
      contextFootprint(usage()) === 125, String(contextFootprint(usage())));
    ok('an unreported cache bucket contributes nothing and is not invented',
      contextFootprint({ uncachedInputTokens: 100 }) === 100,
      String(contextFootprint({ uncachedInputTokens: 100 })));
    ok('output tokens are not part of the context footprint',
      contextFootprint({ outputTokens: 999 }) === undefined,
      String(contextFootprint({ outputTokens: 999 })));
    ok('no usage means no footprint at all',
      contextFootprint(undefined) === undefined,
      String(contextFootprint(undefined)));
  }

  console.log('\nThe header reads only the latest completed turn');
  {
    const turns = [
      { turnId: 'turn-1', index: 1, status: 'completed', usage: usage() },
      { turnId: 'turn-2', index: 2, status: 'failed', usage: usage({ uncachedInputTokens: 900 }) },
      { turnId: 'turn-3', index: 3, status: 'running', usage: usage({ uncachedInputTokens: 800 }) },
    ];
    const header = frameUsageHeader(turns, { turnUsage: true });
    ok('failed and running turns never reach the header', header.turnId === 'turn-1' && header.footprint === 125, JSON.stringify(header));
    ok('a supported provider with a completed turn is not unreported', header.supported === true && header.unreported === false, JSON.stringify(header));

    const later = frameUsageHeader([
      ...turns,
      { turnId: 'turn-4', index: 4, status: 'completed', usage: usage({ uncachedInputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 }) },
    ], { turnUsage: true });
    ok('the newest completed turn wins', later.turnId === 'turn-4' && later.footprint === 300, JSON.stringify(later));

    const missing = frameUsageHeader([
      { turnId: 'turn-1', index: 1, status: 'completed' },
    ], { turnUsage: true });
    ok('a supported provider with no usage says unreported, never zero',
      missing.supported === true && missing.unreported === true && missing.footprint === undefined,
      JSON.stringify(missing));

    const unsupported = frameUsageHeader(turns, {});
    ok('an undeclared usage capability removes the whole block',
      unsupported.supported === false && unsupported.unreported === false,
      JSON.stringify(unsupported));

    const none = frameUsageHeader([
      { turnId: 'turn-1', index: 1, status: 'running', usage: usage() },
    ], { turnUsage: true });
    ok('a session with no completed turn has no header reading',
      none.hasCompletedTurn === false && none.footprint === undefined && none.unreported === false,
      JSON.stringify(none));
  }

  console.log('\nTurn usage keeps every reported bucket and invents none');
  {
    const view = turnUsageDisplay(usage(), { turnUsage: true });
    ok('the total comes from the host, not the display layer',
      view.reported === true && view.usage.totalTokens === 132, JSON.stringify(view));
    ok('all reported buckets are kept', same(
      view.usage.buckets.map((bucket) => [bucket.key, bucket.tokens]),
      [['uncachedInput', 100], ['cacheRead', 20], ['cacheWrite', 5], ['output', 7], ['reasoning', undefined]],
    ), JSON.stringify(view.usage.buckets));

    const partial = turnUsageDisplay({ uncachedInputTokens: 10, outputTokens: 5 }, { turnUsage: true });
    ok('a missing total is left unreported instead of being summed',
      partial.usage.totalTokens === undefined, JSON.stringify(partial.usage));
    ok('a missing cache bucket is left unreported instead of becoming zero',
      partial.usage.buckets.find((bucket) => bucket.key === 'cacheRead').tokens === undefined,
      JSON.stringify(partial.usage.buckets));

    const absent = turnUsageDisplay(undefined, { turnUsage: true });
    ok('a supported turn that reported nothing is present but unreported',
      absent.supported === true && absent.reported === false && absent.usage === undefined,
      JSON.stringify(absent));

    const unsupported = turnUsageDisplay(usage(), {});
    ok('an undeclared capability removes the usage block',
      unsupported.supported === false && unsupported.reported === false,
      JSON.stringify(unsupported));

    ok('cost is shown only when the host reported it',
      turnUsageDisplay(usage(), { turnUsage: true }).usage.costUsd === undefined
      && turnUsageDisplay(usage({ costUsd: 0.25 }), { turnUsage: true }).usage.costUsd === 0.25,
      JSON.stringify(turnUsageDisplay(usage({ costUsd: 0.25 }), { turnUsage: true })));
  }

  console.log('\nDensity only chooses how many rows, never a new number');
  {
    const view = turnUsageDisplay(usage({ costUsd: 0.25 }), { turnUsage: true });
    ok('compact shows the total and the optional cost',
      same(usageRows(view.usage, 'compact').map((row) => row.key), ['total', 'cost']),
      JSON.stringify(usageRows(view.usage, 'compact')));
    ok('detailed shows every bucket in DSH order',
      same(usageRows(view.usage, 'detailed').map((row) => row.key),
        ['total', 'uncachedInput', 'cacheRead', 'cacheWrite', 'output', 'reasoning', 'cost']),
      JSON.stringify(usageRows(view.usage, 'detailed')));
    ok('no row ever contains a number the usage did not report',
      usageRows(turnUsageDisplay({ uncachedInputTokens: 10 }, { turnUsage: true }).usage, 'detailed')
        .find((row) => row.key === 'cacheRead').tokens === undefined,
      JSON.stringify(usageRows(turnUsageDisplay({ uncachedInputTokens: 10 }, { turnUsage: true }).usage, 'detailed')));
  }

  console.log('\nThe header chip is the latest completed compaction only');
  {
    const compactions = [
      compaction({ compactionId: 'cmp-1', seq: 10 }),
      compaction({ compactionId: 'cmp-2', seq: 20, outcome: 'failed', error: 'boom' }),
      compaction({ compactionId: 'cmp-3', seq: 30 }),
    ];
    const header = frameCompactionHeader(compactions, { compaction: true });
    ok('a later failed compaction does not replace the completed chip',
      header.supported === true && header.latest.compactionId === 'cmp-3',
      JSON.stringify(header));
    ok('compaction absence is normal and never labelled unreported',
      frameCompactionHeader([], { compaction: true }).latest === undefined,
      JSON.stringify(frameCompactionHeader([], { compaction: true })));
    ok('an undeclared compaction capability removes the chip',
      frameCompactionHeader(compactions, {}).supported === false,
      JSON.stringify(frameCompactionHeader(compactions, {})));
  }

  console.log('\nA between-turn compaction belongs to the next turn, never a node');
  {
    const own = compaction({ compactionId: 'own', turnId: 'turn-2', seq: 10, beforeTokens: 9, afterTokens: 4 });
    const between = compaction({ compactionId: 'between', turnId: null, nextTurnId: 'turn-3', seq: 20 });
    const compactions = [own, between];

    const second = compactionsForTurn('turn-2', compactions);
    ok('a turn keeps only its own compaction', same(second.map((entry) => entry.compactionId), ['own']), JSON.stringify(second));
    ok('the turn\'s own compaction preserves exact before/after counts',
      second[0].beforeTokens === 9 && second[0].afterTokens === 4, JSON.stringify(second[0]));

    const third = compactionsForTurn('turn-3', compactions);
    ok('the next turn carries the between-turn entry', same(third.map((entry) => entry.compactionId), ['between']), JSON.stringify(third));
    ok('the carried entry is marked as between turns', third[0].betweenTurns === true, JSON.stringify(third[0]));
    ok('a between-turn entry no longer has a turn owner', third[0].turnId === null, JSON.stringify(third[0]));
  }

  console.log('\nshadowedTokenCount never becomes droppedTokens');
  {
    const record = {
      ...compaction({ turnId: null }),
      // A DSH summary field that is an estimate, not a provider report.
      shadowedTokenCount: 12345,
      // A different provider may report exact boundary counts.
      beforeTokens: 50,
    };
    const [entry] = compactionsForTurn('turn-2', [{ ...record, nextTurnId: 'turn-2' }]);
    const serialized = JSON.stringify(entry);
    ok('the estimate never reaches the display record',
      entry.droppedTokens === undefined && !serialized.includes('shadowedTokenCount') && !serialized.includes('12345'),
      serialized);
    ok('a provider-exact before count still maps', entry.beforeTokens === 50, serialized);
    ok('the trigger, outcome and optional error survive the mapping',
      entry.trigger === 'auto' && entry.outcome === 'completed' && entry.error === undefined, serialized);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
