// A dismissed compaction alert must stay dismissed.
//
// The bug (graph #863): the bridge's `entry.compaction` is STICKY on purpose —
// pi leaves no durable trace of a cancelled/failed summary (no JSONL entry, and
// session_compact_failed never leaves the extension runner, #547), so the live
// child record is the only thing that survives into GET /oc/session/status, and
// the webui deliberately re-derives live state from that poll (#545). The × in
// the transcript only deleted the CLIENT copy, so the next poll re-added it:
// the alert was undismissable.
//
// Layer 1 (diagnostic) shows what the bridge keeps serving — it must keep
// serving it, that stickiness is the feature.
// Layer 2 runs the REAL webui store (stores.ts syncCompactionFromStatus +
// clearCompactionState), i.e. the shipped dismiss and the shipped re-syncs, and
// asserts the dismissal ladder:
//   alert -> × -> still gone after the 10s status tick and after catchUp()
//   -> a NEW compaction failure still alerts (no blanket suppression)
//   -> a reload (fresh store, persisted dismissal) stays gone
//
// Self-contained: boots its own pi-web (fake pi, FAKE_PI_COMPACT=abort), kills
// its OWN child by exact PID.
//
//   node test/compaction-dismiss-check.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { BRIDGE, WEB } from './harness.mjs'
import { loadWebuiClient, WEBUI_SRC, webuiSkip } from './webui-client.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// 8142: its own slot, never telemetry-check's 8126/8127.
const PORT = Number(process.env.CMP_DISMISS_CHECK_PORT || process.env.CHECK_PORT || 8142)
const BASE = `http://127.0.0.1:${PORT}`

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const check = (ok, label) => {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + label)
  if (!ok) failed++
}

const req = (p, opts = {}) =>
  new Promise((resolve, reject) => {
    const r = http.request(
      new URL(BASE + p),
      { method: opts.method || 'GET', headers: opts.body ? { 'content-type': 'application/json' } : {} },
      (res) => {
        let buf = ''
        res.on('data', (c) => (buf += c))
        res.on('end', () => {
          let json = null
          try {
            json = buf ? JSON.parse(buf) : null
          } catch {
            /* non-json */
          }
          resolve({ status: res.statusCode, json, body: buf })
        })
      },
    )
    r.on('error', reject)
    if (opts.body) r.write(JSON.stringify(opts.body))
    r.end()
  })

const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'cmpdismiss-'))
const AGENT = path.join(SCRATCH, 'pi-agent')
fs.mkdirSync(AGENT, { recursive: true })
const child = spawn(process.execPath, [BRIDGE, '--port', String(PORT), '--dir', AGENT, '--cwd', SCRATCH], {
  cwd: WEB,
  env: {
    ...process.env,
    PATH: `${HERE}:${process.env.PATH}`,
    PI_CODING_AGENT_DIR: AGENT,
    FAKE_PI: '1',
    FAKE_PI_COMPACT: 'abort',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let log = ''
child.stdout.on('data', (d) => (log += d))
child.stderr.on('data', (d) => (log += d))
const kill = () => {
  try {
    child.kill('SIGKILL')
  } catch {}
}

let ok = false
for (let i = 0; i < 60 && !ok; i++) {
  try {
    ok = (await req('/healthz')).status === 200
  } catch {
    await sleep(200)
  }
}
if (!ok) {
  console.log('bridge did not boot:\n' + log.slice(-1500))
  kill()
  process.exit(1)
}

const sid = (await req('/oc/session', { method: 'POST', body: { cwd: SCRATCH, title: 'cmp-dismiss' } })).json?.id
if (!sid) {
  console.log('no session:\n' + log.slice(-800))
  kill()
  process.exit(1)
}

let client
try {
  client = await loadWebuiClient(BASE)
} catch (e) {
  const skip = webuiSkip(e)
  console.log(skip ?? `CLIENT LOAD ERROR ${e?.stack ?? e}`)
  kill()
  process.exit(skip ? 2 : 1)
}
const { tabs, oc } = client
// the store functions are the shipped dismiss + the shipped re-seed paths
const stores = await import(pathToFileURL(path.join(WEBUI_SRC, 'lib/stores.ts')).href)
const { compactionStates, clearCompactionState, syncCompactionFromStatus } = stores

tabs.open({
  id: sid,
  title: 'cmp-dismiss',
  cwd: SCRATCH,
  messages: [],
  parts: new Map(),
  busy: false,
  compacting: false,
  live: true,
  dirty: false,
  pending: false,
})

// Transcript.svelte: `$: cmpFailure = !!cmpState && cmpState.state !== 'ok' &&
// cmpState.state !== 'running'` — that predicate alone decides whether the box
// (and its ×) renders, so the check reads the store through it, not raw.
const read = () => {
  let v = {}
  compactionStates.subscribe((x) => (v = x))()
  return v[sid]
}
const alertShown = () => {
  const c = read()
  return !!c && c.state !== 'ok' && c.state !== 'running'
}
const poll = async () => (await req('/oc/session/status')).json

const summarize = async (label) => {
  const r = await req(`/oc/session/${sid}/summarize`, { method: 'POST', body: { providerID: 'testprov', modelID: 'fake-1' } })
  console.log(`  ${label}: summarize ->`, r.status, String(JSON.stringify(r.json)).slice(0, 100))
  await sleep(500) // compaction_end lands async; the box exists after this
}

try {
  await summarize('first')

  // ---- layer 1 (diagnostic): what the bridge keeps serving ----
  const polls = []
  for (let i = 0; i < 4; i++) {
    polls.push((await poll())[sid]?.compaction ?? null)
    await sleep(200)
  }
  console.log('BRIDGE GET /session/status -> [id].compaction, 4 consecutive polls:')
  polls.forEach((p, i) => console.log(`  poll${i}: ${JSON.stringify(p)}`))

  // ---- layer 2: the shipped client, through its shipped paths ----
  syncCompactionFromStatus(await poll())
  check(alertShown(), 'a cancelled compaction shows its alert box')

  clearCompactionState(sid) // the × (Transcript.svelte)
  check(!alertShown(), 'the × clears the alert')

  // Sidebar.svelte refreshBusy -> syncCompactionFromStatus, every 10s
  syncCompactionFromStatus(await poll())
  check(!alertShown(), 'the alert stays gone after a status poll (10s watchdog tick)')

  // sse.ts hydrateStatus()/catchUp() on stream re-open -> same sync. Use the
  // client's own fetch path (oc.status) so a fix cannot hide behind req().
  syncCompactionFromStatus(await oc.status())
  check(!alertShown(), 'the alert stays gone after catchUp() on stream re-open')

  // Simulated reload: a FRESH store, but the browser (localStorage) remembers
  // the dismissal — the poll must not resurrect the box.
  compactionStates.set({})
  syncCompactionFromStatus(await poll())
  check(!alertShown(), 'the dismissal survives a reload (store rebuilt from the poll)')

  // The dismissal must be per-record, not per-session-forever: a NEW compaction
  // that fails again has to alert again.
  await summarize('second')
  syncCompactionFromStatus(await poll())
  check(alertShown(), 'a NEW cancelled compaction alerts again after the dismissal')
} catch (e) {
  console.log('ERROR ' + (e?.stack ?? e))
  failed++
}

kill()
fs.rmSync(SCRATCH, { recursive: true, force: true })
console.log(failed ? `\n${failed} FAIL` : '\ncompaction dismiss OK')
process.exit(failed ? 1 : 0)
