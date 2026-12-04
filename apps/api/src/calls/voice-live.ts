import type { WebSocketLike } from "@hono/node-server";
import { upgradeWebSocket } from "@hono/node-server";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import type { Context, Hono } from "hono";
import type { WSEvents } from "hono/ws";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { crossSiteCookieRequest } from "../http/rpc-route.js";
import { callerOwnsCall, attachLivePipe } from "./live-session.js";

/** What the live route needs: the ownership check reads calls and bots. */
type LiveRouteDeps = { prisma: Pick<PrismaClient, "message" | "bot"> };

const LIVE_SAMPLE_RATE = 16000;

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
  deps: LiveRouteDeps,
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
  deps: LiveRouteDeps,
  authenticate: (c: Context) => Promise<Actor | null>,
  env: Parameters<typeof isTrustedOrigin>[1],
): Promise<WSEvents<WebSocketLike>> {
  if (crossSiteCookieRequest(c.req.raw, env)) {
    return refusalEvents("Request origin is not allowed.", 4003);
  }
  const actor = await authenticate(c);
  if (!actor) return refusalEvents("Unauthorized", 4001);
  const callId = new URL(c.req.raw.url).searchParams.get("callId")?.trim().slice(0, 200);
  if (!callId) return refusalEvents("A live call needs its call id.", 4000);
  // The call id is caller-supplied, so it must be proven to be theirs: the session registry
  // is keyed by call id alone, and guessing one must not admit a foreign pipe.
  if (!(await callerOwnsCall(deps, actor, callId))) {
    return refusalEvents("This call is not yours.", 4001);
  }
  return {
    onOpen(_event, ws) {
      const attached = attachLivePipe(callId, (frame) => {
        if (ws.readyState !== 1) return;
        if (frame.kind === "audio") {
          const bytes = new Uint8Array(frame.pcm.byteLength);
          bytes.set(frame.pcm);
          ws.send(bytes.buffer as ArrayBuffer);
          return;
        }
        ws.send(
          JSON.stringify({ type: frame.kind, text: "text" in frame ? frame.text : undefined }),
        );
      });
      if (!attached) {
        ws.close(4000, "This call has no live voice session. Answer the call first.");
        return;
      }
      const { session, detached } = attached;
      ws.send(JSON.stringify({ type: "ready" }));
      const socket = ws as unknown as {
        on(event: string, listener: (event: { data?: unknown }) => void): void;
      };
      socket.on("message", (event) => {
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
      });
      socket.on("close", detached);
      socket.on("error", detached);
    },
    onMessage() {
      // Frames are handled on the socket itself, so this never runs.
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
