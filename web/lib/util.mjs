// pi-web/lib/util.mjs — small shared helpers.
import fs from 'node:fs'
import path from 'node:path'
import { PI_CWD } from './config.mjs'

function apiErr(message, name = 'APIError') {
  return { name, data: { message: String(message) } }
}

// The `name` on an error frame is BEHAVIOUR, not cosmetics: the webui's
// isAborted() filters MessageAbortedError out of its error tiles and renders a
// muted note instead of a red one (sse.ts session.error, Transcript.svelte).
// So the classification lives here, in one place, never at a call site.
function abortErr(message) {
  return apiErr(message, 'MessageAbortedError')
}

// A DIFFERENT envelope, on purpose: the webui's isSessionBusy() reads `.name`
// and its abort/retry path reads `.error` — not `data.message`. Do not fold
// this into apiErr(); the three 409s in router.mjs are what it exists for.
function busyErr(message) {
  return { error: String(message), name: 'SessionBusyError' }
}

/**
 * pi records a failed turn ON THE MESSAGE: `stopReason:"error"` plus
 * `errorMessage` (a user abort is `stopReason:"aborted"`), and there is no
 * message-level `error` key. The LIVE message_end frame and the HISTORY row
 * projection both run this, so the two surfaces cannot disagree about the name
 * — a snapshot has to equal the delta sum.
 * Returns null when the message did not fail.
 */
function turnErr(m) {
  if (!m) return null
  // An already-shaped error object (older transcripts) passes through with its
  // own name intact — rewriting it would re-classify someone else's failure.
  if (m.error && typeof m.error === 'object') return m.error
  const message = typeof m.error === 'string' ? m.error : m.errorMessage
  if (message == null || message === '') return null
  return m.stopReason === 'aborted' ? abortErr(message) : apiErr(message)
}

// prompt_async file parts arrive in the opencode engine's shape:
// {type:'file', mime, url:'data:<mime>;base64,…'}. pi wants ImageContent blocks:
// {type:'image', data:<base64>, mimeType}. Returns null for anything else.
function fileToImage(p) {
  if (!p || p.type !== 'file') return null
  const m = /^data:([^;,]+);base64,([\s\S]*)$/.exec(p.url ?? '')
  if (!m) return null
  if (!m[1].startsWith('image/')) return null
  return { type: 'image', data: m[2], mimeType: m[1] }
}
function expandHome(p) {
  if (!p) return ''
  if (p === '~') return process.env.HOME || p
  if (p.startsWith('~/')) return path.join(process.env.HOME || '', p.slice(2))
  return p
}

let ceilingCache = null
/** The workspace nothing may escape. realpath'd once, so a symlinked root still compares. */
function workspaceCeiling() {
  if (ceilingCache === null) {
    try {
      ceilingCache = fs.realpathSync(PI_CWD)
    } catch {
      ceilingCache = PI_CWD // a dead --cwd: callers 4xx below, which is correct
    }
  }
  return ceilingCache
}
const withinCeiling = (p, root = workspaceCeiling()) => p === root || p.startsWith(root + path.sep)

/**
 * A transcript's header cwd is a snapshot of the workspace as it was when the
 * session STARTED, and workspaces get renamed and moved (a repo dir rename is
 * enough). pi will not run in a directory that is gone: tau throws
 * `Directory not found: <cwd>` (pi-tau-web-server/bin/sessions.js:168) BEFORE it
 * spawns, so every route through `sessionFor` rejects — the session stops being
 * readable, let alone sendable — while the sidebar keeps advertising a workspace
 * that does not exist. So a header cwd is honoured only if it is still a
 * directory; otherwise fall back to its nearest existing ANCESTOR (the repo moved,
 * its parent did not) and finally to PI_CWD. Never the filesystem root: a
 * transcript carried in from another machine must not put a pi child in `/`.
 */
function liveCwd(p) {
  if (!p) return ''
  let cur = path.resolve(expandHome(String(p)))
  for (;;) {
    if (cur === path.parse(cur).root) return ''
    try {
      if (fs.statSync(cur).isDirectory()) return cur
    } catch {}
    const up = path.dirname(cur)
    if (up === cur) return ''
    cur = up
  }
}

export { apiErr, abortErr, busyErr, turnErr, expandHome, fileToImage, liveCwd, withinCeiling, workspaceCeiling }
