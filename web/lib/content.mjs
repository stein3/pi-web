// pi-web/lib/content.mjs — pi content shapes -> strings and timestamps.

function textOf(content) {
  if (typeof content === 'string') return content
  // `tool_execution_end` hands over the whole ToolResult object
  // ({ content, details }), not its content blocks — unwrap it or the row
  // renders with no output until the toolResult message_end lands.
  if (content && typeof content === 'object' && !Array.isArray(content) && 'content' in content)
    return textOf(content.content)
  if (Array.isArray(content))
    return content
      .filter((b) => b?.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
  return ''
}
function safeJson(s) {
  if (typeof s !== 'string') return s ?? {}
  try {
    return JSON.parse(s)
  } catch {
    return { _raw: s }
  }
}
/**
 * The text a RUNNING tool's partial frame carries.
 *
 * Not just `textOf`, for two reasons:
 *  - pi's `tool_execution_update.partialResult` is the whole ToolResult OBJECT
 *    ({ content, details }, docs/json.md), and the webui's `toolOutputOf()`
 *    returns '' for a non-string — so passing it raw was indistinguishable
 *    from "no output yet", and a long command showed a spinner until it
 *    returned (test/toolstream-check.mjs).
 *  - every update re-sends the WHOLE retained tail, which saturates at pi's own
 *    output cap (measured: 4000 lines fed -> a 50 KB snapshot) at roughly one
 *    frame per BASH_UPDATE_THROTTLE_MS (100 ms, core/tools/renderers/bash.js).
 *    Uncapped that is ~45 MB per browser tab for a 90-second chatty command,
 *    for a collapsed row that displays ONE line. So keep the tail — the part
 *    that changes — and let `tool_execution_end` carry the authoritative whole
 *    result. Cut on a line boundary so the retained text never opens mid-line.
 */
const LIVE_TOOL_TEXT_MAX = Math.max(0, Number(process.env.PI_WEB_TOOL_PARTIAL_CHARS ?? 8192))
function liveToolText(partial, max = LIVE_TOOL_TEXT_MAX) {
  const s = textOf(partial)
  if (!max || s.length <= max) return s
  let cut = s.length - max
  const nl = s.indexOf('\n', cut)
  if (nl !== -1 && nl + 1 < s.length) cut = nl + 1
  return s.slice(cut)
}
/**
 * pi stamps messages with epoch **milliseconds numbers** (`1792713118085`),
 * not ISO strings — and `Date.parse(number)` is NaN (it stringifies first),
 * which silently turned every `created` into "right now". Accept numbers
 * before falling back to Date.parse. Returns 0 for anything unusable, so a
 * caller can tell "no timestamp" from "now".
 *
 * The sec->ms promotion is BANDED to `1e9 <= ts < 1e12`, i.e. a number that can
 * actually be an epoch in seconds (2001-09-09 .. 2001-09-08 as ms-vs-s is
 * ambiguous only in that window). An un-banded `ts < 1e12` scaled EVERY small
 * number, so a duration, a relative offset, or a test fixture reading `2000`
 * became 2,000,000 — 33 minutes into 1970 — which is how a tool window lost its
 * duration badge instead of rendering 300 ms. `0` stays `0` (falsy = "no
 * timestamp"), and real pi stamps (>= 1e12 since Sep 2001) never enter the band.
 */
function numMs(ts) {
  if (ts >= 1e9 && ts < 1e12) return ts * 1000
  return ts
}
function toMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return numMs(ts)
  if (ts) {
    const t = Date.parse(ts)
    if (!Number.isNaN(t)) return t
  }
  return 0
}
function isoMs(ts) {
  // The number path is kept explicit: `isoMs(0)` was 0 and must stay 0 — a caller
  // that sorted by it relied on falsy meaning "no timestamp", not "right now".
  if (typeof ts === 'number' && Number.isFinite(ts)) return numMs(ts)
  return toMs(ts) || Date.now()
}
/**
 * The transcript's OWN clock — what a sidebar row's `updated` means.
 *
 * File mtime is NOT it. pi appends a `session_info` entry the first time an
 * unnamed session is merely OPENED (the auto-tiler), and appends navigation
 * markers on a revert, so an mtime-ordered sidebar reordered the whole list on a
 * click and a browse could float a session nobody talked in. Same rule as pi's
 * own session list (`core/session-manager.ts` `buildSessionInfo` +
 * `getMessageActivityTime`): the newest USER/ASSISTANT message stamp. A
 * `toolResult` / `model_change` / `thinking_level_change` / `session_info` entry
 * is not activity — pi excludes them, and that exclusion is the whole fix.
 *
 * The header timestamp is the floor, not just a fallback: a fork copies its
 * parent's old message stamps, and its header is written NOW, so max(activity,
 * header) keeps a fresh fork at the top of the list without letting a rename
 * float anything. `fallback` (the file mtime) is only for a header pi never
 * stamped.
 */
function lastActivityMs(entries, header, fallback = 0) {
  let best = 0
  for (const e of entries ?? []) {
    if (e?.type !== 'message') continue
    const m = e.message
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) continue
    // pi's message stamp is the source of truth; the entry's own ISO timestamp is
    // the fallback for a build that does not put one on the message.
    const t = toMs(m.timestamp) || toMs(e.timestamp)
    if (t > best) best = t
  }
  return Math.max(best, toMs(header?.timestamp)) || fallback
}

export { isoMs, lastActivityMs, liveToolText, safeJson, textOf, toMs }
