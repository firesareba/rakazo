import type { LiveVoiceSession } from "@rakazo/adapter-kit";
import { NoVoiceConfigured } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  isUniqueViolation,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { VoiceDeps } from "./voice.js";
import { callRequestClientNonce } from "@rakazo/core";
import { resolveVoiceTarget, voiceContext, voiceProviderFor } from "./voice.js";

/**
 * One live voice session per call, owned by the server. The session is opened when a call is
 * answered and closed when it ends, so it outlives any single client: the microphone pipe may
 * move between the phone app, the desktop app and the browser, or none may be attached for a
 * moment. Transcripts persist into the thread as they arrive, so the conversation exists no
 * matter which surface was talking.
 */

/** A sink the call sends its transcript turns to, keyed by call. */
export interface LiveTranscriptSink {
  persistUserTurn(text: string): Promise<void>;
  persistModelTurn(text: string): Promise<void>;
}

/**
 * Persists live transcript turns into the call's thread as ordinary messages, so every
 * surface sees the spoken conversation even after the call ends. The per-turn nonce is the
 * idempotency key, so a provider that repeats a final transcript cannot double-post it.
 */
export function liveTranscriptSink(
  deps: {
    prisma: Pick<PrismaClient, "$transaction">;
    events: { notify(threadId: string, seq: number): Promise<void> };
  },
  target: { spaceId: string; threadId: string; botId: string; userId: string },
  callId: string,
): LiveTranscriptSink {
  let turn = 0;
  const write = async (role: "user" | "model", text: string) => {
    turn += 1;
    const side = role === "user" ? "user" : "model";
    const clientNonce = `call:${callId}:live-${side}:${turn}`;
    try {
      const seq = await deps.prisma.$transaction(async (tx) => {
        const message = await createThreadMessageInTransaction(tx, {
          threadId: target.threadId,
          role: role === "user" ? "user" : "bot",
          authorUserId: role === "user" ? target.userId : undefined,
          botId: role === "user" ? undefined : target.botId,
          blocks: [{ kind: "text", text }],
          clientNonce,
        });
        const event = await appendEventInTransaction(tx, {
          spaceId: target.spaceId,
          threadId: target.threadId,
          botId: target.botId,
          type: "thread.message.created",
          payload: { messageId: message.id, role, blocks: [{ kind: "text", text }] },
        });
        return event.seq;
      });
      await deps.events.notify(target.threadId, seq);
    } catch (error) {
      // The nonce already exists: the provider re-sent a turn we have.
      if (!isUniqueViolation(error)) throw error;
    }
  };
  return {
    persistUserTurn: (text) => write("user", text),
    persistModelTurn: (text) => write("model", text),
  };
}

/** What an attached pipe receives: spoken audio, transcript echoes, and session end. */
export type LivePipeFrame =
  | { kind: "audio"; pcm: Uint8Array }
  | { kind: "inputTranscript"; text: string }
  | { kind: "outputTranscript"; text: string }
  | { kind: "turnComplete" }
  | { kind: "interrupted" }
  | { kind: "closing" };

interface LiveCallSession {
  callId: string;
  session: LiveVoiceSession;
  provider: string;
  voiceId: string;
  closed: boolean;
  /** Pipes currently attached, in attach order. */
  pipes: Set<(frame: LivePipeFrame) => void>;
  sink?: LiveTranscriptSink;
  controller: AbortController;
}

const sessions = new Map<string, LiveCallSession>();

export type LiveSessionStart =
  | { ok: true; provider: string; voiceId: string }
  | { ok: false; refusal: string };

/**
 * Opens the call's live session from the answering user's voice connection. An existing
 * session for the call is reused: a second answering surface must not open a second one.
 */
export async function openLiveForCall(
  deps: VoiceDeps & { prisma: PrismaClient },
  actor: Actor,
  input: {
    callId: string;
    botId?: string;
    voiceId?: string;
    sink?: LiveTranscriptSink;
  },
): Promise<LiveSessionStart> {
  const existing = sessions.get(input.callId);
  if (existing && !existing.closed) {
    return { ok: true, provider: existing.provider, voiceId: existing.voiceId };
  }
  const target = await resolveVoiceTarget(deps, actor, {
    botId: input.botId,
    voiceId: input.voiceId,
  });
  const provider = await voiceProviderFor(deps, target.cred.provider);
  const openLive = provider.openLive?.bind(provider);
  if (!provider.describe().capabilities.live || !openLive) {
    return { ok: false, refusal: "This voice provider does not hold live voice sessions." };
  }
  const controller = new AbortController();
  let session: LiveVoiceSession;
  try {
    session = await openLive(
      {
        apiKey: target.apiKey,
        voiceId: target.voiceId,
        model: target.cred.speechModel || undefined,
        systemInstruction: input.botId
          ? await botInstructions(deps, actor, input.botId)
          : undefined,
        signal: controller.signal,
      },
      voiceContext(actor, controller.signal),
    );
  } catch (error) {
    if (error instanceof NoVoiceConfigured) return { ok: false, refusal: error.message };
    return {
      ok: false,
      refusal: error instanceof Error ? error.message : "The voice session could not start.",
    };
  }
  const entry: LiveCallSession = {
    callId: input.callId,
    session,
    provider: target.cred.provider,
    voiceId: target.voiceId,
    closed: false,
    pipes: new Set(),
    sink: input.sink,
    controller,
  };
  sessions.set(input.callId, entry);
  void pump(entry);
  return { ok: true, provider: entry.provider, voiceId: entry.voiceId };
}

/** The bot's instructions, which the session speaks with for the whole call. */
async function botInstructions(
  deps: VoiceDeps & { prisma: PrismaClient },
  actor: Pick<Actor, "spaceId">,
  botId: string,
): Promise<string | undefined> {
  const bot = await deps.prisma.bot.findFirst({
    where: { id: botId, spaceId: actor.spaceId },
    select: { instructions: true },
  });
  return bot?.instructions || undefined;
}

/** Attaches a pipe that receives the call's frames; returns a detach function. */
export function attachLivePipe(
  callId: string,
  pipe: (frame: LivePipeFrame) => void,
): { session: LiveVoiceSession; detached: () => void } | undefined {
  const entry = sessions.get(callId);
  if (!entry || entry.closed) return undefined;
  entry.pipes.add(pipe);
  return {
    session: entry.session,
    detached: () => {
      entry.pipes.delete(pipe);
    },
  };
}

/** Closes the call's session for good: a later answer opens a fresh one. */
export function closeLiveForCall(callId: string): void {
  const entry = sessions.get(callId);
  if (!entry) return;
  entry.closed = true;
  sessions.delete(callId);
  entry.controller.abort();
  void bestEffort(
    "closing the live voice session",
    Promise.resolve().then(() => entry.session.close()),
  );
}

/**
 * A call belongs to whoever its bot belongs to. The pipe route checks this before attaching:
 * a call id alone must never admit a foreign pipe, even though the session registry is keyed
 * by it.
 */
export async function callerOwnsCall(
  deps: VoiceDeps & { prisma: PrismaClient },
  actor: Pick<Actor, "spaceId">,
  callId: string,
): Promise<boolean> {
  const request = await deps.prisma.message.findFirst({
    where: { clientNonce: callRequestClientNonce(callId) },
    select: { botId: true },
  });
  if (!request?.botId) return false;
  const bot = await deps.prisma.bot.findFirst({
    where: { id: request.botId, spaceId: actor.spaceId },
    select: { id: true },
  });
  return Boolean(bot);
}

/** The call's session, for callers that only need to check it exists. */
export function liveSessionFor(callId: string): LiveVoiceSession | undefined {
  const entry = sessions.get(callId);
  return entry && !entry.closed ? entry.session : undefined;
}

/** One spoken turn through the call's session: audio or text in, the spoken reply back. */
export interface LiveTurnResult {
  /** What the user said, when the turn was audio; undefined for a text turn. */
  text?: string;
  audio: Uint8Array[];
}

/**
 * Runs one turn through a call's live session and collects its reply. Turn-based clients
 * (the mobile call screen, any client holding a call without a streaming pipe) use it to
 * reach the same session the streaming pipes use, so the model hears and speaks every turn
 * no matter which surface is on the call.
 */
export async function runLiveTurn(
  callId: string,
  input: { audio?: Uint8Array; sampleRate?: number; text?: string },
  signal?: AbortSignal,
): Promise<LiveTurnResult | undefined> {
  const entry = sessions.get(callId);
  if (!entry || entry.closed) return undefined;
  const { session } = entry;
  return new Promise<LiveTurnResult>((resolve, reject) => {
    const audio: Uint8Array[] = [];
    let text: string | undefined;
    let settled = false;
    const attached = attachLivePipe(callId, (frame) => {
      if (settled) return;
      switch (frame.kind) {
        case "audio":
          audio.push(frame.pcm);
          break;
        case "inputTranscript":
          text = frame.text;
          break;
        case "interrupted":
        case "turnComplete":
          finish();
          break;
        case "closing":
          finish();
          break;
        default:
          break;
      }
    });
    if (!attached) {
      resolve({ audio });
      return;
    }
    const onAbort = () => finish();
    signal?.addEventListener("abort", onAbort, { once: true });
    function finish() {
      if (settled || !attached) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      attached.detached();
      resolve({ text, audio });
    }
    try {
      if (input.audio) {
        session.sendAudio({
          pcm: input.audio,
          sampleRate: (input.sampleRate ?? 16000) as 16000,
        });
        session.endTurn();
      } else if (input.text) {
        session.sendText(input.text);
      }
    } catch (error) {
      attached?.detached();
      reject(error);
    }
  });
}

/**
 * The single consumer of the session's events: persists the transcript turns and fans spoken
 * audio to the attached pipes. One pump per session, so the provider never sees two readers.
 */
async function pump(entry: LiveCallSession): Promise<void> {
  try {
    for await (const event of entry.session.events()) {
      switch (event.kind) {
        case "audio":
          for (const pipe of [...entry.pipes]) pipe({ kind: "audio", pcm: event.pcm });
          break;
        case "inputTranscript":
          for (const pipe of [...entry.pipes]) pipe({ kind: "inputTranscript", text: event.text });
          await bestEffort(
            "persisting the live transcript",
            entry.sink?.persistUserTurn(event.text),
          );
          break;
        case "outputTranscript":
          for (const pipe of [...entry.pipes]) pipe({ kind: "outputTranscript", text: event.text });
          await bestEffort(
            "persisting the live transcript",
            entry.sink?.persistModelTurn(event.text),
          );
          break;
        case "closing":
          for (const pipe of [...entry.pipes]) pipe({ kind: "closing" });
          break;
        case "turnComplete":
          for (const pipe of [...entry.pipes]) pipe({ kind: "turnComplete" });
          break;
        case "interrupted":
          for (const pipe of [...entry.pipes]) pipe({ kind: "interrupted" });
          break;
        case "closed":
          closeLiveForCall(entry.callId);
          break;
        default:
          break;
      }
    }
  } catch (error) {
    getLogger().warn("the live voice session ended", { error, callId: entry.callId });
    closeLiveForCall(entry.callId);
  }
}
