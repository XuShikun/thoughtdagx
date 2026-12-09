// Read a Claude Code session transcript for import (#40, ADR 0003).
//
// The provider stores one JSONL file per session under
// `~/.claude/projects/<slug>/<sessionId>.jsonl`. This reader is the one place
// that understands that file for the takeover: it locates the file by session
// id, folds its lines into turns (one user text message plus the assistant
// text that follows), and keeps the provider-native anchors the link needs:
//
//   providerTurnId  the opening user-message uuid (the file-rewind anchor);
//   rewind          the same uuid, named explicitly for the registry;
//   fork            the last assistant line uuid of the turn (the fork cut);
//   leaf            the last main-chain uuid in the file (divergence's datum).
//
// It is deliberately read-only. Sidechain lines are skipped: a main session
// file may inline subagent traffic, and those lines are not the conversation.
// A torn line is skipped; a missing or unparsable file is `source-unreadable`
// before the import creates anything.

import { access, readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SessionError, messageOf } from './contract.js'
import { isSyntheticUserLine } from './transcript-lines.js'

/** `CLAUDE_CONFIG_DIR` moves the whole config directory (the same rule the
 *  live-session registry follows), so the transcripts move with it. */
export function defaultClaudeProjectsDir({ env = process.env, home = homedir() } = {}) {
  const configDir = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR !== ''
    ? env.CLAUDE_CONFIG_DIR
    : join(home, '.claude')
  return join(configDir, 'projects')
}

export const DEFAULT_PROJECTS_DIR = defaultClaudeProjectsDir()

/** The `~/.claude/projects` directory name for a working directory: every
 *  separator and dot becomes a dash. One owner for the layout; the sidechain
 *  path of a subagent run (#50) reuses it. */
export function claudeProjectSlug(cwd) {
  return String(cwd).replace(/[/.]/g, '-')
}

function textParts(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
}

function clipTitle(text, limit = 80) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim()
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine
}

/**
 * Fold a Claude Code JSONL transcript into the import source shape.
 * Exported as a pure function so the parser can be held against fixtures.
 *
 * @param {string} text - the file contents.
 * @param {{providerSessionId?: string, cwd?: string|null}} context
 */
export function parseClaudeTranscript(text, { providerSessionId = null, cwd = null } = {}) {
  const lines = typeof text === 'string' ? text.split('\n') : []
  const turns = []
  let current = null
  let sessionId = providerSessionId
  let title = null
  let summary = null
  let transcriptCwd = cwd
  let leaf = null
  let mainSeen = false
  let skipped = 0
  let lastTimestamp = null
  // Session-level parent discovery (#41): the provider resumes/fork-session
  // by pointing the first main-chain row's `parentUuid` at a uuid that lives
  // in an earlier session file. Collect the main-chain uuids and every
  // parent hint so the scanner can build the cross-file index once.
  const uuids = []
  const parentHints = []

  const flush = () => {
    if (!current) return
    const turn = {
      providerTurnId: current.providerTurnId,
      providerIndex: turns.length,
      question: current.question,
      answer: current.answer,
      rewind: current.providerTurnId,
      fork: current.fork,
      parent: current.parent,
    }
    turns.push(turn)
    current = null
  }

  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      skipped += 1
      continue
    }
    if (!row || typeof row !== 'object') {
      skipped += 1
      continue
    }

    if (typeof row.timestamp === 'string' && row.timestamp) lastTimestamp = row.timestamp

    if (row.type === 'custom-title' && typeof row.customTitle === 'string') {
      title = row.customTitle
      continue
    }
    if (row.type === 'summary' && typeof row.summary === 'string' && summary === null) {
      summary = row.summary
      continue
    }
    if (typeof row.cwd === 'string' && row.cwd) transcriptCwd = row.cwd
    if (typeof row.sessionId === 'string' && row.sessionId && !sessionId) sessionId = row.sessionId

    // A main session file skips sidechain traffic; a subagent's own file is
    // sidechain top to bottom and is not the session being imported.
    if (row.isSidechain === true) continue
    if (row.type === 'user' || row.type === 'assistant') {
      if (typeof row.uuid === 'string') {
        mainSeen = true
        leaf = row.uuid
        uuids.push(row.uuid)
      }
      if (typeof row.parentUuid === 'string' && row.parentUuid) parentHints.push(row.parentUuid)
    }

    if (row.type === 'user') {
      const content = row.message?.content
      // Tool results ride user lines; they are not a question.
      const text = textParts(content).trim()
      if (!text) continue
      // The runner delivering a subagent's report rides a user line, but
      // nobody typed it: it belongs to the turn in progress, not a new one.
      if (/^\s*<task-notification>/.test(text)) continue
      flush()
      current = {
        providerTurnId: typeof row.uuid === 'string' ? row.uuid : null,
        parent: typeof row.parentUuid === 'string' ? row.parentUuid : null,
        question: text,
        answer: '',
        fork: null,
      }
      continue
    }

    if (row.type === 'assistant' && current) {
      if (typeof row.uuid === 'string') current.fork = row.uuid
      const text = textParts(row.message?.content).trim()
      if (text) current.answer = current.answer ? `${current.answer}\n\n${text}` : text
    }
  }
  flush()

  // A file made only of sidechain lines is some subagent's, not this session.
  if (!mainSeen && turns.length === 0) {
    throw new SessionError('source-unreadable', `the transcript for ${sessionId ?? '(unknown)'} holds no main-conversation lines`, {
      providerSessionId: sessionId,
    })
  }

  return {
    provider: 'claude',
    providerSessionId: sessionId,
    title: title ?? summary ?? (turns[0]?.question ? clipTitle(turns[0].question) : null),
    cwd: transcriptCwd,
    leaf,
    turns,
    // Diagnostics + cross-file facts (#41). `skipped` is the number of
    // non-empty lines that were not JSON objects; a torn line degrades the
    // entry, it never hides the readable turns.
    skipped,
    updatedAt: lastTimestamp,
    uuids,
    parentHints,
  }
}

/**
 * Infer each session's provider-level parent from the uuid hints.
 *
 * A fresh session starts its chain at `parentUuid: null`; a resumed or
 * forked session points its first main-chain row at a uuid that belongs to
 * the earlier session. Ones that resolve inside the same file are the
 * ordinary turn chain, not an ancestor. Exported pure so the S2 tests can
 * hold the recursion against fixtures.
 *
 * @param {Array<{providerSessionId: string, uuids?: string[], parentHints?: string[]}>} sessions
 * @returns {Map<string, string>} providerSessionId → parent providerSessionId
 */
export function linkClaudeSessionParents(sessions) {
  const owner = new Map()
  for (const session of Array.isArray(sessions) ? sessions : []) {
    for (const uuid of session.uuids ?? []) owner.set(uuid, session.providerSessionId)
  }
  const parents = new Map()
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const own = new Set(session.uuids ?? [])
    for (const hint of session.parentHints ?? []) {
      if (own.has(hint)) continue
      const parent = owner.get(hint)
      if (parent && parent !== session.providerSessionId) {
        parents.set(session.providerSessionId, parent)
        break
      }
    }
  }
  return parents
}

/** The compact form the scan needs: no question/answer text, so a cached
 *  store costs a fraction of the transcripts themselves. */
function scanRecordOf(transcript) {
  return {
    providerSessionId: transcript.providerSessionId,
    title: transcript.title ?? null,
    cwd: transcript.cwd ?? null,
    leaf: transcript.leaf ?? null,
    skippedLines: transcript.skipped ?? 0,
    turnCount: transcript.turns.filter((turn) => !isSyntheticUserLine(turn.question)).length,
    updatedAt: transcript.updatedAt ?? null,
    uuids: transcript.uuids ?? [],
    parentHints: transcript.parentHints ?? [],
  }
}

/**
 * Scan the provider's transcript store (#41).
 *
 * Read-only and per-entry degrading: an unreadable project or one torn file
 * is reported in `skipped`, never thrown, so the caller can still import the
 * readable sessions. Only the provider directory itself being unreadable
 * (permissions, auth) is a dialog-level `source-unreadable`; a missing
 * directory is simply "no sessions".
 *
 * A scan is cheap to repeat when the caller supplies a `cache` (#41): files
 * whose `mtimeMs`/`size` are unchanged are served from it instead of being
 * read and folded again. Entries for files that disappeared are pruned, so
 * the cache tracks the store rather than growing with every scan.
 *
 * @param {object} [options]
 * @param {string} [options.provider]
 * @param {string} [options.projectsDir]
 * @param {typeof readFile} [options.readFile]
 * @param {typeof readdir} [options.readDir]
 * @param {typeof stat} [options.statFile]
 * @param {Map<string, {mtimeMs: number, size: number, record: object}>} [options.cache]
 * @param {object} [options.logger]
 */
export async function scanClaudeSessions({
  provider = 'claude',
  projectsDir = DEFAULT_PROJECTS_DIR,
  readFile: readText = readFile,
  readDir = readdir,
  statFile = stat,
  cache = null,
  logger = console,
} = {}) {
  if (provider !== 'claude') {
    throw new SessionError('bad-request', `this scanner reads claude sessions, not ${provider}`, { provider })
  }
  let projectEntries
  try {
    projectEntries = await readDir(projectsDir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return { provider, sessions: [], skipped: [] }
    throw new SessionError(
      'source-unreadable',
      `the claude session directory cannot be read: ${projectsDir}`,
      { provider, dir: projectsDir, error: messageOf(error) },
    )
  }

  const skipped = []
  const parsed = []
  const seenFiles = new Set()
  const projectNames = projectEntries
    .filter((entry) => entry?.isDirectory?.())
    .map((entry) => entry.name)
    .sort()
  for (const projectName of projectNames) {
    const projectPath = join(projectsDir, projectName)
    let fileEntries
    try {
      fileEntries = await readDir(projectPath, { withFileTypes: true })
    } catch (error) {
      skipped.push({ file: projectPath, reason: 'directory-unreadable', error: messageOf(error) })
      continue
    }
    const fileNames = fileEntries
      .filter((entry) => entry?.isFile?.() && typeof entry.name === 'string' && entry.name.endsWith('.jsonl'))
      .map((entry) => entry.name)
      .sort()
    for (const fileName of fileNames) {
      const filePath = join(projectPath, fileName)
      let info = null
      try {
        info = await statFile(filePath)
      } catch {
        /* the row timestamps remain the fallback, and nothing can be cached */
      }
      const stamp = typeof info?.mtimeMs === 'number' ? info.mtimeMs : null
      let record = null
      if (cache && stamp !== null) {
        const hit = cache.get(filePath)
        if (hit && hit.mtimeMs === stamp && hit.size === info.size) record = hit.record
      }
      if (!record) {
        let text
        try {
          text = await readText(filePath, 'utf8')
        } catch (error) {
          skipped.push({ file: filePath, reason: 'unreadable', error: messageOf(error) })
          logger?.warn?.(`[dsh-unified-canvas] transcript unreadable: ${filePath}: ${messageOf(error)}`)
          continue
        }
        let transcript
        try {
          transcript = parseClaudeTranscript(text, { providerSessionId: fileName.replace(/\.jsonl$/, '') })
        } catch (error) {
          skipped.push({ file: filePath, reason: 'unparsable', error: messageOf(error) })
          logger?.warn?.(`[dsh-unified-canvas] transcript unparsable: ${filePath}: ${messageOf(error)}`)
          continue
        }
        record = scanRecordOf(transcript)
        if (cache && stamp !== null) cache.set(filePath, { mtimeMs: stamp, size: info.size, record })
      }
      seenFiles.add(filePath)
      parsed.push(stamp !== null ? { ...record, updatedAt: new Date(stamp).toISOString() } : record)
    }
  }
  if (cache) {
    for (const filePath of cache.keys()) {
      if (!seenFiles.has(filePath)) cache.delete(filePath)
    }
  }

  // One file per provider session; a duplicate in another project folder
  // keeps the freshest copy instead of listing the session twice.
  const unique = new Map()
  for (const transcript of parsed) {
    const id = transcript.providerSessionId
    if (typeof id !== 'string' || id === '') continue
    const previous = unique.get(id)
    if (!previous || String(transcript.updatedAt ?? '') > String(previous.updatedAt ?? '')) unique.set(id, transcript)
  }
  const transcripts = [...unique.values()]
  const parents = linkClaudeSessionParents(transcripts)
  const sessions = transcripts
    .map((transcript) => ({
      provider,
      providerSessionId: transcript.providerSessionId,
      title: transcript.title ?? null,
      cwd: transcript.cwd ?? null,
      updatedAt: transcript.updatedAt ?? null,
      leaf: transcript.leaf ?? null,
      turnCount: transcript.turnCount ?? 0,
      skippedLines: transcript.skippedLines ?? 0,
      parentProviderSessionId: parents.get(transcript.providerSessionId) ?? null,
    }))
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''))
      || a.providerSessionId.localeCompare(b.providerSessionId))

  return { provider, sessions, skipped }
}

/** Locate `~/.claude/projects/<slug>/<sessionId>.jsonl`, by id across the
 *  project directories when the computed slug is not there (long paths are
 *  cut and suffixed by Claude Code itself). */
export async function findClaudeSessionFile(providerSessionId, {
  cwd = null,
  projectsDir = DEFAULT_PROJECTS_DIR,
  readDir = readdir,
  canRead = (path) => access(path).then(() => true, () => false),
} = {}) {
  if (typeof providerSessionId !== 'string' || providerSessionId === '') return null
  const name = `${providerSessionId}.jsonl`
  if (typeof cwd === 'string' && cwd) {
    const guess = join(projectsDir, claudeProjectSlug(cwd), name)
    if (await canRead(guess)) return guess
  }
  try {
    const entries = await readDir(projectsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const candidate = join(projectsDir, entry.name, name)
      if (await canRead(candidate)) return candidate
    }
  } catch {
    /* no projects yet */
  }
  return null
}

/**
 * Create the provider source the import driver reads.
 *
 * @param {object} [options]
 * @param {string} [options.projectsDir]
 * @param {typeof readFile} [options.readFile]
 * @param {typeof readdir} [options.readDir]
 * @param {object} [options.logger]
 */
export function createClaudeSource({
  projectsDir = DEFAULT_PROJECTS_DIR,
  readFile: readText = readFile,
  readDir = readdir,
  statFile = stat,
  logger = console,
} = {}) {
  // One source instance lives for the host's lifetime, so repeated scans
  // (dialog reopen, retry) reuse the parse of every untouched transcript.
  const scanCache = new Map()
  return {
    provider: 'claude',
    /** Listing is the same read-only parse as `read`, across the store
     *  (#41); a per-entry failure is reported, never thrown. */
    scan({ provider = 'claude' } = {}) {
      return scanClaudeSessions({ provider, projectsDir, readFile: readText, readDir, statFile, cache: scanCache, logger })
    },
    async read({ provider, providerSessionId, cwd = null } = {}) {
      if (provider && provider !== 'claude') {
        throw new SessionError('source-unreadable', `this source reads claude sessions, not ${provider}`, { provider, providerSessionId })
      }
      const file = await findClaudeSessionFile(providerSessionId, { cwd, projectsDir, readDir })
      if (!file) {
        throw new SessionError('source-unreadable', `no transcript for the claude session ${providerSessionId}`, {
          provider: 'claude',
          providerSessionId,
        })
      }
      let text
      try {
        text = await readText(file, 'utf8')
      } catch (error) {
        logger.warn?.(`[dsh-unified-canvas] transcript unreadable: ${file}: ${messageOf(error)}`)
        throw new SessionError('source-unreadable', `could not read the transcript for ${providerSessionId}`, {
          provider: 'claude',
          providerSessionId,
          file,
        })
      }
      return parseClaudeTranscript(text, { providerSessionId, cwd })
    },
  }
}
