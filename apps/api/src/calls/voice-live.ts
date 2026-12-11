import type { WebSocketLike } from "@hono/node-server";
import { upgradeWebSocket } from "@hono/node-server";
import type { LiveVoiceSession } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { getLogger } from "@rakazo/logging";

import type { Context, Hono } from "hono";
import type { WSContext, WSEvents } from "hono/ws";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { crossSiteCookieRequest } from "../http/rpc-route.js";
import { attachLivePipe, callerOwnsCall, liveSessionsForCall } from "./live-session.js";
import type { VoiceDeps } from "./voice.js";

const LIVE_SAMPLE_RATE = 16000;
/** One second of 16 kHz mono PCM16; a client normally sends much smaller chunks. */
const MAX_AUDIO_FRAME_BYTES = 32 * 1024;
/** Room for a steering frame, but not for an unbounded JSON payload. */
const MAX_CLIENT_TEXT_CHARS = 8 * 1024;
/** The browser's 8 ms worklet cadence and the native 64 ms cadence both fit far below this. */
const MAX_CLIENT_FRAMES_PER_SECOND = 250;

/**
 * What one client socket may send. `timestamps` is that socket's frame window; the caller owns
 * one per connection, so a flood from one pipe cannot consume another's budget.
 */
export function guardLiveClientFrame(
  data: unknown,
  timestamps: number[],
  now = Date.now(),
): "ok" | "too-large" | "too-fast" {
  const audioBytes =
    data instanceof Uint8Array
      ? data.byteLength
      : data instanceof ArrayBuffer
        ? data.byteLength
        : undefined;
  if (audioBytes !== undefined) {
    if (audioBytes > MAX_AUDIO_FRAME_BYTES) return "too-large";
  } else if (typeof data === "string" && data.length > MAX_CLIENT_TEXT_CHARS) {
    return "too-large";
  }
  while (timestamps.length && timestamps[0]! <= now - 1000) timestamps.shift();
  if (timestamps.length >= MAX_CLIENT_FRAMES_PER_SECOND) return "too-fast";
  timestamps.push(now);
  return "ok";
}

/** Client frames, besides binary microphone audio, that steer the session. */
export type LiveVoiceClientFrame =
  | { type: "endTurn" }
  | { type: "interrupt" }
  | { type: "text"; text: string };

/**
 * The live call pipe: microphone audio up at the provider's live rate and spoken audio back,
 * for one browser or desktop window joined to a call. The session itself belongs to the call
 * and is opened when the call is answered, so this route only attaches to it; the provider key
 * never reaches the client either way.
 */
export function mountVoiceLiveRoutes(
  app: Hono,
  deps: VoiceDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1],
) {
  app.use("/api/voice/live", async (c, next) => {
    // An upgrade request must reach upgradeWebSocket below: answering it here with a plain
    // response leaves the socket hanging, because the adapter only rejects upgrades it
    // alone owns and the device route registers a second upgrade listener. liveEvents
    // repeats both checks and refuses over the socket instead.
    if (c.req.header("upgrade")?.toLowerCase() === "websocket") return next();
    if (crossSiteCookieRequest(c.req.raw, env)) {
      return c.text("Request origin is not allowed.", 403);
    }
    const actor = await authenticate(c);
    if (!actor) return c.text("Unauthorized", 401);
    return next();
  });

  app.get(
    "/api/voice/live",
    upgradeWebSocket((c) => liveEvents(c, deps, authenticate, env)),
  );
}

function refusalEvents(reason: string, code: number): WSEvents<WebSocketLike> {
  return {
    onOpen: (_event, ws) => ws.close(code, reason),
  };
}

async function liveEvents(
  c: Context,
  deps: VoiceDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1],
): Promise<WSEvents<WebSocketLike>> {
  if (crossSiteCookieRequest(c.req.raw, env)) {
    return refusalEvents("Request origin is not allowed.", 4003);
  }
  const actor = await authenticate(c);
  if (!actor) return refusalEvents("Unauthorized", 4001);
  const params = new URL(c.req.raw.url).searchParams;
  const callId = params.get("callId")?.trim().slice(0, 200);
  if (!callId) return refusalEvents("A live call needs its call id.", 4000);
  const requestedBotId = params.get("botId")?.trim().slice(0, 200) || undefined;
  // The call id is caller-supplied, so it must be proven to be theirs. A session opened by
  // this caller is proof on its own; a call that has no session yet falls back to the
  // call-request row a bot-initiated call leaves behind.
  const handles = liveSessionsForCall(callId, actor).filter(
    (handle) => !requestedBotId || handle.botId === requestedBotId,
  );
  if (!handles.length) {
    return (await callerOwnsCall(deps, actor, callId))
      ? refusalEvents("This call has no live voice session. Answer the call first.", 4000)
      : refusalEvents("This call is not yours.", 4001);
  }
  const groupCall = handles.length > 1;
  // Filled on open, read by the message handlers: the context the adapter hands to
  // onOpen has no event emitter of its own, so frames arrive as events, not socket
  // callbacks.
  const live = {
    sessions: [] as LiveVoiceSession[],
    detach: () => {},
    frameTimes: [] as number[],
    socket: undefined as WSContext<WebSocketLike> | undefined,
  };
  return {
    onOpen(_event, ws) {
      live.socket = ws;
      const attached = handles.flatMap((handle) => {
        const pipe = attachLivePipe(callId, handle.botId, (frame) => {
          if (ws.readyState !== 1) return;
          if (frame.kind === "audio") {
            if (!groupCall) {
              const bytes = new Uint8Array(frame.pcm.byteLength);
              bytes.set(frame.pcm);
              ws.send(bytes.buffer as ArrayBuffer);
            } else {
              // Several bots share one socket, so their audio arrives tagged.
              ws.send(
                JSON.stringify({
                  type: "audio",
                  botId: handle.botId,
                  data: Buffer.from(frame.pcm).toString("base64"),
                }),
              );
            }
            return;
          }
          ws.send(
            JSON.stringify({
              type: frame.kind,
              botId: handle.botId,
              text: "text" in frame ? frame.text : undefined,
            }),
          );
        });
        return pipe
          ? [{ ...pipe, botId: handle.botId, provider: handle.provider, voiceId: handle.voiceId }]
          : [];
      });
      if (!attached.length) {
        ws.close(4000, "This call has no live voice session. Answer the call first.");
        return;
      }
      getLogger().info("live voice pipe attached", {
        callId,
        bots: attached.map((handle) => handle.botId),
      });
      for (const handle of attached) {
        ws.send(
          JSON.stringify({
            type: "ready",
            botId: handle.botId,
            provider: handle.provider,
            voiceId: handle.voiceId,
          }),
        );
      }
      live.sessions = attached.map((handle) => handle.session);
      live.detach = () => {
        for (const handle of attached) handle.detached();
      };
    },
    onMessage(event) {
      const data = event.data as unknown;
      if (guardLiveClientFrame(data, live.frameTimes) !== "ok") {
        live.socket?.close(1009, "The live voice frame is too large or too frequent.");
        return;
      }
      if (data instanceof Uint8Array) {
        // Everyone on the call hears the caller, so these frames go to every session.
        for (const session of live.sessions) {
          session.sendAudio({ pcm: data, sampleRate: LIVE_SAMPLE_RATE });
        }
        return;
      }
      if (data instanceof ArrayBuffer) {
        for (const session of live.sessions) {
          session.sendAudio({ pcm: new Uint8Array(data), sampleRate: LIVE_SAMPLE_RATE });
        }
        return;
      }
      if (typeof data !== "string") return;
      const frame = parseClientFrame(data);
      if (!frame) return;
      for (const session of live.sessions) {
        if (frame.type === "endTurn") session.endTurn();
        else if (frame.type === "interrupt") {
          getLogger().info("live voice interrupt requested", { callId });
          session.interrupt();
        } else session.sendText(frame.text);
      }
    },
    onClose() {
      live.detach();
    },
    onError() {
      live.detach();
    },
  };
}

function parseClientFrame(raw: string): LiveVoiceClientFrame | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const frame = parsed as Record<string, unknown>;
      if (frame.type === "endTurn") return { type: "endTurn" };
      if (frame.type === "interrupt") return { type: "interrupt" };
      if (frame.type === "text" && typeof frame.text === "string") {
        return { type: "text", text: frame.text.slice(0, 4000) };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}
