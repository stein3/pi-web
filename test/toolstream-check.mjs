/**
 * A long-running command must show its output WHILE IT RUNS, not only when it
 * returns.
 *
 * pi's bash tool reports partial results (onUpdate every ~100 ms,
 * core/tools/bash.js + renderers/bash.js BASH_UPDATE_THROTTLE_MS), rpc-mode
 * forwards `tool_execution_update` verbatim (modes/rpc/rpc-mode.js ->
 * modes/json-event.js), and the webui renders an output box for ANY tool part
 * whose `state.output` is a non-empty string — even while status is `running`
 * (components/Transcript.svelte `{#if out}`; the `…` placeholder only shows
 * when there is no output at all).
 *
 * So the only thing between "streaming" and "a spinner until the command
 * finishes" is the bridge's one line that turns a partialResult into
 * `state.output`. partialResult is a ToolResult OBJECT ({ content: [...],
 * details }) — pi's docs/json.md is explicit — and `toolOutputOf()` in the
 * webui returns '' for anything that is not a string, so handing the object
 * over is silently indistinguishable from handing over nothing. This check
 * taps the live wire and asserts the running frames carry growing TEXT.
 *
 * Self-contained: scratch dir, FAKE_PI_PARTIAL=1 fake pi, own child on
 * TOOL_STREAM_PORT (default 8141 — clear of every sibling default), killed by exact
 * PID.
 *
 *   node test/toolstream-check.mjs
 *   PI_WEB_JS=/path/to/pre-fix/pi-web.mjs node test/toolstream-check.mjs   # prove it bites
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { BRIDGE, TESTBIN, WEB } from './harness.mjs'

const PORT = Number(process.env.TOOL_STREAM_PORT || 8141)
const BASE = `http://127.0.0.1:${PORT}`
// Small on purpose: the point is that the bridge caps the LIVE preview tail, not
// the number itself. 8192 (the default) is ~160 lines of a chatty command.
const CAP = 120
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let failed = 0
const check = (ok, label, note = '') => {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + label + (note ? ` — ${note}` : ''))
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
}

let scratch, agentDir, child, log = ''
function boot() {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'toolstreamcheck-'))
  agentDir = path.join(scratch, 'pi-agent')
  fs.mkdirSync(agentDir, { recursive: true })
  child = spawn(process.execPath, [BRIDGE, '--port', String(PORT), '--dir', agentDir, '--cwd', scratch], {
    cwd: WEB,
    env: {
      ...process.env,
      PATH: `${TESTBIN}:${process.env.PATH}`,
      PI_CODING_AGENT_DIR: agentDir,
      FAKE_PI_PARTIAL: '1',
      PI_WEB_TOOL_PARTIAL_CHARS: String(CAP),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => (log += d))
  child.stderr.on('data', (d) => (log += d))
}
const stop = () => {
  try {
    child?.kill('SIGKILL') // exact PID only — never pattern-kill
  } catch {
    /* already gone */
  }
}

const isBashTool = (f) =>
  f.type === 'message.part.updated' && f.properties?.part?.type === 'tool' && f.properties.part.tool === 'bash'

function collectFrames(probeMs = 90000) {
  const frames = []
  let req = null
  const stop = () => {
    try {
      req?.destroy()
    } catch {
      /* already closed */
    }
  }
  const done = new Promise((resolve) => {
    req = http.get(`${BASE}/oc/event`, (res) => {
      let buf = ''
      res.on('data', (c) => {
        buf += c
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const d = frame.split('\n').find((l) => l.startsWith('data: '))
          if (!d) continue
          try {
            frames.push(JSON.parse(d.slice(6)))
          } catch {
            /* ignore */
          }
        }
      })
      req.on('close', () => resolve(true))
    })
    req.on('error', () => resolve(false))
    setTimeout(stop, probeMs).unref()
  })
  return { frames, done, stop }
}

try {
  boot()
  let up = false
  for (let i = 0; i < 80 && !up; i++) {
    try {
      const r = await j('/oc/session/status')
      up = r.status > 0
    } catch {
      /* not listening yet */
    }
    if (!up) await sleep(250)
  }
  check(up, 'bridge is up')

  const created = await j('/oc/session', { method: 'POST', body: { cwd: scratch, title: 'toolstream-check' } })
  const sid = created.json?.id
  check(!!sid, `session created (${created.status})`)

  const probe = collectFrames()
  await sleep(250) // the tap must exist BEFORE the turn
  await j(`/oc/session/${sid}/prompt_async`, { method: 'POST', body: { parts: [{ type: 'text', text: 'run the tools' }] } })
  for (let i = 0; i < 160; i++) {
    const st = await j('/oc/session/status')
    if (st.json?.[sid]?.type === 'idle') break
    await sleep(100)
  }
  await sleep(1000)
  probe.stop()
  await probe.done

  const bash = probe.frames.filter(isBashTool).map((f) => f.properties.part)
  const running = bash.filter((p) => p.state?.status === 'running')
  check(running.length >= 3, `the tap saw the bash part while RUNNING (${bash.length} frames, ${running.length} running)`)

  // what the webui can actually draw: a STRING (toolOutputOf() -> '' otherwise)
  const badType = running.filter((p) => p.state?.output !== undefined && typeof p.state.output !== 'string')
  check(
    badType.length === 0,
    'every running frame carries state.output as a string (or nothing)',
    badType.length
      ? `${badType.length} frame(s) carried ${JSON.stringify(badType[0].state.output)} — the webui renders a non-string as empty, so the row sits at "…" until the command returns`
      : '',
  )

  const texts = running.map((p) => p.state?.output).filter((s) => typeof s === 'string' && s)
  const lineCounts = texts.map((s) => s.trimEnd().split('\n').length)
  check(texts.length >= 2, 'at least two running frames carry live output TEXT', `${texts.length} frame(s)`)
  check(
    texts.every((s) => s.length <= CAP),
    `no live frame exceeds the tail cap (${CAP} chars)`,
    texts.length ? `largest ${Math.max(...texts.map((s) => s.length))} chars` : '',
  )
  check(
    Math.max(...(lineCounts.length ? lineCounts : [0])) > 2,
    'several lines accumulate in the live preview as the command runs',
    `line counts: ${lineCounts.join(', ')}`,
  )
  check(
    texts.some((s) => s.length > CAP / 2),
    'the cap trimmed a fat snapshot instead of dropping it (the window slides, it does not blank)',
    `sizes: ${texts.map((s) => s.length).join(', ')}`,
  )
  const last = texts.at(-1) ?? ''
  check(
    last.trimEnd().endsWith('hi') && !last.includes('adapter idle'),
    'the newest line survives the cap and the head is what got dropped',
    JSON.stringify(last.slice(-46)),
  )
  check(
    !texts.some((s) => (s.match(/captured 1s/g) || []).length > 1),
    'snapshots REPLACE (pi re-sends the whole tail each 100 ms), so no accumulated duplication',
    JSON.stringify(texts.at(-1)?.slice(0, 60)),
  )

  const endFrame = bash.at(-1)
  // pi's REAL end frame is the same retained tail as its last partial, uncapped;
  // the fake's fixed result text is 'hi\n' (toolout-check pins it), so assert the
  // contract that matters here: the cap is LIVE-path only.
  check(endFrame?.state?.status === 'completed', 'the bash part ends completed', `got ${endFrame?.state?.status}`)
  check(endFrame?.state?.output === 'hi\n', 'the completed frame still carries the FULL result', JSON.stringify(endFrame?.state?.output))

  if (failed) console.log('\n--- child log (tail) ---\n' + log.split('\n').slice(-25).join('\n'))
} finally {
  stop()
}

console.log(failed ? `\nFAILED: ${failed}` : '\nALL OK')
process.exitCode = failed ? 1 : 0
