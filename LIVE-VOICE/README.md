# Live Voice Program — Handoff README (start here)

This folder is the complete handoff for the **Gemini Live duplex voice** feature line on the
fork `firesareba/rakazo` (branch `gemini-live-voice`). It is written so a brand-new agent can
continue with zero context. Read this file first, then the numbered docs.

## What we are building (the one-line goal)

**Continuous, full-duplex voice conversation with Rakazo bots through Google's Gemini Live
API** — mic audio streams up, spoken audio streams back, barge-in works — on the phone as a
native CallKit call you answer like WhatsApp, **with the agent's tools and approvals running
mid-conversation** (non-negotiable: duplex without tools is not shippable).

Explicitly *not* wanted by the owner: the stock STT→LLM→TTS turn pipeline as the end state
(turn-based is only the interim fallback), and anything running in a mobile browser (Apple
deliberately hobbles browser audio: suspension on background/lock, no background audio, no
CallKit).

## Decision record (why the code looks the way it does)

| Decision | Choice | Why |
|---|---|---|
| Where the voice swap lives | Provider layer + API call pipeline only | AGENTS.md: provider-neutral interfaces, no vendor names outside adapters, no provider-specific env vars. The key rides the generic voice credential, model rides the existing speech-model field |
| Feature flag for HTTP MCP connectors | `MCP_ALLOW_HTTP=true` env, mirrors `MCP_ALLOW_PRIVATE_ENDPOINT` pattern | Operator escape, off by default, documented in compose examples |
| Live session ownership | **One session per call, owned by the server** — not per socket | A phone pipe, a browser pipe and a turn-based client must share one session; transcripts persist server-side; pipes come and go |
| Mobile duplex strategy | **Native (plan C)** — extend the in-tree `rakazo-notifications` module | Simulator carries the dev loop (verified: Xcode 27-era simulator receives real VoIP pushes and the transport logic runs there); the CallKit ring UI + killed-app semantics are device-only sign-off |
| Browser duplex on phone | Rejected | Apple's browser audio limitations |
| Client transport | One wire protocol (`/api/voice/live` WebSocket), thin dumb clients | The server owns session/key/routing/lifecycle/transcripts; clients are audio pipes only |
| Upstream PR | **Not sent** (an early PR #7654 was closed/retracted) | Owner will PR only the finished C+calls work, only with approval, only after a 5-layer security audit (see `PR-GATE.md`) |

## Current status (as of this handoff)

**Server + web + provider: built, tested, deployed, working.** The live session exists per
call, opens on call answer, closes on hang-up, persists transcripts to the thread, and serves
both streaming pipes (web/desktop) and turn-based clients (the mobile app's existing call
flow — its transcribe/speak routes run through the same session).

**Mobile native duplex (iOS, plan C): BUILT AND GREEN.** Apple's CallKit path, the native
pipe module and the call-screen wiring are in, Xcode builds green, and the mobile call suite
is green.

**Phase 5 — tools mid-conversation: BUILT, unit-tested, awaiting the device pass.** Each
answered call declares the bot's real tools to the session at open, the session's tool calls
run through the same approval gate, effects, audit and refusal paths a run turn uses, and the
call's run row waits on nobody with a keyed backup job that ends it. A spoken approval replaces
the interactive card inside a live turn: the session speaks the ask, the hold starts once it is
audible, talking over it denies and silence approves. Money, stored credentials and deletion
are never declared to a session, so a spoken approval cannot cover them.

What is NOT yet done: the real duplex call on a device/deploy with a tool-backed action
(declaration, single dispatch, approval, spoken result, thread history), the multi-agent
review with web sources from the past four months, and the 5-layer audit + owner approval +
single upstream PR. Android parity is out of scope for now.

Current test state (2026-12-10, HEAD `af920c0e0`): 156 tests green in `apps/api/src/calls/`,
159 in the mobile call-session suite, 3130 across the web suite, `pnpm checks` 211/211.
Typecheck clean except 2 pre-existing errors in
`packages/adapters/src/providers/billing/stripe/stripe-invoice-refund.ts` that also fail on
upstream `main` (do not "fix" them; they are not ours). Runtime duplex is still not
demonstrated on device — the BlackHole assert, the group-call simulator run and the Layer 2
device pass remain (TESTING.md status sections). The owner approved speaker testing on
2026-12-10.

**Wire conformance was verified against the current Live API reference (September–December 2026)
and two defects were found and fixed that no unit test could have caught:** the transcript
fields are `inputTranscription`/`outputTranscription` (not `-Transcript`), and transcription must
be enabled in the setup frame at all. Everything else in the adapter — the setup tool shape,
top-level `toolCall.functionCalls`, `args` as an object, `toolResponse.functionResponses`
matched by `id`, `interrupted` as the barge-in signal, base64 `inlineData` at 24 kHz out and
`realtimeInput.audio` at 16 kHz in, `audioStreamEnd`, and `goAway` — matches.

Deployed image: `ghcr.io/elie222/rakazo/app:gemini-live-mobile17` on the owner's VPS (see
`OPERATIONS.md` for the exact build/deploy loop). It predates the 2026-12-10 hardening
commits and needs a rebuild before the next runtime pass.

## Document map

- `ARCHITECTURE.md` — the server architecture, the wire protocol, the file map, data flow
- `MOBILE-PLAN.md` — the C implementation plan (iOS first, then Android), Xcode 27 notes,
  the testing split
- `TESTING.md` — the full test matrix: what runs in the simulator (incl. BlackHole automated
  duplex) vs the bounded device sign-off pass
- `OPERATIONS.md` — environment facts, build/deploy/test iteration commands, patch
  regeneration, the dist repo
- `PR-GATE.md` — the owner's constraints, the 5-layer audit definition, PR rules

## Hard constraints (do not violate)

1. **Never open an upstream PR without explicit owner approval.** The one PR ever sent
   (#7654) was retracted at owner demand.
2. **Never let changes affect other users' installs.** The server patch is opt-in per
   caller; the mobile work ships on the owner's fork channel only.
3. **Secrets never leave the server.** The provider key is decrypted server-side and only
   used to open the provider session; it must never cross the wire to any client.
4. **Follow AGENTS.md** in the fork root (biome, tests, provider layout, UI rules, no new
   env vars where a generic connection exists).
5. The Git remote for the feature is the **fork**: `origin = https://github.com/firesareba/rakazo.git`,
   branch `gemini-live-voice`. The distribution repo `firesareba/rakazo-gemini-live` holds
   the re-apply patch series + install.sh.