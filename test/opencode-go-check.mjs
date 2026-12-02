// ---------------------------------------------------------------------------
// opencode-go-check — the picker follows OpenCode Go's live model catalogue.
//
// pi ships a compiled model list and refreshes a pi.dev overlay every 4 h;
// OpenCode Go changes models more often than either. The bridge fetches
// `GET https://opencode.ai/inference/go/openai/v1/models` with the Go API key
// and REPLACES the cached opencode-go row, so the picker cannot advertise a
// retired model or miss a new one.
//
// Asserted here:
//   1. live chat models replace the store/CLI row (stale ids disappear);
//   2. non-chat catalogue entries (decision/embedding) stay out of the picker;
//   3. context/output limits, names and reasoning efforts come from the wire;
//   4. picker.json hidden patterns still apply to the live row;
//   5. models.json modelOverrides still merge over the live thinking ladder;
//   6. the list is cached, and the request carries the stored API key.
//
// Self-contained: seeds a scratch agent dir and a local catalogue server,
// spawns pi-web with its own `pi` shim (from test/harness's TESTBIN), kills its
// own child.
//
//   node test/opencode-go-check.mjs
//   PI_WEB_JS=<other build> node test/opencode-go-check.mjs   # fail pre-fix
// ---------------------------------------------------------------------------
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { BRIDGE, CHECK_PORT, ENGINE_PORT, REPO_CWD, TESTBIN, WEB } from './harness.mjs'

const PORT = Number(process.env.OPENCODE_GO_CHECK_PORT || CHECK_PORT)
const BASE = `http://127.0.0.1:${PORT}`
const SDIR = path.join(WEB, '.logs', 'opencode-go-check')
const AGENT = path.join(SDIR, 'pi-agent')
const LIVE_PATH = '/go/openai/v1/models'
const LIVE_URL = `http://127.0.0.1:${ENGINE_PORT}${LIVE_PATH}`

let failed = 0
const check = (ok, label, note = '') => {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + label + (note ? ' — ' + note : ''))
  if (!ok) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const req = (p) =>
  new Promise((resolve, reject) => {
    const r = http.request(new URL(BASE + p), { method: 'GET' }, (res) => {
      let buf = ''
      res.on('data', (c) => (buf += c))
      res.on('end', () => resolve({ status: res.statusCode, body: buf }))
    })
    r.on('error', reject)
    r.end()
  })

let hits = 0
let lastAuth = ''
const catalog = http.createServer((rq, rs) => {
  if (rq.url !== LIVE_PATH) {
    rs.writeHead(404)
    rs.end('{}')
    return
  }
  hits++
  lastAuth = rq.headers.authorization ?? ''
  rs.writeHead(200, { 'content-type': 'application/json' })
  rs.end(
    JSON.stringify({
      object: 'list',
      data: [
        {
          id: 'live-alpha',
          type: 'chat',
          name: 'Alpha Live',
          limit: { context: 200000, output: 64000 },
          capabilities: { reasoning: { supported: true, effort: ['low', 'high'] } },
        },
        {
          id: 'live-binary',
          type: 'chat',
          name: 'Binary Live',
          limit: { context: 1000000, output: 131072 },
          capabilities: { reasoning: { supported: true } },
        },
        {
          id: 'live-plain',
          type: 'chat',
          name: 'Plain Live',
          limit: { context: 128000, output: 16384 },
          capabilities: { reasoning: { supported: false } },
        },
        {
          id: 'live-hidden',
          type: 'chat',
          name: 'Hidden Live',
          limit: { context: 32000, output: 4000 },
          capabilities: { reasoning: { supported: false } },
        },
        { id: 'decision-x', type: 'decision', name: 'Decision', limit: { context: 64000 } },
        { id: 'embed-x', type: 'embedding', name: 'Embedding', limit: { context: 8192, output: 0 } },
      ],
    }),
  )
})
await new Promise((done) => catalog.listen(ENGINE_PORT, '127.0.0.1', done))

function seed() {
  fs.mkdirSync(AGENT, { recursive: true })
  fs.writeFileSync(
    path.join(AGENT, 'models-store.json'),
    JSON.stringify({
      'opencode-go': {
        models: [
          {
            id: 'stale-model',
            name: 'Stale Model',
            api: 'openai-completions',
            contextWindow: 65536,
            maxTokens: 8192,
            reasoning: true,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
        checkedAt: Date.now(),
        lastModified: 0,
      },
    }),
  )
  fs.writeFileSync(
    path.join(AGENT, 'models.json'),
    JSON.stringify({
      providers: {
        'opencode-go': {
          modelOverrides: {
            'live-alpha': { thinkingLevelMap: { medium: 'medium' } },
          },
        },
      },
    }),
  )
  fs.writeFileSync(
    path.join(AGENT, 'auth.json'),
    JSON.stringify({ 'opencode-go': { type: 'api_key', key: 'go-test-key' } }),
    { mode: 0o600 },
  )
  fs.writeFileSync(path.join(AGENT, 'picker.json'), JSON.stringify({ mode: 'all', hidden: ['live-hidden'] }))
  fs.writeFileSync(path.join(AGENT, 'settings.json'), '{}\n')
}

let child = null

async function spawnBridge() {
  child = spawn(
    process.execPath,
    [BRIDGE, '--port', String(PORT), '--host', '127.0.0.1', '--dir', AGENT, '--cwd', REPO_CWD],
    {
      cwd: WEB,
      env: {
        ...process.env,
        // the bridge prefers a real env key over auth.json — never let this
        // machine's credential decide which key the check proves is sent
        OPENCODE_API_KEY: '',
        PATH: `${TESTBIN}:${process.env.PATH}`,
        PI_WEB_OPENCODE_GO_MODELS_URL: LIVE_URL,
        PI_WEB_OPENCODE_GO_TTL_MS: '60000',
      },
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: true,
    },
  )
  for (let i = 0; i < 150; i++) {
    if (await req('/status').catch(() => null)) return
    await sleep(100)
  }
  console.log('FAIL pi-web did not come up on ' + PORT)
  failed += 1
}

async function reapBridge() {
  if (!child?.pid) return
  try {
    process.kill(-child.pid, 'SIGKILL') // the group we spawned, never a pattern
  } catch {}
  child = null
  await sleep(250)
}

const goRow = (body) => (JSON.parse(body)?.providers ?? []).find((p) => p.id === 'opencode-go')

// main
fs.rmSync(SDIR, { recursive: true, force: true })
seed()
await spawnBridge()

try {
  const r1 = await req('/oc/config/providers')
  const go = goRow(r1.body)
  const ids = Object.keys(go?.models ?? {}).sort()

  check(!!go, 'opencode-go row is present')
  check(ids.includes('live-alpha') && ids.includes('live-binary') && ids.includes('live-plain'), 'live chat models are listed', JSON.stringify(ids))
  check(!ids.includes('stale-model'), 'the cached/old model list is replaced')
  check(!ids.includes('decision-x') && !ids.includes('embed-x'), 'non-chat catalogue entries stay out of the picker')
  check(!ids.includes('live-hidden'), 'picker.json hidden patterns still apply to live models')

  const alpha = go?.models?.['live-alpha'] ?? {}
  check(alpha.name === 'Alpha Live', 'display name comes from the live catalogue', String(alpha.name))
  check(
    alpha.limit?.context === 200000 && alpha.limit?.output === 64000,
    'context/output limits come from the live catalogue',
    JSON.stringify(alpha.limit),
  )
  check(
    Object.keys(alpha.variants ?? {}).sort().join(',') === 'high,low,medium',
    'efforts become the thinking ladder, with models.json overrides merged in',
    JSON.stringify(alpha.variants),
  )
  check(go?.models?.['live-binary']?.reasoning === true, 'reasoning support is carried without an effort list')
  check(go?.models?.['live-plain']?.reasoning === false, 'a non-reasoning model is not advertised as thinking')
  check(!go?.models?.['live-plain']?.variants, 'a non-reasoning model offers no thinking variants')

  check(hits === 1, 'the live catalogue is fetched once', `hits=${hits}`)
  check(lastAuth === 'Bearer go-test-key', 'the stored API key is sent', lastAuth ? 'auth header present' : 'no auth header')

  await req('/oc/config/providers')
  check(hits === 1, 'a repeat poll uses the cache', `hits=${hits}`)
} finally {
  await reapBridge()
  catalog.close()
}

console.log(failed ? `FAILED ${failed}` : 'ALL CHECKS PASSED')
process.exit(failed ? 1 : 0)
