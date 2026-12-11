# Testing Plan — Live Voice (C)

Rule: everything that can run in the simulator runs there (automated, in the loop); only the
things the simulator genuinely cannot render go to the device, and those go in **one bounded
sign-off pass per build**, not per change.

## Layer 1 — Automated, simulator + CI, run on every push

Server (runs in the VPS checkout, and in CI when the PR is opened):

```bash
cd /home/ubuntu/rakazo-src   # == the fork at branch gemini-live-voice
npx --yes pnpm@12 --filter @rakazo/api exec vitest run src/calls/ src/routes/threads.test.ts
npx --yes pnpm@12 --filter @rakazo/adapters exec vitest run src/voice/voice-factory.test.ts \
  src/voice/voice-conformance.test.ts src/providers/voice/gemini-live/ src/mcp/
npx --yes pnpm@12 --filter @rakazo/api exec tsc --noEmit        # 2 pre-existing stripe errors are expected
npx --yes pnpm@12 --filter @rakazo/adapters exec tsc --noEmit
npx --yes pnpm@12 exec biome check <changed files>              # ^^^ AGENTS.md requires biome clean
```
Baseline to preserve: **150 green in `apps/api/src/calls/`** (measured 2026-12-07 at HEAD `13c251aaa`; incl. `live-session.test.ts`:
lifecycle, pipes, persistence, turns, refusals), 52 green in the voice suites, 50 in
conformance, factory catalog order test updated with `gemini-live`.

Simulator (Xcode 27-era iOS sim; also the Android emulator where noted):

- Mic capture is the host Mac's mic; play a file into the mic via **Simulator ▸ I/O ▸ Audio
  Input** (BlackHole 2ch loopback) for **deterministic duplex tests**:
  1. inject a scripted WAV (a fixed spoken query) into the sim's mic
  2. assert the server received frames and a transcript appeared in the thread
  3. assert audio frames came back and played (player frame count > 0)
  4. assert barge-in flushes playback (interrupt frame → pending frames stop)
- Transport/state machine: frame sizes and rates, socket reconnect + re-attach, endTurn
  semantics, `closing`/`closed` handling, pipe attach/detach mid-call, second pipe joining
  the same call session (phone sim + browser), session NOT opened when the call is not
  answered (route refuses with close 4000)
- Push path (simulator gets a real VoIP token and PushKit delivers real pushes in this Xcode
  generation): push payload → report → the app's handler runs → session attaches. **The ring
  screen itself does not render in sim** — that is device-only
- Turn-fallback: kill the live session (or run a provider that is not live-capable) and
  assert the call still works turn-by-turn, no crash, reconnect back to the session when it
  returns

## Layer 2 — Device sign-off pass (bounded, per build)

Run the whole list in one sitting per build; nothing here needs a per-change loop.

- **CallKit ring**: agent-initiated call → full-screen CallKit UI with ringtone, answer /
  decline; lock-screen presentation; ring while another call (real phone call) arrives
  (priority behavior)
- **Cold launch from killed app**: VoIP push launches the terminated app, CallKit reports,
  answer → duplex attaches
- **Audio quality/latency**: echo cancellation sanity, barge-in response time, latency
  measured by clap test, volume levels both ends
- **Routing**: earpiece/speaker toggle, Bluetooth HFP (car kit or headset), device mute,
  interruption by a real phone call and recovery after
- **Session longevity**: a call past the provider's session cap → automatic mid-call re-open
  (Phase 4), transcript continuity, no drop
- **Network flap**: airplane-mode blip mid-call → re-attach; airplane mid-turn → fallback
- **Multi-surface**: phone + desktop browser pipe on the same call; transcript appears in
  the thread on both; ending on one device ends the call everywhere
- **Android parity** on one physical device: foreground service held during the call,
  incoming-call full-screen answer, microphone permission prompts, Doze/battery-optimization
  wake, the same audio/barge-in/routing matrix

## Layer 3 — Security/abuse pass (before the PR, see `PR-GATE.md`)

- Unauthenticated WS to `/api/voice/live` → 401, no session created
- Cross-site cookie request to the route → 403
- Call-id guessing: attaching to another user's callId → refuse (session registry must be
  keyed by callId but the route must map to the caller's own calls; implement + test)
- Pipe spoofing / duplicate pipes from two sessions of the same user → documented behavior
- Provider key never in any client payload (grep the wire frames; assert in tests)
- Transcript writes are per-user/space-scoped (RLS) and idempotent (re-sent turns)
- Push compliance: every VoIP push path ends in a reported call (Apple enforcement)
- Depscans + the repo's `pnpm checks` + a manual diff review of every touched file before PR

## Status — 2026-12-07

Simulator Layer 1, independently audited 2026-12-07 on mobile17 + the final
native build — corroborated: pipe attach (server + device logs, 3 calls), mic
capture at the hardware format, conversion to 16 kHz PCM16, first mic chunk sent
per call, provider close 1000 per call. Code/test-supported only (not observed
on device): socket framing beyond first send, fallback turn loop when the pipe
cannot start, down-path playback. Model greeting fragments persist **before**
the pipe attaches (server-side, pipe-independent), and a turn-based
`/api/voice/speak` greeting plays during negotiation; neither evidences live
down-path audio. Speech-to-transcript was not demonstrated — zero user
transcripts persisted across the audited calls (injection was muted/low-level,
then aborted). Still open
from Layer 1: the deterministic BlackHole duplex assert (scripted WAV → transcript →
reply audio → barge-in) and the push-path item. Acoustic injection through the Mac's
speakers was tried and abandoned — unreliable levels, and it must never be done
without the owner's explicit permission; **never raise or play Mac audio unannounced**
(see HANDOFF.md). Group-call simulator verification and the Layer 2 device pass
remain (HANDOFF.md, "2026-12-07 (final)").

## Status — 2026-12-10

Transport hardening added since the audit, all test-supported and none of it
device-observed: client frame guards on the live route (≤ 32 KiB audio, ≤ 8 KiB text,
≤ 250 frames per second per socket, close 1009 — `voice-live.test.ts`), the mobile pipe
retrying a dropped socket a bounded number of times before turn-based fallback with
`closing` riding through without detaching (`call-session.test.ts`), the browser socket
reconnecting with bounded retries and terminal `closed`/hang-up handling
(`live-audio.test.ts`), and the web group-call entry point (`use-bot-call.test.tsx`).
Green at code HEAD `af920c0e0`: api calls 156, mobile call session 159, web 3130,
`pnpm checks` 211/211; api typecheck clean except the 2 known pre-existing stripe
errors, mobile and web typechecks clean. The 2026-12-07 evidence caveats stand:
runtime duplex is still undemonstrated — the BlackHole assert (scripted WAV →
transcript → reply audio → barge-in), the group-call simulator run, and the Layer 2
device pass remain. Speaker testing was approved and then revoked on 2026-12-10 after a
round-3 call crashed the app in the pipe-retry path (HANDOFF.md, "2026-12-10 later"); the
fix is built and unit-verified but not runtime-verified. Acoustic speaker-to-mic injection
is not to be used again; a virtual loopback device into the simulator input is the
deterministic route.
