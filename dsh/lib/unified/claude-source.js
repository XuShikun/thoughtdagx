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

import { access, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SessionError, messageOf } from './contract.js'

/** `CLAUDE_CONFIG_DIR` moves the whole config directory (the same rule the
 *  live-session registry follows), so the transcripts move with it. */
export function defaultClaudeProjectsDir({ env = process.env, home = homedir() } = {}) {
  const configDir = typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR !== ''
    ? env.CLAUDE_CONFIG_DIR
    : join(home, '.claude')
  return join(configDir, 'projects')
}

export const DEFAULT_PROJECTS_DIR = defaultClaudeProjectsDir()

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
      continue
    }
    if (!row || typeof row !== 'object') continue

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
    if ((row.type === 'user' || row.type === 'assistant') && typeof row.uuid === 'string') {
      mainSeen = true
      leaf = row.uuid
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
  }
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
    const guess = join(projectsDir, cwd.replace(/[/.]/g, '-'), name)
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
  logger = console,
} = {}) {
  return {
    provider: 'claude',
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
