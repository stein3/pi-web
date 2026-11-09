// Unit tests for web/lib/content.mjs — pure string extraction.
import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { textOf, safeJson, isoMs, lastActivityMs, liveToolText, toMs } from '../../web/lib/content.mjs'

test('textOf: string passthrough', () => {
  assert.equal(textOf('hello'), 'hello')
})

test('textOf: text blocks joined', () => {
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }]), 'ab')
})

test('textOf: unwraps a tool result object', () => {
  assert.equal(textOf({ content: [{ type: 'text', text: 'out' }], details: { huge: 'x' } }), 'out')
  // details must NOT ride along — only content blocks count
  assert.equal(textOf({ content: 'plain' }), 'plain')
})

test('textOf: array of non-text yields empty string', () => {
  assert.equal(textOf([{ type: 'tool' }]), '')
  assert.equal(textOf(null), '')
  assert.equal(textOf(undefined), '')
})

test('safeJson: parses or wraps raw', () => {
  assert.deepEqual(safeJson('{"a":1}'), { a: 1 })
  assert.deepEqual(safeJson('not json'), { _raw: 'not json' })
  assert.deepEqual(safeJson({ already: true }), { already: true })
})

test('isoMs: ms numbers pass through, sec numbers scale, strings parse', () => {
  assert.equal(isoMs(1700000000000), 1700000000000)
  assert.equal(isoMs(1700000000), 1700000000000)
  assert.equal(isoMs('2024-01-01T00:00:00.000Z'), Date.parse('2024-01-01T00:00:00.000Z'))
})

test('isoMs: the sec->ms promotion is BANDED — small numbers are offsets, not epochs', () => {
  // Un-banded (`ts < 1e12`) this read 2,000,000 — 33 minutes into 1970 — and a
  // tool window lost its duration badge instead of rendering 300 ms.
  assert.equal(isoMs(2000), 2000)
  assert.equal(isoMs(0), 0) // falsy must stay falsy: "no timestamp", not "now"
  assert.equal(isoMs(999999999), 999999999) // below the band: an offset
  assert.equal(isoMs(1e9), 1e12) // first plausible epoch-seconds value
  assert.equal(isoMs(1e12), 1e12) // epoch-ms territory (Sep 2001 onward) never scales
})

const T = (s) => Date.parse(s)
const msg = (role, iso) => ({ type: 'message', timestamp: iso, message: { role, timestamp: T(iso) } })
const header = (iso) => ({ type: 'session', id: 'x', timestamp: iso })

test('lastActivityMs: newest user/assistant message stamp wins', () => {
  const e = [header('2024-01-01T00:00:00.000Z'), msg('user', '2024-03-01T00:00:00.000Z'), msg('assistant', '2024-05-01T00:00:00.000Z')]
  assert.equal(lastActivityMs(e, e[0], 999), T('2024-05-01T00:00:00.000Z'))
})

test('lastActivityMs: a session_info append is NOT activity (the auto-tiler bug)', () => {
  // The reported case: opening an unnamed session appends a generated
  // session_info entry, which moved the FILE clock and jumped the row to the
  // top of the sidebar. Entries after the last message must not count.
  const e = [
    header('2024-01-01T00:00:00.000Z'),
    msg('user', '2024-02-01T00:00:00.000Z'),
    { type: 'session_info', timestamp: '2024-09-09T00:00:00.000Z', name: 'a generated title' },
    { type: 'thinking_level_change', timestamp: '2024-09-09T00:00:01.000Z', thinkingLevel: 'high' },
    { type: 'custom', timestamp: '2024-09-09T00:00:02.000Z', customType: 'tau:navigate-tree' },
    { type: 'model_change', timestamp: '2024-09-09T00:00:03.000Z', modelId: 'm' },
  ]
  assert.equal(lastActivityMs(e, e[0], T('2024-09-09T00:00:00.000Z')), T('2024-02-01T00:00:00.000Z'))
})

test('lastActivityMs: toolResult messages are not activity either', () => {
  const e = [header('2024-01-01T00:00:00.000Z'), msg('user', '2024-02-01T00:00:00.000Z'), msg('toolResult', '2024-08-01T00:00:00.000Z')]
  assert.equal(lastActivityMs(e, e[0], 1), T('2024-02-01T00:00:00.000Z'))
})

test('lastActivityMs: the header time is the FLOOR, so a fresh fork sorts first', () => {
  // A fork copies the parent's old message stamps; its header is written now.
  // max(messages, header) puts it at the top of the list without a file write.
  const e = [header('2024-09-01T00:00:00.000Z'), msg('user', '2024-02-01T00:00:00.000Z')]
  assert.equal(lastActivityMs(e, e[0], 1), T('2024-09-01T00:00:00.000Z'))
})

test('lastActivityMs: a session with no usable stamp falls back to mtime', () => {
  assert.equal(lastActivityMs([header('not-a-date')], { timestamp: 'not-a-date' }, 4242), 4242)
  assert.equal(lastActivityMs(null, null, 4242), 4242)
  assert.equal(lastActivityMs([], [], 0), 0)
})

test('lastActivityMs: entry timestamp covers a message with no stamp of its own', () => {
  const e = [header('2024-01-01T00:00:00.000Z'), { type: 'message', timestamp: '2024-04-01T00:00:00.000Z', message: { role: 'user' } }]
  assert.equal(lastActivityMs(e, e[0], 1), T('2024-04-01T00:00:00.000Z'))
})

test('toMs: 0 for anything unusable (isoMs would say "now")', () => {
  assert.equal(toMs(undefined), 0)
  assert.equal(toMs('nope'), 0)
  assert.equal(toMs(NaN), 0)
  assert.equal(toMs(1700000000000), 1700000000000)
})
// ---- liveToolText: the text a RUNNING tool's partial frame carries ----
const tr = (t) => ({ content: [{ type: 'text', text: t }] })

test('liveToolText: unwraps pi partialResult to a STRING', () => {
  // the bug this guards: passing the raw object made the webui's toolOutputOf()
  // return '', so a long command showed nothing until it returned.
  assert.equal(liveToolText(tr('probe\n')), 'probe\n')
  assert.equal(liveToolText(tr('x'), 9000), 'x')
  assert.equal(liveToolText(undefined), '')
  assert.equal(liveToolText({ content: [] }), '')
})

test('liveToolText: caps the tail, on a line boundary', () => {
  const lines = Array.from({ length: 400 }, (_, i) => `log ${i} ${'x'.repeat(20)}`)
  const out = liveToolText(tr(lines.join('\n') + '\n'), 2000)
  assert.ok(out.length <= 2000, `cap respected (got ${out.length})`)
  assert.ok(out.startsWith('log '), `cut at a line start, not mid-line: ${JSON.stringify(out.slice(0, 12))}`)
  assert.ok(out.trimEnd().endsWith('log 399 ' + 'x'.repeat(20)), 'the newest lines survive — that is what the row previews')
  assert.ok(!out.includes(lines[0]), 'the head of the retained tail is what got dropped')
})

test('liveToolText: max 0 disables the cap (no silent truncation of a whole result)', () => {
  const big = 'y'.repeat(50000)
  assert.equal(liveToolText(tr(big), 0).length, 50000)
})
