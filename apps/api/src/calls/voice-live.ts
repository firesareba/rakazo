import { NoVoiceConfigured } from "@rakazo/adapters";
import type { LiveVoiceEvent, LiveVoiceSession } from "@rakazo/adapter-kit";
import { upgradeWebSocket } from "@hono/node-server";
import type { WebSocketLike } from "@hono/node-server";
import type { Context, Hono } from "hono";
import type { WSEvents } from "hono/ws";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import type { Actor } from "@rakazo/contracts";
import { crossSiteCookieRequest } from "../http/rpc-route.js";
import { resolveVoiceTarget, voiceContext, voiceProviderFor, type VoiceDeps } from "./voice.js";

const LIVE_SAMPLE_RATE = 16000;

/** Client frames, besides binary microphone audio, that steer the session. */
export type LiveVoiceClientFrame =
  | { type: "endTurn" }
  | { type: "interrupt" }
  | { type: "text"; text: string };

/** Server frames, besides binary spoken audio, describing what the session is doing. */
export type LiveVoiceServerFrame =
  | { type: "ready"; provider: string; voiceId: string }
  | { type: "inputTranscript"; text: string }
  | { type: "outputTranscript"; text: string }
  | { type: "interrupted" }
  | { type: "turnComplete" }
  | { type: "closing" }
  | { type: "closed"; reason?: string }
  | { type: "error"; message: string };

/** One live call: the session, plus the provider and voice the caller connected. */
export interface LiveVoiceStart {
  session: LiveVoiceSession;
  provider: string;
  voiceId: string;
}

/**
 * Opens one live call from the caller's saved voice connection, the way that connection
 * provides speech everywhere else. A refusal is a message the route returns as the reason,
 * which keeps the upgrade path thin and this decision testable without a socket.
 */
export async function startLiveVoiceSession(
  deps: VoiceDeps,
  actor: Actor,
  input: { botId?: string; voiceId?: string; signal?: AbortSignal },
): Promise<LiveVoiceStart | { refusal: string }> {
  const bot = input.botId ? await botPersona(deps, actor, input.botId) : null;
  try {
    const target = await resolveVoiceTarget(deps, actor, {
      botId: input.botId,
      voiceId: input.voiceId ?? bot?.voiceId ?? undefined,
    });
    const provider = await voiceProviderFor(deps, target.cred.provider);
    const openLive = provider.openLive?.bind(provider);
    if (!provider.describe().capabilities.live || !openLive) {
      return { refusal: "This voice provider does not hold live voice sessions." };
    }
    const session = await openLive(
      {
        apiKey: target.apiKey,
        voiceId: target.voiceId,
        model: target.cred.speechModel || undefined,
        systemInstruction: bot?.instructions || undefined,
        signal: input.signal,
      },
      voiceContext(actor, input.signal),
    );
    return { session, provider: target.cred.provider, voiceId: target.voiceId };
  } catch (error) {
    if (error instanceof NoVoiceConfigured) return { refusal: error.message };
    return { refusal: error instanceof Error ? error.message : "The voice session could not start." };
  }
}

/** The bot's saved voice pick and its instructions, which the session starts from. */
async function botPersona(
  deps: VoiceDeps,
  actor: Pick<Actor, "spaceId">,
  botId: string,
): Promise<{ voiceId: string | null; instructions: string } | null> {
  const bot = await deps.prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId },
    select: { voiceId: true, instructions: true },
  });
  return bot ? { voiceId: bot.voiceId, instructions: bot.instructions } : null;
}

/**
 * Live voice calls: one WebSocket per call, proxied by the server so the provider key never
 * reaches the browser. Refusal before the upgrade is an HTTP response; a session that cannot
 * start closes the socket with the reason as its close text.
 */
export function mountVoiceLiveRoutes(
  app: Hono,
  deps: VoiceDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1],
) {
  app.use("/api/voice/live", async (c, next) => {
    if (crossSiteCookieRequest(c.req.raw, env)) {
      return c.text("Request origin is not allowed.", 403);
    }
    const actor = await authenticate(c);
    if (!actor) return c.text("Unauthorized", 401);
    return next();
  });

  app.get("/api/voice/live", upgradeWebSocket((c) => liveEvents(c, deps, authenticate, env)));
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
  const started = await startLiveVoiceSession(deps, actor, {
    botId: optionalParam(c, "botId"),
    voiceId: optionalParam(c, "voiceId"),
    signal: c.req.raw.signal,
  });
  if ("refusal" in started) return refusalEvents(started.refusal, 4000);
  return relay(started.session, started.provider, started.voiceId);
}

function optionalParam(c: Context, name: string): string | undefined {
  const value = new URL(c.req.raw.url).searchParams.get(name)?.trim();
  return value ? value.slice(0, 200) : undefined;
}

/** Maps one WebSocket onto one live session, in both directions. Exported for tests. */
export function relay(
  session: LiveVoiceSession,
  provider: string,
  voiceId: string,
): WSEvents<WebSocketLike> {
  return {
    onOpen(_event, ws) {
      ws.send(JSON.stringify({ type: "ready", provider, voiceId } satisfies LiveVoiceServerFrame));
      void (async () => {
        try {
          for await (const event of session.events()) ws.send(encodeServerFrame(event));
        } catch {
          ws.send(
            JSON.stringify({
              type: "error",
              message: "The voice session failed.",
            } satisfies LiveVoiceServerFrame),
          );
        }
      })();
    },
    onMessage(event, _ws) {
      const data = event.data;
      if (data instanceof Uint8Array) {
        session.sendAudio({ pcm: data, sampleRate: LIVE_SAMPLE_RATE });
        return;
      }
      if (data instanceof ArrayBuffer) {
        session.sendAudio({ pcm: new Uint8Array(data), sampleRate: LIVE_SAMPLE_RATE });
        return;
      }
      if (typeof data !== "string") return;
      const frame = parseClientFrame(data);
      if (!frame) return;
      if (frame.type === "endTurn") session.endTurn();
      if (frame.type === "interrupt") session.interrupt();
      if (frame.type === "text") session.sendText(frame.text);
    },
    onClose() {
      session.close();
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

/** Audio frames travel as raw bytes; everything else as one small JSON frame. */
function encodeServerFrame(event: LiveVoiceEvent): string | Uint8Array<ArrayBuffer> {
  switch (event.kind) {
    case "audio":
      return event.pcm as Uint8Array<ArrayBuffer>;
    case "inputTranscript":
      return JSON.stringify({ type: "inputTranscript", text: event.text } satisfies
        LiveVoiceServerFrame);
    case "outputTranscript":
      return JSON.stringify({ type: "outputTranscript", text: event.text } satisfies
        LiveVoiceServerFrame);
    case "interrupted":
      return JSON.stringify({ type: "interrupted" } satisfies LiveVoiceServerFrame);
    case "turnComplete":
      return JSON.stringify({ type: "turnComplete" } satisfies LiveVoiceServerFrame);
    case "closing":
      return JSON.stringify({ type: "closing" } satisfies LiveVoiceServerFrame);
    case "closed":
      return JSON.stringify({ type: "closed", reason: event.reason } satisfies
        LiveVoiceServerFrame);
    default: {
      const unhandled: never = event;
      return JSON.stringify({ type: "error", message: String(unhandled) } satisfies
        LiveVoiceServerFrame);
    }
  }
}