# Live Voice Architecture

## The core idea

A **live voice session belongs to a call, not to a socket**. The server opens one Gemini Live
session per call (when the call is answered), owns its lifecycle, persists its transcripts
into the thread, and fans audio/transcript frames out to whatever pipes are attached.
Clients are thin: they open a pipe (stream audio up, receive audio down) or use the
turn-based routes, and they share the one session.

```
                    ┌──────────────────────────── server ────────────────────────────┐
                    │                                                               │
 mobile pipe ─────► │  /api/voice/live WS ──► attachLivePipe ──┐                       │
 (native, plan C)  │                                          │                       │
 browser pipe ───► │  same route (built) ───────────────────► LiveCallSession (registry│
                    │                                          │  keyed by (callId, botId))    │
 turn client ─────► │  /api/voice/transcribe + /api/voice/     │                       │
 (mobile app today)│  speak ──► runLiveTurn (same session) ───┤                      │
                    │                                          ▼                       │
                    │   pump() — the ONLY consumer of session.events()               │
                    │     ├─ audio frames ──────► every attached pipe                 │
                    │     ├─ inputTranscript ──► pipes + sink.persistUserTurn(text)   │
                    │     ├─ outputTranscript ─► pipes + sink.persistModelTurn(text)  │
                    │     ├─ turnComplete ────► pipes (turn helpers finish here)      │
                    │     ├─ closing ─────────► pipes (reconnect/handoff soon)         │
                    │     └─ closed ──────────► closeLiveForCall (registry cleanup)    │
                    │                                          │                       │
                    │   transcript sink ──► thread messages (clientNonce               │
                    │     call:<callId>:<botId>:live-user:<n> / live-model:<n>, idempotent)    │
                    └──────────────────────────────────────────────────────────────────┘
                                              │
                                              ▼  one provider session per call
                                    Gemini Live WS (key stays server-side)
```

## Where the code lives (fork branch `gemini-live-voice`)

### Contracts (what "a voice provider that does live" means)

- `packages/adapter-kit/src/types.ts` — `VoiceCapabilities.live?`, `LiveVoiceAudioFrame`
  (16 kHz mono PCM16 in), `LiveVoiceEvent` (audio / inputTranscript / outputTranscript /
  interrupted / turnComplete / closing / closed), `LiveVoiceSession`
  (`sendAudio/sendText/endTurn/interrupt/close/events()`)
- `packages/adapter-kit/src/interfaces.ts` — optional `openLive?(request, context)` on
  `VoiceProvider` plus `LiveVoiceRequest` (apiKey, voiceId, model?, systemInstruction?, signal?)
- `packages/contracts/src/models/voice.ts` — `live?: boolean` on `VoiceCatalogEntry`

### The provider

- `packages/adapters/src/providers/voice/gemini-live/gemini-live-voice.ts`
  - Raw WebSocket protocol against Google's official endpoint (no SDK dependency):
    `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=…`
  - `setup` frame: model `models/<id>`, `responseModalities: ["AUDIO"]`,
    `speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName`
  - Up: `{realtimeInput:{audio:{data:<b64>,mimeType:"audio/pcm;rate=16000"}}}`,
    `{realtimeInput:{text}}`, `{realtimeInput:{audioStreamEnd:true}}`
  - Down: `serverContent.modelTurn.parts[].inlineData` (24 kHz PCM b64),
    `inputTranscript`/`outputTranscript`, `interrupted`, `turnComplete`; `goAway` → `closing`
  - Pre-flight key check against `https://generativelanguage.googleapis.com/v1beta/models?key=…`
    before opening (fails fast with a clear message)
  - `synthesize()` = one-shot session (text in → WAV out) built on the same machinery
  - Catalog: keyless=false, speechModel/speechModels/live=true; models list:
    `gemini-4-live` (default), `gemini-3.8-live`, `gemini-3.8-live-extended-thinking`,
    `gemini-3.1-flash-live-preview`, `gemini-2.5-flash-native-audio-preview-12-2025`
    (translate/transcribe models deliberately excluded)
- `packages/adapters/src/voice/voice-providers.ts` — registered as `"gemini-live"`,
  catalog order puts it last
- `packages/adapters/src/index.ts` — exports `pcmToWav`/`parsePcmContentType` (added for the
  API side; keep this export)

### The server-side session owner (the heart of the design)

- `apps/api/src/calls/live-session.ts`
  - `sessions: Map<string, LiveCallSession>` keyed by `(callId, botId)` — module-level registry
  - `openLiveForCall(deps, actor, {callId, botId?, voiceId?, sink?})` — resolves the caller's
    voice credential (`resolveVoiceTarget`), opens the session, starts the pump; reuse-safe
    (answering from a second device reuses); refusals return `{refusal: string}`:
    provider not live-capable, no key, or the provider's own error
  - `attachLivePipe(callId, pipe)` — pipe receives `LivePipeFrame`
    (audio | inputTranscript | outputTranscript | turnComplete | interrupted | closing);
    returns `{session, detached}`; undefined when the call has no live session
  - `runLiveTurn(callId, {audio?, sampleRate?, text?}, signal?)` — one turn through the
    session for turn-based clients: forwards audio (realtimeInput + audioStreamEnd) or text,
    collects the reply audio (+ transcript), finishes on turnComplete/interrupted/closing
  - `liveTranscriptSink(deps, target, callId)` — persists turns as thread messages with
    idempotent nonces (unique-violation swallowed)
  - `closeLiveForCall(callId)` / `liveSessionFor(callId)` — lifecycle + existence check
- `apps/api/src/calls/voice-live.ts` — **the wire route**
  - `GET /api/voice/live?callId=…` → `upgradeWebSocket` (from `@hono/node-server`; the
    `hono/ws` import is wrong — the factory is the adapter package's export)
  - Middleware: origin gate (`crossSiteCookieRequest`) then session auth (no actor → 401; upgrade requests pass through to the socket handler and are refused there over the socket with close 4001/4003 instead — see Rejections)
  - Factory: `attachLivePipe` → maps pipe frames to socket frames (audio as binary
    ArrayBuffer, everything else JSON); refuses with close 4000 + reason when the call has
    no session ("answer the call first")
  - Up: binary = PCM16 16 kHz frames; JSON `{type:"endTurn"|"interrupt"|"text"}`
- `apps/api/src/calls/voice.ts` — turn routing
  - `synthesizeVoice`: when `input.callId` has a live session → `runLiveTurn({text})`,
    wraps the returned PCM as WAV (24 kHz mono) → same `SpeechClip` shape to the client
  - `transcribeVoice`: when `input.callId` has a live session → `runLiveTurn({audio})`,
    returns the session's transcript as text (same shape as a provider STT response)
- `apps/api/src/routes/threads.ts` — lifecycle hooks
  - `answerCall`: after the call settles → `openLiveForCall(...)` with a `liveTranscriptSink`
    bound to the thread; failure is non-fatal (the call continues turn-based)
  - `endCall`: `closeLiveForCall(input.callId)` before the existing end transaction
- `apps/api/src/app.ts` — mounts `mountVoiceLiveRoutes` next to `mountVoiceHttpRoutes`

### Web client (reference pipe — works, deployable, NOT the phone plan)

- `apps/web/src/lib/calls/live-audio.ts` — WS client + `LiveAudioPlayer` (24 kHz PCM →
  WAV-wrap → `decodeAudioData` → gapless scheduling) + `openMicrophone` (AudioWorklet,
  16 kHz PCM16 frames)
- `apps/web/src/pages/shell/composer/live-call.tsx` — full-screen live call overlay
  (live transcripts both sides, mute, end) + `LiveCallButton` for the composer
- `apps/web/src/pages/shell/shell-overlay-url.ts` — `{kind:"live-call", callId}` overlay
- `apps/web/src/pages/Shell.tsx` — offers the live button only when a call is answered
  (`call.answered?.callId`)

## The wire protocol (one contract, every client)

Connect: `GET /api/voice/live?callId=<id>` (cookies = session auth; WS or WSS by page scheme).

Server → client:

- binary: one 24 kHz mono PCM16 chunk
- `{"type":"ready"}`
- `{"type":"inputTranscript"|"outputTranscript","text":…}`
- `{"type":"turnComplete"}`
- `{"type":"interrupted"}`
- `{"type":"closing"}` — the provider will end the session soon (mid-call re-open is a
  server concern; clients should ride it out or re-attach)

Client → server:

- binary: one 16 kHz mono PCM16 chunk
- `{"type":"endTurn"}` | `{"type":"interrupt"}` | `{"type":"text","text":…}`

Rejections: for ordinary (non-upgrade) requests, HTTP 401/403 from the middleware; upgrade requests are refused over the socket (4001 unauthorized / 4003 origin, 4000 when the call has
no live session (answer first) or the overlay param is missing.

## What is NOT built yet (handoff to `MOBILE-PLAN.md`)

1. **Native mobile transport — iOS built on this branch** (`AVAudioEngine`/
   `AVAudioPlayerNode`, `apps/mobile/modules/rakazo-live-audio/`, speaking exactly this
   protocol; simulator evidence partial, see HANDOFF.md audit). **Android not built**
   (`AudioRecord`/`AudioTrack`, foreground-service lifecycle)
2. **Mid-call session re-open** when the provider's session cap / `goAway` arrives
   (server-side, persona re-seed + transcript continuity)
3. **Pipe re-attach on reconnect** (network flap: re-attach to the same call session)
4. **Mid-session tool calls (REQUIRED, not optional)** — Gemini Live function calls → Rakazo's
   tool/approval executor with id-based de-dupe, voice-native approvals, and thread persistence
5. Android parity for all of the above
