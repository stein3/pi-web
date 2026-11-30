import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { liveCwd, expandHome, apiErr, abortErr, busyErr, turnErr, fileToImage } from '../../web/lib/util.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

test('liveCwd keeps an existing dir', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-'))
  assert.equal(liveCwd(d), d)
  fs.rmSync(d, { recursive: true })
})

test('liveCwd falls back to nearest existing ancestor', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-'))
  const gone = path.join(d, 'renamed', 'child')
  assert.equal(liveCwd(gone), d)
  fs.rmSync(d, { recursive: true })
})

test('liveCwd never returns the filesystem root', () => {
  assert.equal(liveCwd('/definitely/does/not/exist/anywhere'), '')
  assert.equal(liveCwd(''), '')
})

test('expandHome handles ~', () => {
  const home = process.env.HOME
  assert.equal(expandHome('~/x'), path.join(home, 'x'))
  assert.equal(expandHome('~'), home)
  assert.equal(expandHome('/abs'), '/abs')
})

test('apiErr shape', () => {
  assert.deepEqual(apiErr('boom', 'X'), { name: 'X', data: { message: 'boom' } })
})

// The `name` decides what the webui draws (red tile + persist vs a muted note),
// so the builders are the contract — pin all three envelopes here.
test('error builders: the three envelopes the webui branches on', () => {
  assert.deepEqual(apiErr('boom'), { name: 'APIError', data: { message: 'boom' } })
  assert.deepEqual(abortErr('aborted'), { name: 'MessageAbortedError', data: { message: 'aborted' } })
  // busy is NOT apiErr-shaped: isSessionBusy() reads .name, the retry path reads .error
  assert.deepEqual(busyErr('session is streaming'), { error: 'session is streaming', name: 'SessionBusyError' })
  assert.equal(busyErr('x').data, undefined)
})

test('turnErr classifies pi\u2019s message-level failure record', () => {
  // the real transcript shape: stopReason + errorMessage, no `error` key
  assert.deepEqual(
    turnErr({ stopReason: 'error', errorMessage: 'Provider finish_reason: network_error' }),
    { name: 'APIError', data: { message: 'Provider finish_reason: network_error' } },
  )
  // pi's own abort marker → the webui suppresses the tile
  assert.deepEqual(
    turnErr({ stopReason: 'aborted', errorMessage: 'This operation was aborted' }),
    { name: 'MessageAbortedError', data: { message: 'This operation was aborted' } },
  )
  assert.equal(turnErr({ stopReason: 'stop' }), null)
  assert.equal(turnErr({ stopReason: 'error', errorMessage: '' }), null)
  assert.equal(turnErr(null), null)
  // an already-shaped error object keeps its own name (older transcripts)
  const prior = { name: 'AbortedError', data: { message: 'x' } }
  assert.equal(turnErr({ error: prior }), prior)
  // a bare string error still reaches the client
  assert.deepEqual(turnErr({ stopReason: 'error', error: 'boom' }), { name: 'APIError', data: { message: 'boom' } })
})

test('fileToImage converts a data URL file part', () => {
  const out = fileToImage({ type: 'file', url: 'data:image/png;base64,AAAA', mime: 'image/png' })
  assert.deepEqual(out, { type: 'image', data: 'AAAA', mimeType: 'image/png' })
  assert.equal(fileToImage({ type: 'file', url: 'data:text/plain;base64,AAAA' }), null)
  assert.equal(fileToImage({ type: 'text' }), null)
})