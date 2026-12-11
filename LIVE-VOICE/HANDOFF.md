# HANDOFF — Phase 5 (tools in live duplex) + finish iOS

Paste this entire file to a fresh agent. It is self-contained. Everything marked VERIFIED was
directly executed and observed; everything marked UNVERIFIED must be treated as unknown, not
as fact. Do not infer past the documented state — read the named files.

---

## 1. Goal (owner's standing order, non-negotiable)

Full-duplex Gemini Live voice calls on iOS **with the agent's tools and approvals working
mid-conversation**. The owner's words: "Not sideloading for dumb duplex." Duplex without tool
execution is NOT shippable, even if the audio path is perfect.

## 2. Environment facts (VERIFIED)

- Fork: `/Users/simha/rakazo`, branch `gemini-live-voice`, remote `origin = https://github.com/firesareba/rakazo.git`. ALWAYS push from the Mac (VPS has no GitHub credentials).
- The Mac's node is a homebrew install (v26.14.0). Use `npx --yes pnpm@12 ...` for everything pnpm. Local `pnpm` is NOT on PATH and corepack enable needs sudo.
- VPS: `ssh ubuntu@163.192.21.2` (or `ubuntu@100.79.98.34` over tailscale). Build/test checkout: `/home/ubuntu/rakazo-src` (same branch, node_modules + generated Prisma client present). Deploy target: `/home/ubuntu/rakazo` (published-images compose: `docker-compose.images.yml` + `.env`).
- Xcode 27.2.2 + iOS 27.2 simulator runtime installed; booted device "iPhone 17 Pro". Xcode MCP open as `workspace-05JSxHaEEY` for `/Users/simha/rakazo/apps/mobile/ios/Rakazo.xcworkspace`, scheme `Rakazo`. Build via `tools.xcode.BuildProject({workspaceIdentifier:"workspace-05JSxHaEEY"})`. If Xcode restarts, re-do `XcodeOpenWorkspace({path:...})` and re-create/boot a simulator.
- Deploy .env flags already set: `MCP_ALLOW_HTTP=true`, `PHONE_CALLS_ENABLED=true`, image tag `gemini-live-mobile1`. New tags deploy via `sed -i` on `RAKAZO_IMAGE_TAG` + `docker compose --env-file .env -f docker-compose.images.yml up -d --pull never` + `curl -s http://127.0.0.1:3100/internal/health` (expect `ok:true`).

## 3. Completed and verified (do not redo)

**Server (committed + deployed as `gemini-live-mobile1`):**

- `apps/api/src/calls/live-session.ts` — session-per-call registry (Map<callId>), single pump consuming the provider session's events, pipe fan-out, `runLiveTurn` for turn-based clients, `liveTranscriptSink` (idempotent thread messages, clientNonce `call:<id>:live-{user,model}:<n>`), `closeLiveForCall`, and `callerOwnsCall` (fixes a real security hole: the route trusts caller-supplied callIds; it now resolves the call-request message's bot against the actor's space before attaching).
- `apps/api/src/routes/threads.ts` — answerCall opens the session (with the transcript sink); endCall closes it.
- `apps/api/src/calls/voice-live.ts` — the WS pipe route `/api/voice/live?callId=…` (origin + session auth in middleware; attach after ownership check; binary 16k PCM up, JSON frames down).
- `apps/api/src/calls/voice.ts` — turn-based call legs (`transcribeVoice`, `synthesizeVoice`) run through the call's live session when one exists.
- Tests: 142 green in `apps/api/src/calls/` + threads suites. Typecheck clean except 2 pre-existing errors in `packages/adapters/src/providers/billing/stripe/stripe-invoice-refund.ts` (they fail on upstream main — do not "fix").

**iOS client (committed, Xcode build green, 493/493 mobile call tests green):**

- `apps/mobile/modules/rakazo-live-audio/` — the native module: `ios/LiveAudioSession.swift` (AVAudioEngine tap → 16 kHz int16 → socket; socket 24 kHz → AVAudioPlayerNode gapless scheduling; flush on interrupt; NEVER configures the audio session), `ios/RakazoLiveAudioModule.swift` (start/stop + onFrame/onClosed events; emit uses argument labels `event:payload:`; every path returns a status string), `src/LiveAudioModule.ts` + `src/index.ts` (lazy native resolution via try/catch so vitest never loads native code).
- `apps/mobile/lib/calls/call-session.ts` — pipe starts on call connect, turn-based mic suppressed while a pipe is live, fallback to turn flow on session end, detach on hang-up. The module loads via dynamic `import()` (tests break otherwise).

**Swift/Xcode traps hit and solved (VERIFIED, do not rediscover):**

- `AVAudioInputNode`/`AVAudioMixerNode` have no `.format` — use `outputFormat(forBus: 0)`.
- `AVAudioConverter`: one-shot is `convert(tato:from:)` (throws), NOT the block form.
- Player scheduling: `AVAudioTime(sampleTime:atRate:)`, seeded from `player.lastRenderTime` → `playerTime(forNodeTime:)` → `.sampleTime`; flush sets the seed to nil.
- WebSocket frames: `.data(...)`; sim needs runtime installed (`xcodebuild -downloadPlatform iOS`), a created/booted device, and the MCP workspace approved.

## 4. Committed-but-UNVERIFIED work in progress (Phase 5 contract + adapter)

These commits are on the branch but have NOT been compiled/tested — verify first, fix if needed:

- `adapter-kit`: `LiveToolDeclaration` `{name, description, parameters}`, `LiveToolCall {id, name, arguments}`, session method `respondToolResult(call, result)`, event `{kind:"toolCall", call}`, and `tools?: LiveToolDeclaration[]` on `LiveVoiceRequest`.
- `packages/adapters/src/providers/voice/gemini-live/gemini-live-voice.ts`: setup frame sends `tools: [{functionDeclarations}]`; tool calls parsed from BOTH `toolCall.functionCalls` and `serverContent.modelTurn.parts[].functionCall`, deduped per session by call id (`seenCalls`); `respondToolResult` sends `toolResponse.functionResponses`.

First action: `cd /home/ubuntu/rakazo-src && npx --yes pnpm@12 --filter @rakazo/adapters exec tsc --noEmit` and fix whatever falls out.

## 5. THE REMAINING WORK — dispatcher in `apps/api/src/calls/live-session.ts`

**Read this file first — do NOT grep for it, READ it:** `packages/adapters/src/runs/assembly/run-assembly.ts`, function `assembleRunTurn`. That is where the real `executeTool` is constructed. The parameter type (VERIFIED at `packages/adapter-kit/src/types.ts:828`) is:

```ts
executeTool?: (name, args, executionId, route?, observer?) => Promise<unknown>
```
and the call chain (VERIFIED, `packages/adapters/src/runs/executor/executor.ts`): `createRunExecutor(deps)` → `continueRun` → `assembleRunTurn(services, hold)` → `runModelTurn(services, hold, turn)`.

Then implement, in this order:

1. **Declaration set at session open**: build `LiveToolDeclaration[]` from the bot's tool set — start from `builtinAgentTools` (`packages/adapters/src/tools/builtin.tool-definition.ts`, VERIFIED to be the master ConnectorTool list) minus the bot's `disabledBuiltinTools`. Exclude computer/screen and upload tools (cannot complete inside a live turn). Pass to `openLive` in `openLiveForCall`.
2. **Dispatcher in `pump()`**: on `{kind:"toolCall"}` → execute via the real executeTool from `assembleRunTurn` (scoped to the call owner's actor/bot), answer with `session.respondToolResult(call, JSON.stringify(result))`. Tool errors return a structured error string into the session (the model speaks a graceful failure), never drop the call.
3. **Approvals**: interactive approval cards cannot block a voice turn. Approved design (from `LIVE-VOICE/MOBILE-PLAN.md` §Phase 5): the session speaks the approval prompt, holds a bounded window, any `interrupt` cancels, silence approves. Destructive/high-risk tools keep an interactive veto — flag which tools, don't decide alone.
4. **Dedupe** is already in the adapter — do not add a second dedupe layer.
5. **Tests** (`apps/api/src/calls/live-session.test.ts` style): declaration shape, dispatch once, approval-cancel, error path, no cross-account reach.

## 6. Then (owner's explicit sequence)

1. Build + deploy the image; run a real iOS duplex call with a tool-backed action and observe: declaration, single dispatch, approval, spoken result, thread history.
2. Multi-agent code review: spawn review subagents WITH web search, explicitly instructed to weight sources from the **past 4 months only**. Iterate until no errors remain.
3. Then (and only then) the 5-layer audit in `LIVE-VOICE/PR-GATE.md` and the single PR to `elie222/rakazo` — with the owner's explicit approval. There is currently a CLOSED PR (#7654); never re-open or re-send anything upstream without approval.
4. Android parity (`RakazoCallService`) is explicitly OUT of scope for now — iOS only.

## 7. Known good state to return to

If anything is broken irrecoverably: the branch is fully pushed; `LIVE-VOICE/` holds the architecture, mobile plan, testing matrix, operations, and PR gate docs that this handoff references. The deployed server image `gemini-live-mobile1` on the VPS is the last known-good container. Xcode builds from the Mac were green at commit `1e58fe9fb` (call wiring) plus the unverified adapter work above.

## 2026-12-05 session state

Deployed image: `gemini-live-mobile8` (health ok). Branch `gemini-live-voice` at `e8b2a72f5`.

Done and verified on the device:

- "Ring without CallKit" row in Settings -> Voice (screenshots 07/08).
- Server: `threads/startCall` opens the live session for a caller-initiated call and
  returns in ~375 ms (was 15 s). Mobile and web composers join that session.
- Live provider gate fixed: `voice/status` now reports `live`, so a provider that holds
  live sessions no longer trips "Calls need transcription".
- `pnpm checks` green; web 2965, api calls 396, mobile calls 267, adapters tools 453 pass.

Not working yet (next step):

- The phone's Call pill reaches the server but no call card appears on screen, and no
  alert is shown. Suspect an early silent return after the RPC in
  `apps/mobile/lib/thread/thread-voice.ts` (`stillHere()`, or `startCall` returning
  falsy). Reproduce with a fresh app launch, then instrument `startVoiceCall`.
- Group calls are not started: `live-session.ts` keys one session per callId, the pipe
  wire carries no speaker identity, and `callRequestRefusal` still refuses group chats.

Fixed on the way (each was a real defect found by this session):

- Two tool declarations declared an array parameter with no `items`, which made Gemini
  Live reject the whole call setup with code 1007. Description-only arrays now name their
  item type.
- A live session whose setup never confirmed was handed back as a usable session; it now
  fails the open and logs the socket's close code and reason.
- Six files were over the 1,000-line limit and the web composer tests were failing.

## 2026-12-05 late session: native audio path

Deployed: `gemini-live-mobile10` (server) + rebuilt app binary (installed on the
simulator). Branch at `4b92d62bb`.

Server side is done and proven: `threads/startCall` opens the live session in
~340 ms and it confirms its setup. The mobile call UI mounts ("Voice chat" bar
with a duration readout). What fails is the native audio path, twice, each time
a hard crash on an unhandled Objective-C exception:

1. `AVAudioConverter.convertToBuffer:fromBuffer:error:` raised from inside the
   microphone tap (`LiveAudioSession.toUpBytes`). Fixed in `4b92d62bb` by asking
   the engine to deliver 16 kHz mono PCM16 to the tap, so the up path is a memcpy.
2. That fix then crashed at `installTapOnBus:bufferSize:format:error:` — the
   16 kHz interleaved tap format is not accepted for the input node here.

Next step: install the tap with the node's own format (as before) but move the
conversion off the real-time thread onto a serial queue, converting there and
dropping a buffer whose conversion fails. Do not convert inside the tap: its
failure is an assertion, not a Swift error.

## 2026-12-05 final: third native crash, exact error known

`8e4bc2569` (built and installed). Now crashes at
`-[AVAudioEngine connect:to:format:]` from `LiveAudioSession.start()`.

The simulator's audio graph refuses non-native formats at every step:

1. converter inside the tap -> fatal `_AVAE_Check`
2. tap requested at 16 kHz Int16 -> "Failed to create tap due to format mismatch"
3. connect at 16 kHz Int16 -> fatal exception

Two candidate fixes, both unverified:

- connect with `format: nil` so the engine negotiates, and convert our side from the
  node's native format; or
- keep the mixer node but connect with nil and read the mixer's actual output format,
  then resample in our own arithmetic (pure C, no AVAudioConverter).

Everything else in the feature is done: server call flow, composer Call buttons on
mobile and web, CallKit-free ringing toggle, checks and tests green.

## 2026-12-05 root cause found: the simulator has no input device

Final crash: `'Input HW format and tap format format not matching'` at
`LiveAudioSession.swift:75`, `engine.connect(engine.inputNode, to: upMixer, format:)`,
and the aggregate device reports `"channels-in" = 0`. This simulator exposes **no
microphone**, so no code can configure a capture format against it. The three
"crashes" this session were each a real improvement, and each hit the same wall
one step earlier: the converter in the tap, the tap format, then the connect.

So: nothing is wrong with the audio graph code as written, and nothing can be
verified for duplex audio on this simulator. To verify, use a physical iPhone
(free provisioning is enough: a dialled call takes the CallKit-free path this
branch built, with the app owning its own audio session), or give the simulator
a working input route first.

## 2026-12-07: group calls implemented server-side; audio pipe diagnosed

Deployed: `gemini-live-mobile11` (group-aware sessions, meeting fan-out, call-order
schema). `mobile12` (attachment logging) building at time of writing.

Implemented and tested:

- `ChatGroupMember.callRank` (1 = highest, unique per group) + `callRole`, backfilled
  by join order; validated 1..n no gaps on save; mobile group settings has a Call order
  section (rank + role per member, move up/down).
- `threads/startCall` accepts a group: opens one live session per member in call order,
  each with a meeting instruction (own rank/role, the others', the caller's name).
- Registry keyed by (callId, botId); closing one session leaves the rest of the call up.
- Meeting fan-out: caller's mic audio to every session; each finished turn forwarded to
  the other sessions attributed (`[Forge, Head of engineering]: ...`, `[Caller]: ...`);
  caller turns claimed once so five bots do not persist five copies.
- Mobile: group Call pill dials the group; per-bot player nodes; web player timelines
  per bot. Web group entry point not yet wired (header button is bot-only).

Audio findings, in order:

1. Converter in the tap -> fatal assertion on the realtime thread.
2. Tap forced to 16 kHz Int16 -> "Failed to create tap due to format mismatch".
3. Connect forced to 16 kHz Int16 -> fatal exception.
4. With voice processing on and hardware format taken as-is: no crash, call bar mounts,
   but the provider session idles out (no mic audio arrives). Device log showed the
   engine stopping ~60 ms after start and a WebSocket DNS (-1003) failure to the
   *.ts.net host. Native diagnostics (capture format, first conversion failure, real
   thrown error) and a server attachment log were added to settle which step fails;
   verification on that build is the next action.

Storage, 2026-12-07: local free ~13 GB after deleting Xcode DerivedData (kept
/tmp/rk-dd); VPS free ~21 GB after pruning old app images and builder cache.

## 2026-12-07 (later): duplex pipe attached and running on the simulator

Deployed: `gemini-live-mobile17`. One-to-one calls attach and run on the simulator,
with the pipe attached and mic frames sending (first-send logged device-side). No
retained log demonstrates down-path audio played on the device, or speech understood
by the provider: zero user transcripts were persisted across the mobile17 calls in
the independent audit. Do not treat either direction as proven (see final section).

Failures found and fixed, in the order they were peeled:

1. Converter API: `convert(to:from:)` refuses sample-rate conversion (-50). The
   capture path uses the input-block form (chunk once, then `.noDataNow`).
2. Byte counts: `stride` is in samples, not bytes. Capture blocks held a quarter
   of their Float32 samples and playback PCM16 a half. Blocks are sized by sample
   size and gathered/scattered by stride.
3. Input format: the node reports 0 Hz until the route settles (seconds on the
   simulator), and an engine created before that keeps reporting 0 Hz. Negotiation
   builds a fresh engine per attempt (~0.8 s cadence), reads the format at creation,
   during the run, and after stop, and only accepts an engine that completed a
   start/stop cycle with a valid format. The pipe's first real start retries on a
   rebuilt graph (same socket) up to 4 times.
4. Voice processing unit: enabling it asserts inside the audio graph while the route
   settles (at 0 Hz, and once at a reported 48 kHz). Removed; the `.voiceChat`
   session mode provides system processing instead. Do not re-add without evidence.
5. JS race: the fallback microphone opened while the pipe was still starting
   (seconds of negotiation) and reconfigured the session underneath it.
   `livePipeStarting` now owns that window; see call-session.ts.
6. Server WebSocket wiring, three layers, all of which silently dropped upgrades:
   `@hono/node-server` 2.x needs a `ws` server passed to `serve()` or its routes
   are never reached; the web tier forwards upgrades only for marked routes
   (`LIVE_VOICE_SOCKET` anchored beside the device socket in api-proxy.ts); and
   the voice-live auth middleware answered upgrades bare, which hangs because the
   device listener makes the adapter decline to reject. Upgrades now pass through
   to `liveEvents`, which refuses over the socket.
7. The pipe cast Hono's WebSocket context to a raw socket and called `.on`, which
   does not exist there. The throw was swallowed after the ready frames, so the
   message handler was never registered and every mic frame was discarded while
   capture/conversion looked healthy. Handlers are `onMessage`/`onClose`/`onError`
   events now. Watch server logs for `socket.on is not a function` after deploys.

Evidence on the simulator (pid 31274 binary, mobile17): attach logged, engine
running, capture flowing (first call silent, peak 0.0000; audible peaks in calls
2–3), no conversion failures, and one spurious device-side `socket failed` log on
every hang-up (the pending receive failing after our own cancel; provider close
1000 server-side is real). Model greeting fragments reached the thread **before
the pipe attached** (persisted server-side, independent of the phone pipe), so
they are not down-path evidence; a turn-based `/api/voice/speak` greeting also
plays during negotiation and confounds any audible greeting. Acoustic speech
injection through the Mac's speakers was the remaining proof attempt for the
up-path; it was inaudible while the Mac output was muted at volume 0, and the
one unmuted run was aborted by the owner (see final section hard rule).
Diagnostics worth keeping: capture-format and negotiation logs, first-buffer peak,
first audible buffer, first send.

Checks: `pnpm checks` 211/211. Call-session types moved to
`call-session-types.ts` (1000-line-file ratchet). Branch pushed; no upstream PR.

## 2026-12-07 (final): evidence so far, independent verification pending

Do not summarize this section as "it works". The owner explicitly asked for an
independent, skeptical re-check before any such claim, because an overstated
"works" buries the underlying issue. Treat every item below as observed-in-logs
by the session that wrote the code, pending that audit.

State at handoff:

- Branch `gemini-live-voice` pushed and even with origin when this was written (see
  `git log`). No upstream PR (owner approval required before any PR; see PR-GATE.md).
- Server deployed: `gemini-live-mobile17` (from `1d8673d97`; the frame-handler fix).
  Earlier tags were pruned from the VPS; rebuild from `rakazo-src` to roll back.
- Simulator binary includes the diagnostic logging through the capture-level commit.
  `pnpm checks` 211/211; api and mobile typechecks clean; targeted suites green
  (api calls 150, voice-live, mobile call session incl. the new pipe-starting test,
  web api-proxy). All re-run by the independent audit at the then-HEAD.

Independently corroborated by that audit: pipe attach (3 server lines + matching
device connect/engine/sending lines), engine running, first mic chunk sent per
call, provider close 1000 ×3, and **zero user transcripts persisted** for those
calls. **Not corroborated:** down-path playback on the device, up-path speech
understanding, periodic capture-level logs (none in the retained log for the
final short call). Frames reaching Gemini is not the same as Gemini
understanding them, and greeting fragments prove neither direction.

Known issues from the independent audit (2026-12-07; not yet fixed):

1. **Moderate — hang-up during pipe negotiation cannot stop the pipe; the mic
   stays hot.** Native session is assigned only after `start()` returns
   (`RakazoLiveAudioModule.swift:49-52`); `stop()` no-ops before that (:65-68),
   negotiation sleeps uninterruptibly for seconds, and a late start resolution
   only removes JS listeners (`call-session.ts:454-455`). Provider close is not
   forwarded to pipes, so nothing terminates the client pipe.
2. **Moderate-low — a failed final start leaks the attached socket.** The module
   error path nils `onFrame` without `session.stop()`
   (`RakazoLiveAudioModule.swift:53-62`) although the socket was resumed earlier
   (`LiveAudioSession.swift:140-144`).
3. Low — invalid-format `continue` after a rebuild sends the next attempt into
   `configureCapture` with an invalid format and stale converter
   (`LiveAudioSession.swift:152,173-174`).
4. Low — `buildGraph` catch abandons a candidate whose `start()` threw without
   `stop()` (`LiveAudioSession.swift:252-258`); spurious `socket failed` log on
   every intentional hang-up (`LiveAudioSession.swift:268,550-553`); stale
   cross-call frame/close callbacks can mutate a newer call's pipe state
   (`call-session.ts:431-459`, `RakazoLiveAudioModule.swift:21-24`); the 10 s
   upgrade-reject timer (`index.ts:54-58`) can race a legitimately slow upgrade.
5. `closing` (provider session-cap) is forwarded by the pump but ignored by the
   mobile JS handler (`call-session.ts:431-443`); no demonstrated continuation.

**Hard rule learned the expensive way: never raise the Mac's volume or play audio
through its speakers without the owner's explicit permission.** Acoustic injection
(`say` through the speakers into the built-in mic) was used to test the up-path; it
blasted audio while the owner was in class. Volume was restored to 0/muted. The
deterministic route in TESTING.md (BlackHole loopback via Simulator ▸ I/O ▸ Audio
Input, scripted WAV in) is the way to redo that proof — set it up with the owner
present, never via speakers.

Remaining verification, in order:

1. Deterministic duplex speech test via BlackHole: scripted WAV → transcript assert
   → reply audio assert → barge-in flush (TESTING.md Layer 1).
2. Group call end-to-end on the simulator: group entry point, per-bot playback,
   meeting fan-out, call-order ranks (Forge #1 engineering, Sage heads research).
3. Layer 2 device pass (TESTING.md): CallKit ring, cold launch, routing, session
   longevity, network flap, multi-surface, Android parity.
4. Layer 3 security pass before any PR.

Simulator specifics for the next session: iPhone 18 Pro
`DE36DCA1-F3C7-45C5-A33B-4C0D2B5A0DDB`; Metro on :8081; the app reaches the VPS via
the ts.net host (tailscale serve → web :5173 → api :3100, both tiers now forward
`/api/voice/live` upgrades); incremental builds reuse DerivedData at `/tmp/rk-dd`;
screenshots land in `.sim-shots/`. Diagnostics kept in the native pipe (negotiation
attempts with route inputs, first-buffer/audible peaks, periodic capture levels,
first send, socket/engine failures) earned their keep — trim only with care.

## 2026-12-10: transport hardening, client reattachment, speaker approval

Branch pushed through `af920c0e0` (docs commit follows). Everything below is
test-verified on the VPS checkout; none of it is device- or runtime-observed. Commits
since the 2026-12-07 final section, in order:

- `c9e791227` Fix live-call hang-up during pipe startup.
- `9ff7c003d` Reopen live sessions after provider closing — on `closing` the server opens
  a replacement session; pipes, tools, transcripts and approvals survive; the `closed`
  pipe frame is sent only on real terminal closure or reopen failure.
- `f49585ae4` Stop live browser audio on interruption.
- `96ca79679` Cover the web group-call entry point.
- `5629862ea` Bound live voice client frames — `guardLiveClientFrame` on the WS route:
  ≤ 32 KiB audio, ≤ 8 KiB text, ≤ 250 frames/s per socket, close 1009 otherwise; the
  rate window is per connection, so one flooded pipe cannot spend another's budget.
- `fd50d3f69` Retry a dropped mobile live pipe — bounded immediate retries
  (`LIVE_PIPE_MAX_RETRIES` in `apps/mobile/lib/calls/live-pipe.ts`) before turn-based
  fallback; `closing` is ignored client-side on purpose (the server reopens underneath);
  the retry counter resets on `ready`.
- `af920c0e0` Reconnect a dropped web live socket — bounded retries (3 × 500 ms) inside
  `liveCallWithAudio`; terminal on `close()` or the server's `closed` frame; after the
  budget the call is reported lost ("The voice connection was lost."). The route's
  `onerror` no longer ends the call by itself — close decides.

Verification at `af920c0e0`: api calls 156 (incl. frame-guard tests), mobile call
session 159 (incl. retry/exhaustion/closing tests), web 3130 (incl. reconnect tests),
group-entry tests, `pnpm checks` 211/211; api typecheck clean except the 2 known
pre-existing stripe errors, mobile and web typechecks clean.

VPS trap: `/home/ubuntu/rakazo-src` had silently sat at `c9e791227` because nothing
ran `git fetch` before `git reset --hard origin/gemini-live-voice`; that produced 5
phantom call-session failures that do not exist at HEAD. Always `git fetch -q origin`
first. A leaked `mockImplementation` (non-`Once`) in a test also poisoned later tests
in the same file — mobile tests have no automatic mock reset; use
`mockImplementationOnce` per attempt.

Audit-item status from 2026-12-07: item 5 (`closing` ignored by mobile) is now an
intentional, tested design (server-side reopen; the pipe rides through). Items 1–3
(hang-up during negotiation cannot stop the pipe; failed final start leaks the socket;
invalid-format continue after a rebuild) are still open. Item 4's rapid
attach/detach and duplicate-pipe concerns are now partially guarded server-side by the
frame/rate limits, but no dedicated tests exist for rapid attach/detach yet.

**The owner approved speaker testing on 2026-12-10, then revoked it the same evening**
(see the later section below): do not play audio into speakers hoping the Mac microphone
picks it up. The mic's echo cancellation negates that loopback by design, and the test clip
in fact played to the owner's AirPods. The deterministic route remains a virtual loopback
device feeding the simulator input (TESTING.md Layer 1).

Remaining before any PR (owner tests personally; no PR without explicit approval):

1. Deploy a fresh server image from HEAD to the VPS (`gemini-live-mobile17` predates
   all of the commits above).
2. Rebuild + install the simulator binary from HEAD.
3. BlackHole duplex assert: scripted WAV → user transcript persisted → reply audio
   frames → barge-in flush.
4. Group-call simulator run: group entry, per-bot playback, meeting fan-out.
5. Layer 2 device matrix, then the PR gate (PR-GATE.md).

## 2026-12-10 later: app crash on pipe retry; speaker testing revoked

During the round-3 simulator call (`4ecda41c…`, server `gemini-live-mobile19`), the socket
dropped at 18:01:46 and the app **crashed at 18:01:56** (SIGABRT, incident
`0DE7A5B0-…`): AudioToolbox aborted inside `AURemoteIO::Start` (`_ReportRPCTimeout`) from
`LiveAudioSession.buildGraph` → `candidate.start()` (`LiveAudioSession.swift:257`), while
the previous session was still deallocating its engine on the URLSession delegate queue
(`readLoop` closure, `:587`). Contributing defects, all in the retry path:

- JS retried **immediately** after a drop (the backoff was removed for test convenience in
  `fd50d3f69`).
- Native emitted the JS `error` frame **before** tearing down.
- The module replaced the session without waiting for the old one to deallocate.
- `stop()` was unsynchronized, so two queues could tear down one engine at once.

Fix (`a2a4ea503`): teardown runs before the error frame; teardown is serialized
(`teardownLock`, lock-backed `stopped`); a `RetirementToken` (declared before the engine so
it is released after it) lets the module wait for full deallocation (5 s cap) before a
replacement starts; the JS retry backoff is restored (500 ms doubling, abortable). That
work also surfaced a latent bug in the first delayed-retry draft: an async function passed
to `bestEffort` is never invoked, because `bestEffort` awaits a promise.

Verification: Xcode build green; mobile call-session 159/159 and mobile `tsc` clean on the
VPS. **Not runtime-verified.** Reproducing needs a mid-call socket drop followed by the
retry, on simulator or device, and confirming no crash; until that is observed, treat the
crash as mitigated by construction, not proven fixed. No speaker playback was involved in
the verification.

Speaker testing: the owner revoked it after the round-3 clip played to their AirPods while
the simulator listened to the built-in mic. Zero user transcripts persisted for the call
(only greeting fragments, as before). Do not use acoustic speaker-to-mic injection again,
approved or not; use a virtual loopback device into the simulator input, set up with the
owner present.
