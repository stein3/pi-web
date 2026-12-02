# AGENTS.md

`web/pi-web.mjs` is the entry of the HTTP/SSE bridge (split out of a single file
2026-11-02; modules in `web/lib/*.mjs`): it answers the opencode-shaped API the
nopencode webui speaks, and drives `pi --mode rpc` children through
`pi-tau-web-server`'s `LiveSessionManager`. `README.md` is the human-facing doc;
this file is what matters when you edit the bridge.

Module map (the function names referenced below are unchanged and kept their
meaning): `config` argv/env — evaluates before tau always, `tau` tau's surface +
session trash, `registry` live children/aliases/reaper, `ids` derived ids,
`transcript` JSONL reads + file listing cache, `fork`, `compaction` (rows +
wait machinery), `translate` pi→opencode messages, `titles`, `live-events`,
`notify` emitFor/session.updated gating, `projection` session + history rows,
`sessions` cold-resume glue (`sessionFor`, `autoName`), `models`, `engine`
telemetry, `fsbrowse`, `http`, `router` (`handleApi`/`handleFork`). Bodies were
moved verbatim; the entry keeps boot + the `liveManager.addClient` wiring. The
`<titler>` block lives in `lib/titles.mjs` (titlefill-check extracts it).

## Invariants — each one broke something before

- **Ids.** The public session id is the uuid in pi's `<ts>_<uuid>.jsonl`. tau's
  `tau_*` ids are per-child handles: they change on resume, and a reaped child's
  id must keep resolving (`reapedFile` / `reapAlias`). Get this wrong and one
  session becomes two sidebar rows and two tabs. Three things hold that up:
  `POST /oc/session` waits (bounded, `PI_WEB_ID_WAIT_MS`) for pi's `get_state`
  before answering, because pi computes that path and uuid in `newSession()` —
  it *knows* them long before the file exists, and tau's own probe lands 250 ms
  after our response would have;
  `emitFor` addresses **one** id (the canonical one), while the alias set stays
  inbound-only — emitting to every alias put a second copy of every frame on the
  wire for every session whose child knew its file (a resumed turn arrived as
  `Hello Hello streamed streamed world.world.` when the deltas were joined);
  and a `sessionFile` pi has not written yet is NOT a transcript — `fileForId`,
  the idle reaper, `appendSessionInfo` and `trashSessionFile` must all check,
  since resuming a file that isn't there makes pi mint a second uuid inside a
  file named after the first.
- **Delete.** Removing a session must move the **JSONL** to
  `<agentDir>/sessions-trash` — outside every directory `listFiles()` walks — and
  resolve that file *before* closing the child. Closing the child only makes the
  row reappear.
- **A transcript's cwd is a snapshot; a renamed workspace must not kill the
  session.** pi's header pins the cwd from the moment the session started, and tau
  throws `Directory not found: <cwd>` (sessions.js:168) BEFORE it spawns — so one
  repo dir rename makes every route through `sessionFor` reject (a 500 on history
  AND on prompt) while the sidebar advertises a workspace that no longer exists.
  Never hand a header cwd to `resume`, and never put one in a row or in a fork
  header: `liveCwd()` keeps it only if it is still a directory, else falls back to
  the nearest existing **ancestor**, then `PI_CWD`, and never to `/` (a transcript
  carried in from another machine must not put a pi child in the root). Never
  rewrite the header — the fallback is a runtime decision, logged once per resume.
  The opposite case is a NEW workspace the picker typed and that does not exist:
  `POST /oc/session` must `mkdir -p` it, not 400. Since that is the bridge's only
  cwd write, it uses the same realpath'd `PI_CWD` ceiling as `/oc/fs/*` (a symlink
  out is a 403). `test/cwd-check.mjs` holds both.
- **Tool metadata.** The transcript's inline diff comes from
  `state.metadata.filediff.patch`, and the webui shallow-merges parts — so every
  later frame for a tool part must re-supply it. Copy the patch **only**:
  bash's `details.truncation.content` holds tens of KB and would ride every SSE
  frame. `pi`'s `edit` gives `details.patch`; `write` needs nothing.
- **A tool part's state is accumulated, never recomputed.** pi puts `id` and
  `toolName` on `toolcall_start` ONLY, streams the arguments through
  `toolcall_delta`, emits `toolcall_end` with no top-level `id`, and gives
  `tool_execution_end` no `args` at all. So `title`/`input`/`metadata` must fall
  back to what the call itself carried (`byCall[id].input`) — deriving them from
  the current event yields `title:""` + `input:{}` on the LAST frame, and because
  the webui shallow-merges, that blank REPLACES a populated line: the row goes
  blank exactly when the tool finishes and heals only at the post-turn refetch.
  Streaming the detail line out of partial argument JSON is what makes the row
  name the command while the model is still writing it (`partialTitle`,
  `PARTIAL_CAP`, `PI_WEB_TOOL_TITLE_MS`).
- **Revert moves the leaf; it never deletes.** `POST /oc/session/{id}/revert`
  drives tau's `navigateTree` (pi's RPC has no leaf-move command — its extension
  appends a `custom`/`tau:navigate-tree` marker which BECOMES the leaf, because pi
  re-derives the leaf from the last entry on load). So every projection must walk
  root→leaf: `sessionFor` seeds `leafChain(readJsonl(file))`, and tau replaces its
  own mirror after a navigation — dump the file and the user sees the branch they
  reverted away. Busy is `409 {name:"SessionBusyError"}` (the webui's
  `isSessionBusy()` aborts and retries), the marker clears on the next user
  message, and the reverted message id → entry id mapping is resolved against
  `get_tree`, not tau's mirror, whose pushed entries have no `id`/`parentId`.
- **Result text belongs to EVERY tool.** The webui draws a tool's output box from
  `state.output` whatever the tool is — it used to gate that block on the tool
  NAME (`/bash|shell|cmd/`, `/grep|find|search/`), which silently hid the results
  of any other tool while the text rode the wire happily. So the bridge must put
  `textOf(res)` on the live `tool_execution_end` frame AND in the history
  projection, for names it has never heard of. `test/toolout-check.mjs`
  holds that (fake pi under `FAKE_PI_EXTRA_TOOL=<name>`). Asserting only the
  LAST frame is blind: the `toolResult` `message_end` re-complete fires *after*
  `tool_execution_end` and heals a blanked field, so the check demands text on
  every `completed` frame — that is the only way a live-path regression shows up.
- **A RUNNING tool streams TEXT, not pi's object.** `tool_execution_update` is
  the only event that carries a command's output while it runs, and its
  `partialResult` is the whole ToolResult OBJECT (`{content, details}`) exactly
  like `result` at end — handed over raw it is a non-string, the webui's
  `toolOutputOf()` drops non-strings, and the row sits at "…" until the command
  returns: the streaming arrived and was thrown away. So `liveToolText()`
  unwraps AND tail-caps (`PI_WEB_TOOL_PARTIAL_CHARS`, 8 KiB): pi re-sends the
  whole retained window every ~100 ms and that window saturates at pi's own
  50 KB cap, so uncapped a 90-second chatty command is ~45 MB per tab for a row
  that displays one line. The `tool_execution_end` frame stays uncapped — it is
  authoritative, and a preview that gets cut is not. `test/toolstream-check.mjs`
  (fake pi under `FAKE_PI_PARTIAL=1`) holds the live path; `test/unit/content.test.mjs`
  holds the cap.
- **Fork is a FILE operation, never pi's `fork`/`clone` RPC, and it copies the
  WHOLE transcript.** pi's runtime fork REBINDS the live child to the new
  transcript — right for the TUI, which switches into the fork, wrong here, where
  the old tab keeps its uuid and would go on writing the NEW file. So
  `POST /oc/session/{id}/fork` writes the fork itself in pi's shape
  (`<ts>_<uuidv7>.jsonl`, `wx`, header `parentSession: <source>`), spawning NO
  child: the new tab resumes it cold, so its public id is the uuid from byte one,
  and `/fork` is deliberately NOT in `RESUME_ON_POST` — resuming first pays a spawn
  and hands back a tree holding only what that child appended since it resumed. It
  copies **every non-header entry**, like pi's own `forkFrom`, plus a live child's
  not-yet-written ones via `get_entries` (`modes/rpc/rpc-mode.js:503`, never
  `get_tree`) — never a chain walk. A chain-based fork was the reported bug: revert
  to the FIRST user message and pi's navigation marker becomes an orphan ROOT
  (`resetLeaf()` then `appendCustomEntry` parents at `leafId = null`), so the
  "active path" is ONE entry, the copy is two rows, and the row reads "0 msgs".
  Whether to copy is a FILE question; only *which message* is a chain question
  (`position:"before"`, entries strictly before the picked one).
- **A transcript ending at an entry with no parent projects ZERO messages — in pi
  itself.** `_buildIndex` (core/session-manager.js:732) sets `leafId` to the LAST
  non-header entry and `buildSessionPath` (124-143) walks parents, stopping at the
  first `parentId == null`. So the fork route must REFUSE such a source (502 quoting
  pi's own reason) rather than write an unreadable session — pi's own CLI fork of
  that file is blank too, so it is not ours to paper over by truncating history.
  Entry ids are load-bearing for the same reason: pi indexes every entry by
  `entry.id`, so a fixed id (`id:'forkname'`) or an omitted one makes `parentId`
  resolve into a cycle — and pi's `buildSessionPath` has NO cycle guard while our
  `leafChain` has a seen-set, which is why the bridge reported "fine" and the UI
  drew the new-session page. Use `freshEntryId()` for anything we append behind a
  child's back (`forkTranscript`, `appendSessionInfo`). The bridge titles the fork
  `"<parent> (fork #N)"` with a `session_info` entry — which also marks it named, so
  the auto-tiler leaves it alone. Whether the forking tab should *become* the fork is
  a separate, webui-side question: `tabs.rekey(oldId, next)` already retargets a tab
  in place, so a swap costs only a child close+resume; nothing in the bridge blocks
  it. `test/fork-check.mjs` holds the invariants, including that the parent
  transcript does not move when the fork runs a turn.
- **The session-list ordering key is the TRANSCRIPT clock, never file mtime.** A
  row's `updated` is `lastActivityMs(entries, header, mtime)` = the newest
  user/assistant MESSAGE stamp, floored by the header timestamp (`content.mjs`,
  mirroring pi's own `buildSessionInfo`/`getMessageActivityTime`). mtime is a
  write clock, and pi writes for non-activity too: the auto-tiler appends a
  `session_info` entry the first time an unnamed session is opened cold, a revert
  appends a navigation marker, a model switch appends `model_change` — each of
  those jumped the row to the top of the sidebar and it stayed there
  (`clicking a row bumps it to the top` was the same bug seen from the live path,
  where tau's attach time won). The header floor is what keeps a fresh fork at the
  top despite its copied old stamps. `ocSession()` reads the same value, so the
  webui's `mergeRows` overlay and the polled list cannot disagree. Hold:
  `test/order-check.mjs` (fixtures set mtime *against* the message clock) +
  `test/unit/content.test.mjs`.
- **Compaction is busy, not broken.** pi refuses a prompt outright while it is
  summarising (core/agent-session.js:1620). Forwarding that as a 502 reads as
  “your message failed” (the reported `send failed: … prompt_async -> 502`), so
  the bridge holds the send until `compaction_end` and delivers it
  (`PI_WEB_COMPACT_SEND_WAIT_MS`); past that window it answers
  `409 {name:"SessionBusyError"}` — pi never took the text, so the outcome is
  *known* and retryable, which is why it is not the `504 {unknown:true}` the
  prompt-timeout rule uses.
- **`busy` is a projection, not just a stream.** The webui re-derives `busy` AND
  `compacting` from `GET /session/status` (reconcile on every stream re-open + a
  10s tick), so SSE frames alone don't hold them. A manual compact never sets
  tau's `isStreaming`, so anything calling a session busy — that endpoint, the
  idle reaper — must OR in the bridge's `entry.compacting`.
- **A compaction row is typed, and its failure has nowhere else to live.**
  `compactionRow` emits exactly ONE part — `type:'compaction'`, `text` = pi's raw
  summary (never a formatted head line: the component owns wording), numbers in
  `state` (`tokensBefore`/`tokensAfter`/`firstKeptEntryId`, camelCase, because
  that is what pi's own `CompactionEntry` and the webui's compaction code use).
  Adding a second text part would draw the summary twice: the webui's `partsOf()`
  drops text parts on a row that has a compaction part, and its message filter
  must list `'compaction'` or the row vanishes (that filter is mirrored in
  `webui-client.mjs` — change both). A webui build with no branch draws nothing
  for the type; the bridge and the dist deploy together, so that window is a
  build step, not a shipped state. pi writes NO JSONL entry for a failed or
  cancelled compaction, so `entry.compaction` (`state`, `reason`, `at`) in the
  status map is the only place the outcome survives at all; pi's
  `session_compact_failed` is an extension-runner hook (`agent-session.js:663`)
  and never reaches the RPC stream. One canonical reason string — pi's
  `compaction_end.errorMessage` — must be quoted identically by the `/summarize`
  body, the `session.error` tile and the status map, or the toast/tile/box
  disagree about one event.
- **Engine telemetry rides BOTH surfaces, and refuses to guess.** The probe
  (`/status` 1 Hz, `/metrics` only while the engine says it is busy — `live` is a
  field inside a 13.9 KB `/metrics`; there is no `/metrics.live`) caches into
  `entry.engine`, which the status map ALSO serves: a box fed only by SSE frames
  gets blanked by the same reconcile that killed the Compacting strip. One
  engine slot + `projection:null` means the engine cannot say which session made
  what, so with >1 generating session the frame is `{ambiguous:true}` with no
  numbers; no engine (cloud, parked, wedged) ⇒ `source:'derived'` from pi's own
  deltas, and it never invents `prompt_total`. **Every** generating session gets a
  frame: a session whose provider resolves to no `baseUrl` must fall through to
  the derived shape too — grouping only sessions that have an engine left the box
  with nothing to draw (`box-check` caught that). Park after `ENGINE_FAIL_LIMIT`
  consecutive failures and poll ZERO while nothing is busy — that engine is the
  agent's own model.
- **Model and thinking level ride the prompt body.** The webui posts a model two
  ways: session-scoped picks as `model:{providerID,id,variant}`, and on every
  prompt as opencode's shape — `model:{providerID,modelID}` with the thinking
  **variant top-level** (`api.ts prompt()`). `modelRefOf()` accepts both; reading
  only `model.id`/`model.variant` dropped the pick and made the thinking selector
  look dead (for a tab with no live child the sibling `/api/session/{id}/model`
  POST resolves to nothing, so the prompt body is the only channel that always
  exists). Send `set_model` only when the ref actually changed — pi re-picks a
  thinking level on EVERY `set_model` — and re-assert the session level after a
  switch the bridge itself made; an explicit `/model` POST with no variant is the
  *clear* (`clearVariant`) and must not re-assert. `test/thinking-check.mjs`
  holds it (plus: pi silently clamps unsupported levels, and the store's
  `compat.supportsReasoningEffort` / `thinkingLevelMap.off` decide whether a level
  reaches the engine at all). `models-store.json` is a CACHE pi's providers rewrite
  — its llama provider re-puts its own two-level ladder over hand edits — so the
  picker catalogue (`storeProviders`) must merge `<agentDir>/models.json`
  `modelOverrides`, the layer pi composes last and never rewrites.
- **SSE volume.** Do not mirror every pi event as `session.updated`: one
  coalesced frame per relevant metadata change, plus one at turn end. Deltas must
  rebuild the assistant text exactly, and a snapshot must equal the delta sum.
- **Queues are complete lists.** pi sends the whole `steering`/`followUp` set;
  mirror it as-is, and map a prompt's `delivery: 'steer' | 'follow'` onto pi's
  queue mode rather than inventing a second mechanism.
- **A timeout is an unknown outcome, not a failure.** Answer
  `504 {unknown:true}` — the request may still have landed — and never retry a
  prompt blindly.
- **Checks never kill the host.** A check spawns its own `pi-web` on 8126/8127
  with a scratch `PI_CODING_AGENT_DIR` and kills the exact PID it spawned
  (`echo $!`). Never pattern-kill: in the deployed container `pi-web` is PID 1
  and the agent's own `pi` child hangs off it, and `pkill -f "<pat>"` also
  matches the tool's own `bash -c` argv — both have killed live sessions.

- **The file browser never escapes its ceiling.** `GET /oc/fs/{list,file,find,status,diff}`
  is the webui's Files drawer: read-only, rooted at the **session's** cwd (the
  caller passes `liveCwd()`'s value, never a header cwd) and bounded above by
  `PI_CWD` — so one drawer serves N workspaces. The containment rule is what
  stands between these routes and an arbitrary-read endpoint: realpath both sides
  and reject the escape (`..`, absolute paths, and **symlinks** pointing out are
  403s naming the ceiling; an escaping link is still *listed* with `escapes:true`
  so the drawer greys it rather than pretending it is absent), `find` searches
  NAMES and never walks a link, and a repo whose top sits above the ceiling
  reports `repo:true` but cuts its dirty set at the ceiling (`scoped`/`omitted`)
  instead of naming files it may not read. Do NOT route the drawer through
  `/oc/file/content`, which takes an absolute path with no containment because it
  exists to read a before-image the transcript already named. And git here is
  READ-ONLY (`status`/`diff HEAD`/`show` — never `add`/`stash`/`checkout`, and
  `GIT_OPTIONAL_LOCKS=0` because plain `git status` rewrites `.git/index` in a
  worktree another agent is editing). Hold: `fsbrowse-check.mjs` (60 assertions,
  own ports 8136/8137) and `fsbox-check.mjs` (rendered, optional, 8139).

## Checks

```bash
node test/run-checks.mjs    # or: cd web && npm test
```

The suite is the list in `test/run-checks.mjs` — one check per LINE, so
branches adding checks merge their lines side by side instead of rewriting one
giant chain; `node test/run-checks.mjs <name…>` runs a subset. The checks moved
to `<repo>/test/` (they were `web/.testbin/`), so a check's own dir is NOT the
bridge's — and no check resolves it either: `harness.mjs` derives `REPO` from
itself and `WEB` as `<repo>/web`, and every check **imports** `WEB`/`TESTBIN`
from it. Re-deriving `..` in a check is how a moved suite breaks at HEAD.

Every check is self-contained: it seeds fixtures, spawns `pi-web` against
`test/fake-pi.mjs`, and kills its own child. A check must never depend
on gitignored data (real transcripts, `config/pi-agent/`) — seed a fixture, or
prefer one when it happens to exist. `PI_WEB_JS=` / `PI_WEB_SCRIPT=` both resolve
in one place — `harness.mjs`'s `BRIDGE` — so one flag points EVERY check at
another build: prove the check **fails** on the pre-fix build
before believing that it passes. `queue-check`, `ws-check`, `ui-check`,
`time-check` and `box-check` need a live server / chromium / the sibling checkout
and exit **2** with a SKIP message when it is missing — never a silent pass. The
runner treats exit 2 as SKIP for `optional: true` entries and as a failure
otherwise (0 pass / 2 SKIP / anything else fails, and a missing file is a
failure, never a SKIP); `node test/optional.mjs <check>` wraps one check the
same way for a one-off run. `client-check` — the real
webui client, needs `WEBUI_SRC=` — and `box-check` — chromium driving the built
dist, the only check that asserts a **rendered** box — run that way. Ports come
from `harness.mjs`
(`CHECK_PORT` 8126 for the spawned bridge, `ENGINE_PORT` 8127 for a fixture
server such as `fake-engine.mjs`); two checks sharing one pair back-to-back in a
single shell can flake on the previous teardown — so the suite runner gives
every check its own pair (setting the check's own historical `*_PORT` name to
it too) and never runs two checks at once; don't run two checks concurrently
outside it either. Each check runs as its own process group and the runner
reaps that group when the check ends and on SIGINT/SIGTERM: a run cut short
must not leave a `pi-web` child holding a port (a leaked compact-check child
did exactly that, and the next run died on a pre-flight guard instead of
testing anything).

- **Token fields.** The history projection emits two *different* numbers: `tokens`
  (newest-record context estimate, kept for InfoPanel/Footer) and
  `tokens_generated` = `output + reasoning` summed over every assistant message —
  the number the webui sidebar row shows. Sum pi's per-message `usage` only
  (pi has no separate `usage` entries: 85/85 in a real transcript), never
  cache/input, and emit **no key** for an all-zero tally. Verify:
  `test/hist-check.mjs`.

Paths in tests come from `test/harness.mjs` (`REPO`, `WEB`, `TESTBIN`, `BRIDGE`,
`SHOTS`, `E2E_HELPERS`, `CHECK_CWD`, `sessionSlug`); nothing may hard-code a
machine's checkout, and no check resolves the bridge dir for itself.

## Deploy

Any edit under `web/` (the entry `web/pi-web.mjs` or `web/lib/*.mjs`) needs a
rebuild — the tree is baked into the image:
`sudo docker compose up -d --build pi-web`. pi extensions live in the
bind-mounted agent dir, so they need only a `restart` (new RPC children pick them
up at `session_start`).

## Never commit

`config/pi-agent/**` (auth, session JSONL, model store, extension npm tree),
`.env`, `compose.override.yml`, `web/.logs/`, `web/node_modules/`. Before
pushing anything, grep the tree and the history for deployment leakage —
literal IPs, hostnames, absolute host paths, credentials. Expect no hits; a
public repo's history is public too. Real values belong in the deployment host's
`.env` / `config/`; `.env.example` keeps empty placeholders.
