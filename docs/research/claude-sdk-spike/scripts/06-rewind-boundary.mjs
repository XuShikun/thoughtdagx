// Q2: rewind boundaries — write over an existing file, a Bash-made file is
// not tracked, an unknown user uuid, and checkpointing disabled.
import { Session, transcriptPath } from './lib.mjs';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const OUT = '/tmp/tdag-sdk-spike/out';
mkdirSync(OUT, { recursive: true });
const WORK = '/tmp/tdag-sdk-spike/work/s9';
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });
writeFileSync(join(WORK, 'note.txt'), 'original\n');
const facts = {};

const scoped = (async (name, input) => {
  if (name === 'Write' || name === 'Edit' || name === 'Read') {
    const p = input?.file_path;
    if (typeof p === 'string' && p.startsWith(WORK + '/')) return { behavior: 'allow', updatedInput: input };
    return { behavior: 'deny', message: `outside ${WORK}: ${p}` };
  }
  if (name === 'Bash') {
    // One exact command only; this is the boundary probe, not a shell.
    if (input?.command === 'echo hi > bashfile.txt') return { behavior: 'allow', updatedInput: input };
    return { behavior: 'deny', message: `command not allowed: ${input?.command}` };
  }
  return { behavior: 'deny', message: `tool not allowed: ${name}` };
});

const s = new Session({ cwd: WORK, maxTurns: 6, extraOptions: { canUseTool: scoped } }).start();
const u1 = randomUUID();
const r1 = await s.send('Use the Write tool to make note.txt contain exactly: changed\nDo not use any other tool.', u1);
facts.turn1 = { subtype: r1.result.subtype, note: readFileSync(join(WORK, 'note.txt'), 'utf8') };
const u2 = randomUUID();
const r2 = await s.send('Use the Bash tool to run exactly this command: echo hi > bashfile.txt\nDo not use any other tool.', u2);
facts.turn2 = {
  subtype: r2.result.subtype,
  bashfile_exists: existsSync(join(WORK, 'bashfile.txt')),
  bashfile: existsSync(join(WORK, 'bashfile.txt')) ? readFileSync(join(WORK, 'bashfile.txt'), 'utf8') : null,
  note: readFileSync(join(WORK, 'note.txt'), 'utf8'),
};

facts.rewind_dry_to_u1 = await s.q.rewindFiles(u1, { dryRun: true });
facts.before_real = { note: readFileSync(join(WORK, 'note.txt'), 'utf8'), bashfile: existsSync(join(WORK, 'bashfile.txt')) };
facts.rewind_real_to_u1 = await s.q.rewindFiles(u1);
facts.after_real = {
  note: existsSync(join(WORK, 'note.txt')) ? readFileSync(join(WORK, 'note.txt'), 'utf8') : null,
  bashfile_exists: existsSync(join(WORK, 'bashfile.txt')),
};
facts.rewind_unknown_uuid = await s.q.rewindFiles(randomUUID(), { dryRun: true });
await s.close();
await new Promise((r) => setTimeout(r, 500));

// Checkpointing disabled: rewind must refuse.
const WORK2 = '/tmp/tdag-sdk-spike/work/s10';
rmSync(WORK2, { recursive: true, force: true });
mkdirSync(WORK2, { recursive: true });
const d = new Session({ cwd: WORK2, maxTurns: 4, enableFileCheckpointing: false }).start();
const du = randomUUID();
await d.send('Use the Write tool to create off.txt whose content is exactly: x\nDo not use any other tool.', du);
try { facts.disabled_rewind = await d.q.rewindFiles(du, { dryRun: true }); }
catch (e) { facts.disabled_rewind = { threw: `${e.name}: ${e.message}` }; }
await d.close();

const fs = await import('node:fs');
fs.writeFileSync(`${OUT}/06.json`, JSON.stringify(facts, null, 2));
console.log(JSON.stringify(facts, null, 2));
