// Headless regression check: the session-list ORDERING KEY.
//
// A sidebar row answers "when did this conversation last change", and pi-web
// used to answer it with `fs.statSync(file).mtimeMs`. That is not a transcript
// clock — it is a *file-write* clock, and pi writes the file for reasons that
// are not activity at all:
//
//   * the auto-tiler appends a `session_info` entry the FIRST time an unnamed
//     session is opened cold — so merely LOOKING at an old session jumped it to
//     the top of the sidebar and it stayed there;
//   * a revert appends a `tau:navigate-tree` marker; a model switch appends a
//     `model_change` / `thinking_level_change` entry;
//   * pi writes the file once per appended entry, so any client other than the
//     one reading the list can move every row.
//
// The fix is pi's own rule (`SessionManager.buildSessionInfo` +
// `getMessageActivityTime`): the newest USER/ASSISTANT *message* stamp. This
// check pins all three consequences of that, over HTTP, with mtimes set
// deliberately against the transcript clock:
//
//   1. rows are ordered by the message clock, never by mtime;
//   2. appending a `session_info` entry (and bumping mtime to now) renames the
//      row WITHOUT floating it;
//   3. a fresh fork — header stamped now, copied message stamps old — still
//      sorts first, because the header time is the floor of the key.
//
// Self-contained: seeds a scratch pi dir, spawns pi-web, kills its own child
// (exact PID group).
//
//   node test/order-check.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BRIDGE, REPO_CWD, TESTBIN, WEB, sessionSlug } from './harness.mjs'

const PORT = Number(process.env.ORDER_CHECK_PORT || 8126)
const BASE = `http://127.0.0.1:${PORT}`
const CWD = REPO_CWD
const WS_SLUG = sessionSlug(CWD)

let failed = 0
const ck = (ok, label, note = '') => {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + label + (note ? ' — ' + note : ''))
  if (!ok) failed++
}

// pi stamps entries with epoch-ms numbers on the message and an ISO string on the
// entry, exactly like a real transcript.
const T = (s) => Date.parse(s)
// `header` = when the session was created, `msg` = the newest message stamp,
// `mtime` = when the FILE was last written. Three different clocks on purpose:
// the transcript clock (msg) is the only one a row may be ordered by.
const CLOCKS = {
  old: { header: '2026-01-01T00:00:00.000Z', msg: '2026-03-01T00:00:00.000Z', mtime: '2026-07-01T00:00:00.000Z' },
  mid: { header: '2026-01-02T00:00:00.000Z', msg: '2026-05-01T00:00:00.000Z', mtime: '2026-05-01T00:00:00.000Z' },
  new: { header: '2026-01-03T00:00:00.000Z', msg: '2026-06-01T00:00:00.000Z', mtime: '2026-03-01T00:00:00.000Z' },
}
const iso = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms))

function writeSession(file, id, name, clock) {
  const h = clock.header
  const lines = [
    { type: 'session', version: 3, id, timestamp: h, cwd: CWD },
    { type: 'model_change', id: `${id}-m1`, parentId: null, timestamp: h, provider: 'testprov', modelId: 'fake-1' },
    { type: 'session_info', id: `${id}-si`, parentId: `${id}-m1`, timestamp: h, name },
    {
      type: 'message',
      id: `${id}-u1`,
      parentId: `${id}-si`,
      timestamp: clock.msg,
      message: { role: 'user', content: [{ type: 'text', text: `order-check ${name}` }], timestamp: T(clock.msg) },
    },
    {
      type: 'message',
      id: `${id}-a1`,
      parentId: `${id}-u1`,
      timestamp: clock.msg,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        timestamp: T(clock.msg),
        usage: { input: 10, output: 20, cacheRead: 0, reasoning: 5, totalTokens: 30, cost: {} },
      },
    },
  ]
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
  // mtime is the whole point: set it explicitly, against the message clock
  const at = new Date(T(clock.mtime))
  fs.utimesSync(file, at, at)
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'piweb-order-'))
const SDIR = path.join(scratch, 'sessions')
const fname = (id) => `${id.slice(0, 8)}_${id}.jsonl`
const F = (id) => path.join(SDIR, WS_SLUG, fname(id))

const OLD = '01aa0000-0000-7000-8000-000000000001'
const MID = '01bb0000-0000-7000-8000-000000000002'
const NEW = '01cc0000-0000-7000-8000-000000000003'
writeSession(F(OLD), OLD, 'order-check old', CLOCKS.old)
writeSession(F(MID), MID, 'order-check mid', CLOCKS.mid)
writeSession(F(NEW), NEW, 'order-check new', CLOCKS.new)

const child = spawn(
  process.execPath,
  [BRIDGE, '--port', String(PORT), '--host', '127.0.0.1', '--dir', scratch, '--cwd', CWD],
  { cwd: WEB, env: { ...process.env, PATH: `${TESTBIN}:${process.env.PATH}` }, stdio: 'ignore', detached: true },
)
const stop = () => {
  try {
    process.kill(-child.pid, 'SIGKILL') // the group THIS check spawned, never a pattern
  } catch {
    /* already gone */
  }
}

const j = async (p) => {
  try {
    const r = await fetch(BASE + p)
    return { status: r.status, body: await r.json().catch(() => null) }
  } catch {
    return { status: 0, body: null }
  }
}
const rows = async () => (await j('/api/history/sessions')).body ?? []
const rowOf = (list, id) => list.find((r) => r.id === id)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** poll until `fn(rows)` is true (the bridge caches its file list 1500 ms) */
async function until(fn, ms = 15000) {
  const deadline = Date.now() + ms
  let last = []
  for (;;) {
    last = await rows()
    if (fn(last)) return { ok: true, list: last }
    if (Date.now() > deadline) return { ok: false, list: last }
    await sleep(300)
  }
}

try {
  // ---- the fixtures must be visible at all ---------------------------------
  const seen = await until((l) => rowOf(l, OLD) && rowOf(l, MID) && rowOf(l, NEW))
  ck(seen.ok, 'all three fixtures are listed', `${seen.list.length} rows`)
  const order = (l) => [OLD, MID, NEW].map((id) => l.findIndex((r) => r.id === id))

  // ---- 1. ORDER = the message clock, never mtime ---------------------------
  // mtime order is old(2026-07) > mid(2026-05) > new(2026-03); the transcript
  // clock is new(2026-06) > mid(2026-05) > old(2026-03) — EXACTLY reversed. An
  // mtime ordering key therefore returns [old, mid, new].
  const i0 = order(seen.list)
  ck(
    i0[0] > i0[1] && i0[1] > i0[2],
    'rows sort newest-conversation-first even though that file is the OLDEST on disk',
    `indices old/mid/new = ${i0.join(',')} (an mtime key would read 0,1,2)`,
  )
  const rNew = rowOf(seen.list, NEW)
  const rOld = rowOf(seen.list, OLD)
  ck(
    rNew?.updated === T(CLOCKS.new.msg),
    'row.updated is the message stamp, not the file mtime',
    `got ${iso(rNew?.updated)}, want ${iso(T(CLOCKS.new.msg))} (mtime says ${iso(T(CLOCKS.new.mtime))})`,
  )
  ck(
    rOld?.updated === T(CLOCKS.old.msg),
    'the stale-but-recently-stamped file does NOT report its mtime',
    `got ${iso(rOld?.updated)}, want ${iso(T(CLOCKS.old.msg))}`,
  )

  // ---- 2. a title append renames the row without floating it ---------------
  // Exactly what the auto-tiler does on a cold open (and what PATCH /title does
  // for a session with no child): append a session_info entry, mtime -> now.
  const touchedAt = Date.now()
  const appended = { type: 'session_info', timestamp: new Date(touchedAt).toISOString(), name: 'order-check renamed' }
  fs.appendFileSync(F(OLD), JSON.stringify(appended) + '\n')
  const nowDate = new Date(touchedAt)
  fs.utimesSync(F(OLD), nowDate, nowDate)

  // the row must have RE-READ the file: the new title proves the cache moved, so
  // an unchanged position is the ordering key working, not a stale read
  const renamed = await until((l) => rowOf(l, OLD)?.title === 'order-check renamed')
  ck(renamed.ok, 'the appended title reached the sidebar (so the row really re-read)', `title=${JSON.stringify(rowOf(renamed.list, OLD)?.title)}`)
  const i1 = order(renamed.list)
  ck(
    i1[0] > i1[1] && i1[1] > i1[2],
    'a session_info append did NOT float the old session to the top',
    `indices old/mid/new = ${i1.join(',')} (its mtime is now the newest file on disk)`,
  )
  ck(
    rowOf(renamed.list, OLD)?.updated === T(CLOCKS.old.msg),
    'row.updated survived a rename + mtime bump',
    `got ${new Date(rowOf(renamed.list, OLD)?.updated).toISOString()}`,
  )

  // ---- 3. the live projection agrees with the row ---------------------------
  // Opening a tab resumes a child, and tau's `lastActiveAt` is "now", so the
  // session frame and the sidebar row must answer with the SAME clock — one
  // surface reading mtime and the other reading tau is how a row floats on a
  // click and then falls back on the next poll.
  const got = await j(`/oc/session/${NEW}`)
  const liveUpdated = got.body?.time?.updated
  const rowUpdated = rowOf(await rows(), NEW)?.updated
  ck(
    liveUpdated === T(CLOCKS.new.msg),
    'GET /oc/session/{id} answers with the transcript clock, not tau attach time',
    `got ${iso(liveUpdated)}, want ${iso(T(CLOCKS.new.msg))} (the child attached at ${new Date().toISOString()})`,
  )
  ck(liveUpdated === rowUpdated, 'the live frame and the sidebar row carry one clock', `${liveUpdated} vs ${rowUpdated}`)

  // ---- 4. a fresh fork still sorts first -----------------------------------
  // A fork copies the parent's OLD message stamps and writes a header stamped
  // now; the header is the floor of the key, so the new row lands on top instead
  // of buried under sessions that have since been talked in.
  const FORK = '01dd0000-0000-7000-8000-000000000004'
  const forkNow = new Date().toISOString()
  writeSession(F(FORK), FORK, 'order-check fork', { header: forkNow, msg: CLOCKS.new.msg, mtime: forkNow })
  const forked = await until((l) => !!rowOf(l, FORK))
  ck(forked.ok, 'the fork row appears')
  const fr = rowOf(forked.list, FORK)
  ck(
    fr?.updated === T(forkNow),
    'the fork is ordered by its own creation time (header is the floor)',
    `got ${iso(fr?.updated)}, want ${iso(T(forkNow))}`,
  )
  ck(
    (forked.list ?? [])[0]?.id === FORK,
    'the fresh fork is the FIRST row, above every older conversation',
    `first row = ${JSON.stringify(forked.list?.[0]?.title)}`,
  )
} finally {
  stop()
  try {
    fs.rmSync(scratch, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

console.log(failed ? `\norder-check: FAILED (${failed})` : '\norder-check: ok')
process.exitCode = failed ? 1 : 0
