#!/usr/bin/env node
// Style-token acceptance for conversion (#44): the issue allows either a
// golden image or style tokens. This is the token half — a browser-free check
// that the converted frame/turn keep the neutral, solid, ordinary treatment
// and that a later theme edit cannot quietly reintroduce a lock/amber look.
//
// Run: node scripts/test-canvas-convert-style.mjs
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

const tmp = mkdtempSync(join(tmpdir(), 'tdag-convert-style-'));
const bundle = join(tmp, 'tokens.mjs');
try {
  await build({
    stdin: {
      contents: `export * from './lib/unified/converted-style';`,
      resolveDir: join(ROOT, 'src'),
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'silent',
  });
  const tokens = await import(pathToFileURL(bundle).href);
  const {
    CONVERTED_STATUS_TONE,
    CONVERTED_FRAME_BORDER,
    CONVERTED_FRAME_ATTR,
    CONVERTED_TURN_ATTR,
    CONVERTED_FORBIDDEN_TONE,
  } = tokens;

  console.log('\nThe converted style tokens are neutral and solid');
  ok('the status pill uses the neutral surface palette',
    CONVERTED_STATUS_TONE === 'bg-wash text-ink-muted border-line',
    CONVERTED_STATUS_TONE);
  ok('the frame stroke is the ordinary solid border',
    CONVERTED_FRAME_BORDER === 'border-line', CONVERTED_FRAME_BORDER);
  const forbidden = [CONVERTED_STATUS_TONE, CONVERTED_FRAME_BORDER].join(' ');
  ok('neither token carries a colour accent, dash or hatch',
    CONVERTED_FORBIDDEN_TONE.every((token) => !forbidden.includes(token)),
    JSON.stringify({ forbidden, tokens: CONVERTED_FORBIDDEN_TONE }));
  ok('the markers are the documented DOM attributes',
    CONVERTED_FRAME_ATTR === 'data-session-frame-converted'
    && CONVERTED_TURN_ATTR === 'data-session-turn-converted',
    JSON.stringify({ CONVERTED_FRAME_ATTR, CONVERTED_TURN_ATTR }));

  const frame = readFileSync(join(ROOT, 'src/components/SessionFrameNode.tsx'), 'utf8');
  const turn = readFileSync(join(ROOT, 'src/components/SessionTurnNode.tsx'), 'utf8');

  console.log('\nThe frame renders converted as ordinary canvas content');
  ok('the converted status pill reads its tone from the token',
    frame.includes("converted: { key: 'session.status.converted', tone: CONVERTED_STATUS_TONE }"));
  ok('the converted frame stroke reads its border from the token',
    frame.includes('? CONVERTED_FRAME_BORDER'));
  ok('conversion drops the selection ring rather than adding a colour',
    frame.includes("value.located && !value.converted ? 'ring-2"));
  ok('the converted frame carries its DOM marker',
    frame.includes('{ [CONVERTED_FRAME_ATTR]: '));
  ok('no lock pill survives on a converted frame',
    frame.includes('!value.converted && value.inheritedLock')
    && frame.includes('!value.converted && value.lockReason'));
  ok('the amber divergence banner is hidden on a converted frame',
    frame.includes('value.divergence && !value.converted'));

  console.log('\nTurn nodes keep the ordinary node style');
  ok('both work and map tiers carry the converted marker',
    (turn.match(/value\.converted/g) ?? []).length === 2
    && turn.includes('{ [CONVERTED_TURN_ATTR]: '));
  ok('the converted flag never reaches a className',
    !/className[\s\S]{0,200}value\.converted/.test(turn),
    'a converted turn must not change font or colour');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
