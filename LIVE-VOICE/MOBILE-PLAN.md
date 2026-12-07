# Mobile Native Duplex (Plan C) — Implementation Plan

**Status: Phase 1 + Phase 2 code built and wired (Xcode builds green; call suite
green). Simulator evidence is partial — pipe attach/capture/send observed, speech
transcription and device playback undemonstrated (see HANDOFF.md independent audit,
2026-12-07). Phase 5 (tools mid-conversation) code is built and unit-tested;
end-to-end tool execution on a live duplex call is undemonstrated. Duplex without
tools/approvals is not shippable — that gate now stands on a real duplex call
executing a tool.**

## Goal state

- An agent calls you → **CallKit incoming call screen, exactly like WhatsApp/Discord** →
  answer → audio is live within seconds → talk continuously, interrupt, hang up
- Works locked, backgrounded, and after a cold app kill (VoIP push path)
- Bluetooth HFP / earpiece / speaker routing behaves like a phone call
- Falls back to the existing turn-based call flow automatically when a live session or the
  transport is unavailable (never a hard failure)
- The agent's tools can run mid-conversation (final phase, below)

## Verified starting assets (recon, current)

- **iOS:** `apps/mobile/modules/rakazo-notifications/` exists in-tree with CallKit already:
  `ios/RakazoIncomingCalls.swift` (CXProvider, `reportNewIncomingCall`, answer/end actions,
  `AVAudioSession.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker,
  .allowBluetoothHFP])`, `didActivate`/`didDeactivate` handling), VoIP token registration
  (`registerCallPushToken({voipToken})` → server `callPushDevice` table)
- **Android:** `apps/mobile/modules/rakazo-notifications/android/…/RakazoCallService.kt` —
  foreground service, `FOREGROUND_SERVICE_MICROPHONE`, wake locks, `IncomingCalls.kt` for the
  incoming-call notification/answer flow; push token registration alongside
- **Server:** call request → ring → answer (`settleCallRequest`) → **live session opens on
  answer already**; `endCall` closes it; APNs VoIP config is plumbed through API+worker env
  (`APNS_VOIP_*`); closed legacy PR noted so nobody re-opens upstream by accident
- **Captivity check done:** the turn-based mobile call flow (record → `/api/voice/transcribe`
  → reply → `/api/voice/speak`) already runs through the live session via `runLiveTurn`
  (`live-session.ts`), so the mobile app's calls already carry the live model's voice — the
  only thing the native transport adds is the continuous/barge-in experience

## STATUS UPDATE (handoff continuation, this branch)

- **Phase 1 DONE + builds green in Xcode** (`tools.xcode.BuildProject`, iOS 27.2 simulator destination, `Rakazo.xcworkspace`). New module `apps/mobile/modules/rakazo-live-audio/`:
  - `ios/LiveAudioSession.swift` — capture tap → 16 kHz int16 frames → socket; socket audio → 24 kHz int16 → `AVAudioPlayerNode` gapless scheduling with flush; configures the audio session only on the CallKit-free path (`ownsAudioSession`)
  - `ios/RakazoLiveAudioModule.swift` — `start(url, headers, ownsAudioSession)` / `stop()` + `onFrame`/`onClosed` events (emit labels `event:payload:`; every path returns a status string)
  - `src/LiveAudioModule.ts` + `src/index.ts` — deferred, test-safe bridge; throws never at import (tests import the module path twice → resolve via `requireNativeModule` lazily in a try/catch)
- **Phase 2 DONE + tests green** — `apps/mobile/lib/calls/call-session.ts` starts the pipe on call connect (url from `liveApi.apiBase` + the callId), suppresses the turn-based mic while a pipe is live, falls back to the turn flow on session error/close, detaches on hang-up; the native module is loaded via dynamic `import()` so the 493 call tests still pass
- Build lessons for whoever continues: `emit` needs argument labels; `AVAudioInputNode`/`AVAudioMixerNode` expose formats via `outputFormat(forBus:)`; scheduling is `AVAudioTime(sampleTime:atRate:)` with the player's current sample time read via `lastRenderTime`/`playerTime(alphabet:)`; conversion must use the block form `convert(to:error:withInputFrom:)`; the one-shot `convert(to:from:)` refuses sample-rate conversion outright (-50); socket frames are `.data(...)`; sim needs a runtime installed (`xcodebuild -downloadPlatform iOS`), a device created/booted, and the MCP workspace approved via XcodeOpenWorkspace

## Phase 1 reference (original scope, now built)

Where: extend `apps/mobile/modules/rakazo-notifications/` (or add a sibling module
`rakazo-live-audio` if mixing concerns cleaner — keep notifications/calls concerns split;
the new module may import the session config types but not CallKit specifics). New surface:

- `openPipe(callId, baseUrl, headers, token)` → connect `wss://…/api/voice/live?callId=…`
- Native capture: `AVAudioEngine` input tap, resample to 16 kHz mono int16
  (AVAudioConverter as needed), push frames to the socket as binary
- Native playback: `AVAudioPlayerNode` fed by decoded 24 kHz PCM from incoming frames,
  scheduled gapless; `flush()` on `{"type":"interrupted"}`
- Events up to JS: `onFrame` (transcript/turnComplete/closing/closed), `onError`, `onClose`
- JS surface (three verbs only): `start(callId, callbacks)`, `stop()`, error/mute state
- Session rules: **do not manually activate the AVAudioSession during a CallKit call** —
  the system owns it (the 2026 CallKit guides are unanimous: configure inside
  `didActivate` and after the answer action, never before). Wire `stop()` to
  `didDeactivate` and `endCall`

Xcode-27-era facts to build against (verified post-September 2026):

- Simulator gets a real VoIP token and PushKit **delivers real VoIP pushes to it** — the
  app's push-payload handling is simulator-testable; the **CallKit ring UI is not** (the call
  ends immediately in sim with no screen)
- Newer API worth adopting: `CXProvider.reportNewIncomingVoIPPushPayload(_:completion:)`
  (reports the incoming call directly from the VoIP push payload instead of hand-building a
  `CXCallUpdate`) — check deployment-target availability at implementation time
- Every VoIP push must be reported to CallKit or Apple throttles/terminates the app
  (compliance from day one)
- Xcode 27 toolchain facts: Swift 6.4, Swift Build is SPM's default build system, Xcode 27
  is Apple-silicon-only and requires macOS 26.6+ — relevant to the build loop

## Phase 2 — answer/pick-up wiring (the "agent calls me" flow)

- On answered call (foreground, background, or CallKit answer from the push): call
  `start(callId)`; on hang-up/deactivate: `stop()`
- Cold launch from VoIP push with the app killed: the push handler must attach the pipe
  right after the answer action (push-wake → report → answer → pipe). Simulator validates
  everything except the ring screen; device validates the ring + cold launch
- Multi-device: answering on the phone attaches the phone pipe to the same call session a
  browser pipe may already be on

## Phase 3 — Android transport

- Same protocol inside `RakazoCallService` (AudioRecord PCM16 16 kHz → socket; socket audio →
  AudioTrack with flush). The foreground mic service already covers the permission/lifecycle
  surface; extend it rather than adding new plumbing
- Incoming call answer UI (existing `IncomingCalls.kt` flow) attaches the pipe; high-priority
  push path (the existing Expo token path) verified for killed-app wake

## Phase 4 — server hardening (small, server-side)

- **Mid-call re-open**: on `goAway`/`closing` or a provider-side session end, re-open the
  session server-side (same persona/systemInstruction, same transcript continuation) instead
  of ending the call. Never block the pump on this
- **Re-attach**: a dropped pipe re-attaches to the same `callId` session; the registry keeps
  the session alive while the call is answered
- **Backpressure/lifecycle safety**: session closed by endCall even if pipes linger; registry
  entries cannot leak (closeLiveForCall on every terminal path; consider a sweep job as a
  slow safety net per AGENTS.md, not the main path)

## Known gaps in the current code (fix before or alongside Phase 1)

1. **Call ownership check on the live route (SECURITY) — FIXED, deployed.** The route resolves
   the callId against the caller's own calls: `callerOwnsCall` (`live-session.ts`) maps the
   call-request message's clientNonce to its bot and requires the bot to be in the actor's
   space; `voice-live.ts` refuses with close 4001 otherwise. Tests cover admit/foreign-space/
   unknown-call/no-bot. Image `gemini-live-own1` on the VPS.
2. Pipe-level rate/size guards exist implicitly via the base64/WS layers; add explicit frame
   size + rate tests in the adversarial pass rather than ad-hoc guards.
3. The transcript sink persists user turns as `role: "user"` with the _answering_ user as
   author — acceptable for single-user, document the behavior if multi-user later.

## Phase 5 — tools mid-conversation (the point of duplex) — NON-NEGOTIABLE REQUIREMENT

The owner's standing order: **full duplex without tools and approvals is not shippable.**
"Not sideloading for dumb duplex." This phase is a hard gate in the plan, equal to the
transport itself, and is a **backend-only** change (the pipes stay thin).

### Design (build to this)

1. **Declaration set**: when the call's live session opens, declare the answering agent's
   real tools as Live function declarations — same `*.tool-definition.ts` contracts the agent
   runs use (AGENTS.md tool-definition rule applies). Exclude tools that cannot complete
   inside a live turn (computer/screen sessions, file uploads); approval-required tools stay
   in, handled by step 5.
2. **Provider-neutral contract**: `openLive` request gains `tools: LiveToolDeclaration[]`
   (adapter-kit). The Gemini adapter puts them in the setup frame
   (`tools: [{functionDeclarations: [...]}]`). Other providers map the same contract.
3. **Dispatch**: the session pump emits `toolCall` frames with `{id, name, arguments}`.
   A dispatcher in `live-session.ts` runs them through the **existing tool/approval executor**
   with the call owner's actor + bot scope — no new auth surface — and writes the result
   back into the session as a tool-response frame. Transcripts and tool records persist
   through the existing thread message + toolHistory path (tool usage is visible later).
4. **De-dupe (mandatory)**: key on the function-call id; Gemini Live can deliver the same
   call via both `serverContent.modelTurn.parts[].functionCall` and the top-level `toolCall`
   frame (documented double-dispatch). A second delivery of the same id is dropped — running
   a tool twice is a correctness bug, not a cosmetic one.
5. **Approvals inside a live session**: the existing interactive approval card cannot block
   a voice turn, so approval is voice-native: the session speaks the approval prompt, holds
   a short window, and any `interrupt` (barge-in) cancels; silence approves. Cancel path
   must be tested deliberately.
6. **Failure semantics**: a tool error returns a structured error into the session (the
   model speaks a graceful failure), never drops the call.

### Acceptance

- A duplex call where the user asks for a tool-backed action (search, reminder, anything on
  their agent) and observes: declaration made, call dispatched exactly once, approval spoken
  when required, result spoken, history in the thread
- Unit tests: declare/dispatch/dedupe/approval-cancel/spoken result
- Wire test in the simulator against the real session; spoken approval on device
- Security: tool execution scoped to the call owner (no cross-account reach), approval
  window bounded, high-risk tools (purchases, deletions) keep their interactive veto even
  if the voice path exists (security-review call, not mine to make alone)

- Declare Rakazo tools as Live function calls on the session (from the same tool catalog the
  agent runs use), forward calls through the existing approval/tool executor, return results
  into the session, keep approvals intact (this is what the owner actually wants from duplex)
- Respect the session-cap on tool payloads; keep the transcript flow unchanged

## Testing split (details in `TESTING.md`)

- Simulator loop: transport, socket protocol, state machine, re-attach, barge-in,
  transcript flow, push-payload handling (PushKit delivers in the Xcode 27-era sim), plus
  BlackHole-injected automated duplex runs
- Device pass (bounded): CallKit ring UI, lock screen, cold launch from a killed app,
  Bluetooth/earpiece/speaker routing, real-call interruption, mute, long call across the
  session cap, network flap, two devices on one call. Android: the same matrix on one device

## Sequencing / hand-off points

1. iOS Phase 1 transport → simulator green (incl. injected duplex test)
2. Phase 2 wiring → simulator cold-launch-from-push green; first device build for the ring UI
3. Phase 3 Android → device matrix (one Android device)
4. Phase 4 server hardening (can land before/alongside 3)
5. Phase 5 tools mid-conversation (server + client frame handling)
6. Only then: the 5-layer audit + owner approval + the single combined PR
