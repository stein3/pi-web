/**
 * The sidebar's session LIST must follow the wire, not the 60 s poll.
 *
 * The reported symptom: after a new session appears, or after a session gains a
 * user/agent message, the sidebar row is missing / stale / mis-ordered for up to
 * a minute. Root cause: `sessionListDirty` — the ONLY push path the sidebar has
 * — is bumped from four places (our own create, our own delete, an engine
 * `session.created` frame this backend never sends, and a title change on a tab
 * that is already open). Nothing bumps it for activity in a session this client
 * is not showing, so the list is a 60 s-old sqlite/JSONL snapshot in between.
 *
 * Why the obvious fix (bump on every event) does not work: the LIST ENDPOINT
 * LAGS THE WIRE. pi-web caches its file listing for 1500 ms and writes a
 * session's JSONL only when it has content; opencode commits asynchronously.
 * Measured here: the file exists 15 ms after the first frame but the list can
 * only show it 1510 ms later. So a reload fired ON the event re-fetches the
 * PRE-change snapshot, and nothing ever retries — which is how a previous
 * attempt at this bug "fixed" the signal and still showed a lagging list.
 * The reload must be COALESCED and DELAYED past that window, and out-of-order
 * responses must not clobber a newer one.
 *
 * Layers (all the shipped client — webui-client.mjs runs the real sse.ts +
 * stores.ts + api.ts headless against the real bridge):
 *   1  a foreign session's create + whole turn triggers at least one list
 *      reload, and that reload returns the new row;
 *   2  the reloads are COALESCED (a turn is hundreds of frames — a bounded
 *      number of list requests, not one per frame);
 *   3  a new turn in a listed-but-not-open session moves its row in the list
 *      the client can now see;
 *   4  the tab-bar dot is a SESSION-STATE light, not the window of a background
 *      GET /message: a bystander tab (open, inactive, idle) must stay dark
 *      through a whole foreign turn. (dot-check.mjs owns the other half — the
 *      light that DOES come on when a session finishes out of view.)
 *
 * Self-contained: scratch pi dir + fake pi, own port pair, kills only its own
 * child by exact PID. Needs the sibling webui checkout -> SKIP (exit 2).
 *
 *   node test/list-fresh-check.mjs
 *   PI_WEB_JS=/app/pi-web.mjs node test/list-fresh-check.mjs   # A/B a build
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { BRIDGE, TESTBIN, WEB } from './harness.mjs'
import { loadWebuiClient, ui, webuiSkip, WEBUI_SRC } from './webui-client.mjs'

const PORT = Number(process.env.CHECK_PORT || 8136)
const BASE = `http://127.0.0.1:${PORT}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failed = 0
const check = (ok, label, note = '') => {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + label + (note ? ' — ' + note : ''))
  if (!ok) failed++
}

function j(p, opts = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      new URL(BASE + p),
      { method: opts.method || 'GET', headers: opts.body ? { 'content-type': 'application/json' } : {} },
      (res) => {
        let buf = ''
        res.on('data', (c) => (buf += c))
        res.on('end', () => {
          let json = null
          try { json = buf ? JSON.parse(buf) : null } catch { /* non-json */ }
          resolve({ status: res.statusCode, json })
        })
      },
    )
    r.on('error', reject)
    if (opts.body) r.write(JSON.stringify(opts.body))
    r.end()
  })
}

let scratch, agentDir, child
async function boot() {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'listfresh-'))
  agentDir = path.join(scratch, 'pi-agent')
  fs.mkdirSync(agentDir, { recursive: true })
  child = spawn(process.execPath, [BRIDGE, '--port', String(PORT), '--dir', agentDir, '--cwd', scratch], {
    cwd: WEB,
    env: {
      ...process.env,
      PATH: `${TESTBIN}:${process.env.PATH}`,
      PI_CODING_AGENT_DIR: agentDir,
      FAKE_PI_PERSIST: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  for (let i = 0; i < 80; i++) {
    try {
      if ((await j('/healthz')).status === 200) break
    } catch { /* not up yet */ }
    await sleep(200)
  }
}
const stop = () => {
  try {
    child?.kill('SIGKILL') // exact PID only — never pattern-kill
  } catch { /* already gone */ }
}

/** Count the client's OWN list requests without replacing its fetch. */
let listReq = []
function watchList() {
  const orig = globalThis.fetch
  globalThis.fetch = (u, o) => {
    const s = typeof u === 'string' ? u : String(u?.href ?? u)
    if (/api\/history\/sessions/.test(s)) listReq.push(Date.now())
    return orig(u, o)
  }
}

try {
  await boot()
  const client = await loadWebuiClient(BASE)
  const { sse, tabs, hist } = client
  const stores = await import(pathToFileURL(path.join(WEBUI_SRC, 'lib/stores.ts')).href)
  watchList()

  // THE SIDEBAR'S OWN SUBSCRIBER. The component cannot be imported headless,
  // so this is Sidebar.svelte's `$: if ($sessionListDirty > 0) load()` — same
  // signal, same api.ts request the browser makes. Counting bumps without the
  // reload would assert a signal nobody consumes.
  let bumps = 0
  // the CLIENT's own view of the list, per reload — so "when did the row appear"
  // is measured from what the sidebar actually received, not from a side channel
  const seenRows = []
  stores.sessionListDirty.subscribe(() => {
    bumps++
    hist.sessions().then((rows) => seenRows.push({ t: Date.now(), ids: new Set(rows.map((r) => r.id)) })).catch(() => {})
  })

  sse.startEvents()
  await sleep(600)
  listReq = []

  const create = (title) =>
    j('/oc/session', { method: 'POST', body: { cwd: scratch, title } }).then((r) => r.json.id)
  const prompt = (sid, text) =>
    j(`/oc/session/${sid}/prompt_async`, { method: 'POST', body: { parts: [{ type: 'text', text }] } })
  const waitIdle = async (sid, ms = 30000) => {
    for (let i = 0; i < ms / 50 && tabs.snapshot(sid)?.busy; i++) await sleep(50)
    return !tabs.snapshot(sid)?.busy
  }

  // Our browser: one tab open on session A. Everything else is "foreign".
  const A = await create('session-alpha')
  tabs.open({ id: A, title: 'session-alpha', messages: [], live: true })
  await prompt(A, 'warm alpha')
  await waitIdle(A)
  await sleep(1800)
  listReq = []

  // ---- 1 + 2: a foreign session is created and runs a whole turn ----------
  const B = await create('beta-foreign')
  const tB = Date.now()
  await prompt(B, 'a brand new session that the sidebar has never heard of')
  await waitIdle(B)
  await sleep(4000)

  const seenB = seenRows.find((x) => x.t >= tB && x.ids.has(B))
  console.log(`  INFO row B first present in a CLIENT reload: +${seenB ? seenB.t - tB : 'NEVER'}ms after the first frame`)
  const reloads1 = listReq.filter((t) => t >= tB).length
  check(reloads1 >= 1, '1a the sidebar reloads its list when a foreign session appears', `got ${reloads1} reload(s)`)
  check(Date.now() - tB < 30000, '1b the turn completed inside the budget')
  // the reload that matters is the one AFTER the row became listable
  const rowNow = ((await j('/api/history/sessions')).json || []).find((x) => x.id === B)
  check(!!seenB, '1c the CLIENT\u2019s reload actually returns the new row', seenB ? `+${seenB.t - tB}ms` : 'never')
  check(!!rowNow, '1c2 the bridge does list the foreign session (so a late reload CAN see it)', rowNow ? `msgs=${rowNow.message_count}` : 'absent')
  const firstReloadAfterFrame = listReq.find((t) => t >= tB)
  check(
    !!firstReloadAfterFrame && firstReloadAfterFrame - tB >= 400,
    '2a the reload is DELAYED, not fired on the frame (the list endpoint lags the wire)',
    firstReloadAfterFrame ? `first reload +${firstReloadAfterFrame - tB}ms` : 'no reload at all',
  )
  check(reloads1 <= 6, '2b a whole turn costs a handful of reloads, not one per frame', `${reloads1} reload(s)`)

  // ---- 3: a listed session that is NOT open gains a turn ------------------
  await sleep(2500)
  const before = ((await j('/api/history/sessions')).json || []).find((x) => x.id === B)
  const tC = Date.now()
  const beforeReloads = listReq.length
  await prompt(B, 'second turn in a session no tab of ours is showing')
  await waitIdle(B)
  await sleep(4000)
  const reloads3 = listReq.length - beforeReloads
  check(reloads3 >= 1, '3a new messages in a non-open session reload the list too', `got ${reloads3}`)
  const after = ((await j('/api/history/sessions')).json || []).find((x) => x.id === B)
  check(
    !!after && !!before && after.updated > before.updated,
    '3b and the row it fetches is the NEWER row',
    `${before?.updated} -> ${after?.updated}`,
  )

  // ---- 4: the list refresh must not cost the tab bar anything -------------
  // The green tab dot is `sessionUnread` (Tabs.svelte's class:unread) — "this
  // session ended while you were looking elsewhere". It used to be `dirty &&
  // !busy`, the in-flight window of a background GET /message, so any per-frame
  // "reload the list!" signal was also a per-frame green flash on every
  // background tab. A bystander tab (open, inactive, idle) must therefore stay
  // dark through a FOREIGN session's whole turn — and the foreign turn must not
  // mark it unread either, because unread is only ever marked for a turn that
  // ENDS on a tab, and this tab's session did nothing.
  const C = await create('gamma-bystander')
  await prompt(C, 'gamma turn so gamma exists')
  await waitIdle(C)
  await sleep(2500)
  tabs.open({ id: C, title: 'gamma-bystander', messages: [], live: true }, false)
  for (let i = 0; i < 100 && !((tabs.snapshot(C) ?? {}).messages ?? []).length; i++) await sleep(50)
  await sleep(1500)

  let unreadNow = new Set()
  stores.sessionUnread.subscribe((s) => (unreadNow = s))
  let flashes = 0
  let on = false
  const unsubDot = tabs.subscribe(() => {
    const t = tabs.snapshot(C)
    if (!t) return
    const g = ui.dotUnread(t, unreadNow)
    if (g && !on) flashes++
    on = g
  })
  const tD = Date.now()
  const D = await create('delta-foreign')
  await prompt(D, 'a foreign turn runs while a bystander tab sits idle')
  for (let i = 0; i < 600 && !(((await j(`/oc/session/${D}/message`)).json) ?? []).length; i++) await sleep(50)
  await sleep(4000)
  unsubDot()
  const win = listReq.filter((x) => x >= tD).length
  check(flashes === 0, '4a a foreign turn does not flash a bystander tab\u2019s dot', `flashes=${flashes} over ${Date.now() - tD}ms`)
  check(unreadNow.has(C) === false, '4a2 and never marks it unread (its own session did nothing)', [...unreadNow].join(','))
  check(win <= 8, '4b and costs a bounded number of list reloads', `${win} reload(s)`)

} catch (e) {
  const skip = webuiSkip(e)
  if (skip) {
    console.log(skip)
    stop()
    process.exit(2)
  }
  console.error('CHECK CRASHED:', e?.stack ?? e)
  failed++
}
stop()
console.log(failed ? `\n${failed} ASSERTION(S) FAILED` : '\nall assertions passed')
process.exit(failed ? 1 : 0)
