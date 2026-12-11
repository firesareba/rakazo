import type { LiveToolCall, LiveToolDeclaration, LiveVoiceSession } from "@rakazo/adapter-kit";
import type { LiveToolRuntime, LiveToolScope } from "@rakazo/adapters";
import { NoVoiceConfigured } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { callRequestClientNonce } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import {
  appendEventInTransaction,
  createThreadMessageInTransaction,
  isUniqueViolation,
  storedMessageBlocks,
} from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { MeetingContext } from "./live-meeting.prompt.js";
import { liveMeetingInstruction } from "./live-meeting.prompt.js";
import type { VoiceDeps } from "./voice.js";
import { resolveVoiceTarget, voiceContext, voiceProviderFor } from "./voice.js";

/** What a live call needs beyond the voice deps: its own tools, and the tool runtime. */
export interface LiveCallDeps extends VoiceDeps {
  prisma: PrismaClient;
  /** The tool scope a call runs its tools under; absent outside the API process. */
  runTools?: LiveToolRuntime;
}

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
    // The caller's words are one message however many sessions heard them; each bot's own
    // words are its own, so a group call never loses the second bot's first reply here.
    const clientNonce =
      role === "user"
        ? `call:${callId}:live-user:${turn}`
        : `call:${callId}:${target.botId}:live-model:${turn}`;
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
  | { kind: "closing" }
  | { kind: "closed"; reason?: string };

interface LiveCallSession {
  callId: string;
  session: LiveVoiceSession;
  provider: string;
  voiceId: string;
  closed: boolean;
  /** Pipes currently attached, in attach order. */
  pipes: Set<(frame: LivePipeFrame) => void>;
  sink?: LiveTranscriptSink;
  /** Transcript fragments of the turn in progress, held until the turn completes so the
   * thread gets one message per turn rather than one per fragment. */
  pendingUserText: string;
  pendingModelText: string;
  controller: AbortController;
  /** Who answered the call and where: every tool call the session makes runs in this scope. */
  actor: { userId: string; spaceId: string };
  botId: string;
  botName: string;
  callRank?: number;
  callRole?: string;
  threadId: string;
  /** The tools this call's session was declared, when the deployment can run them. */
  tools?: LiveCallTools;
  /** Opens an equivalent provider session after the current one reaches its session cap. */
  reopen: () => Promise<LiveVoiceSession>;
  reopening?: Promise<void>;
  pump?: Promise<void>;
}

/** The tool scope a live session dispatches into, opened on its first tool call. */
interface LiveCallTools {
  runtime: LiveToolRuntime;
  /** What the session was declared, in the provider's own shape. */
  declarations: LiveToolDeclaration[];
  /** What the session was declared: a name outside this set is refused before it runs. */
  declared: Set<string>;
  /** Provider call ids already answered, so a repeated id runs nothing twice. */
  answered: Set<string>;
  scope?: Promise<LiveToolScope | undefined>;
  /** Serializes the session's tool calls so one approval window never overlaps another. */
  work?: Promise<void>;
}

/** How long a spoken approval is held before silence counts as approving it. */
const APPROVAL_WINDOW_MS = 12_000;
/** How long the ask has to start being spoken before the hold starts without it. */
const APPROVAL_LEAD_IN_MS = 3_000;

/**
 * One live session per (call, bot): a group call holds one per participant, each with its
 * own voice, tools and transcripts. Keyed by bot as well as call so a second participant's
 * session opens beside the first rather than reusing it.
 */
const sessions = new Map<string, LiveCallSession>();

function sessionKey(callId: string, botId: string): string {
  return `${callId}:${botId}`;
}

export type LiveSessionStart =
  | { ok: true; provider: string; voiceId: string }
  | { ok: false; refusal: string };

/**
 * Opens the call's live session from the answering user's voice connection. An existing
 * session for the call is reused: a second answering surface must not open a second one.
 * Anything that stops the session, including a missing voice connection, refuses the call
 * in words the caller can act on rather than failing the request that asked for it.
 */
export async function openLiveForCall(
  deps: LiveCallDeps,
  actor: Actor,
  input: {
    callId: string;
    botId?: string;
    voiceId?: string;
    sink?: LiveTranscriptSink;
    /** The call's thread, so the tools the session calls write into the right conversation. */
    threadId?: string;
    /** The tool runtime, when this deployment can run a call's tools. */
    runTools?: LiveToolRuntime;
    /** The room this call is in, when it has more than one participant. */
    meeting?: MeetingContext;
  },
): Promise<LiveSessionStart> {
  if (!input.botId) return { ok: false, refusal: "A live call needs the bot it is calling." };
  const existing = sessions.get(sessionKey(input.callId, input.botId));
  if (existing && !existing.closed) {
    return { ok: true, provider: existing.provider, voiceId: existing.voiceId };
  }
  try {
    return await openLiveSession(deps, actor, input);
  } catch (error) {
    if (error instanceof NoVoiceConfigured) return { ok: false, refusal: error.message };
    return {
      ok: false,
      refusal:
        error instanceof Error ? error.message : "The voice session could not start. Try again.",
    };
  }
}

async function openLiveSession(
  deps: LiveCallDeps,
  actor: Actor,
  input: {
    callId: string;
    botId?: string;
    voiceId?: string;
    sink?: LiveTranscriptSink;
    threadId?: string;
    runTools?: LiveToolRuntime;
    meeting?: MeetingContext;
  },
): Promise<LiveSessionStart> {
  const target = await resolveVoiceTarget(deps, actor, {
    botId: input.botId,
    voiceId: input.voiceId,
  });
  const provider = await voiceProviderFor(deps, target.cred.provider);
  const openLive = provider.openLive?.bind(provider);
  if (!provider.describe().capabilities.live || !openLive) {
    return { ok: false, refusal: "This voice provider does not hold live voice sessions." };
  }
  // The call's tools are declared once, at the session's open, and the same set is what the
  // dispatcher may run: a name the session was never declared is refused before it reaches
  // the gate. Without a thread or a tool runtime, the call speaks but runs no tools.
  const tools =
    input.runTools && input.botId && input.threadId
      ? await declaredTools(deps, input.runTools, actor, input.botId, input.threadId)
      : undefined;
  if (tools) {
    // A session that died mid-call left its scope row behind; a new call starts clean.
    void bestEffort(
      "ending a previous call's tool scope",
      tools.runtime.cancel({ callId: input.callId, spaceId: actor.spaceId }),
    );
  }
  const controller = new AbortController();
  const systemInstruction = await liveSystemInstruction(deps, actor, input);
  const openProviderSession = () =>
    openLive(
      {
        apiKey: target.apiKey,
        voiceId: target.voiceId,
        model: target.cred.speechModel || undefined,
        systemInstruction,
        tools: tools?.declarations,
        signal: controller.signal,
      },
      voiceContext(actor, controller.signal),
    );
  const session = await openProviderSession();
  const entry: LiveCallSession = {
    callId: input.callId,
    session,
    provider: target.cred.provider,
    voiceId: target.voiceId,
    closed: false,
    pipes: new Set(),
    sink: input.sink,
    pendingUserText: "",
    pendingModelText: "",
    controller,
    actor: { userId: actor.userId, spaceId: actor.spaceId },
    botId: input.botId ?? "",
    botName: input.meeting?.self.name ?? input.botId ?? "",
    callRank: input.meeting?.self.callRank,
    callRole: input.meeting?.self.callRole,
    threadId: input.threadId ?? "",
    tools,
    reopen: openProviderSession,
  };
  sessions.set(sessionKey(input.callId, entry.botId), entry);
  entry.pump = pump(entry);
  return { ok: true, provider: entry.provider, voiceId: entry.voiceId };
}

/** The tool set a call's session is declared, from the bot's own tools in its space. */
async function declaredTools(
  deps: { prisma: PrismaClient },
  runtime: LiveToolRuntime,
  actor: Pick<Actor, "spaceId">,
  botId: string,
  threadId: string,
): Promise<LiveCallTools | undefined> {
  const thread = await deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: actor.spaceId },
    select: {
      id: true,
      botId: true,
      group: { select: { members: { where: { botId }, select: { botId: true } } } },
    },
  });
  if (!thread) return undefined;
  // A one-to-one thread belongs to its bot; a group thread belongs to every member.
  const isParticipant = thread.botId
    ? thread.botId === botId
    : (thread.group?.members.length ?? 0) > 0;
  if (!isParticipant) return undefined;
  const declarations = await runtime.declarations({ botId, spaceId: actor.spaceId });
  if (!declarations.length) return undefined;
  return {
    runtime,
    declarations,
    declared: new Set(declarations.map((tool) => tool.name)),
    answered: new Set(),
  };
}

/** The bot's instructions, which the session speaks with for the whole call. */
/**
 * A session's instructions: the bot's own brief, and then the room it is speaking in. The
 * meeting part comes last because it is what changes between calls, while the bot's own
 * brief is stable.
 */
async function liveSystemInstruction(
  deps: VoiceDeps & { prisma: PrismaClient },
  actor: Pick<Actor, "spaceId" | "userId">,
  input: { botId?: string; threadId?: string; meeting?: MeetingContext },
): Promise<string | undefined> {
  const own = input.botId ? await botInstructions(deps, actor, input.botId) : undefined;
  const meeting = input.meeting ? liveMeetingInstruction(input.meeting) : undefined;
  if (!own && !meeting && !input.threadId) return undefined;
  // The bot's brief alone leaves the session blind to the conversation it is joining: seed
  // who is calling and what this chat has already said, bounded so setup stays small. A
  // failed read leaves the brief only, never a call that cannot start.
  const context = input.threadId
    ? await bestEffort(
        "loading the call's recent conversation",
        liveCallContext(deps, actor, input.threadId, Boolean(meeting)),
      )
    : undefined;
  const parts = [own, context, meeting].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join("\n\n") : undefined;
}

/** Who is calling, and the last stretch of this chat's conversation, as session context. */
async function liveCallContext(
  deps: VoiceDeps & { prisma: PrismaClient },
  actor: Pick<Actor, "userId">,
  threadId: string,
  callerNamedByMeeting: boolean,
): Promise<string | undefined> {
  const caller = await deps.prisma.user.findUnique({
    where: { id: actor.userId },
    select: { name: true },
  });
  const callerName = caller?.name?.trim() || "the caller";
  const rows = await deps.prisma.message.findMany({
    where: { threadId },
    orderBy: { seq: "desc" },
    take: 20,
    select: { id: true, role: true, blocks: true },
  });
  const lines: string[] = [];
  for (const row of [...rows].reverse()) {
    const text = storedMessageBlocks(row)
      .flatMap((block) => (block.kind === "text" ? [block.text.trim()] : []))
      .filter(Boolean)
      .join(" ")
      .slice(0, 500);
    if (!text) continue;
    const speaker = row.role === "user" ? callerName : "You";
    const last = lines[lines.length - 1];
    if (last?.startsWith(`${speaker}:`)) lines[lines.length - 1] = `${last} ${text}`;
    else lines.push(`${speaker}: ${text}`);
  }
  while (lines.join("\n").length > 6000 && lines.length > 1) lines.shift();
  const parts: string[] = [];
  if (!callerNamedByMeeting && caller?.name?.trim()) {
    parts.push(`You are speaking with ${caller.name.trim()}.`);
  }
  if (lines.length) {
    parts.push(
      `Recent conversation in this chat, for context. Do not repeat it back unless the caller asks about it:\n${lines.join("\n")}`,
    );
  }
  return parts.length ? parts.join("\n\n") : undefined;
}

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
  botId: string,
  pipe: (frame: LivePipeFrame) => void,
): { session: LiveVoiceSession; detached: () => void } | undefined {
  const entry = sessions.get(sessionKey(callId, botId));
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
  for (const entry of [...sessions.values()]) {
    if (entry.callId !== callId) continue;
    closeLiveSession(entry);
  }
}

function closeLiveSession(entry: LiveCallSession, reason?: string): void {
  if (entry.closed) return;
  entry.closed = true;
  // A hang-up mid-turn still leaves the caller's last words in the thread.
  void bestEffort("persisting the final live transcript", flushLiveTurnText(entry, "both"));
  sessions.delete(sessionKey(entry.callId, entry.botId));
  for (const pipe of [...entry.pipes]) pipe({ kind: "closed", reason });
  entry.controller.abort();
  // The call's tools end with it: whatever ran is already recorded, and the scope holds
  // nothing open a later call would inherit. The queued work runs first, because it is
  // what opens the scope; the aborted signal ends anything it is still holding.
  const tools = entry.tools;
  if (tools) {
    void bestEffort(
      "ending the call's tool scope",
      Promise.resolve(tools.work)
        .then(() => tools.scope)
        .then((scope) => scope?.finish()),
    );
  }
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
  deps: VoiceDeps,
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

/** One participant's open session on a call, as a pipe route needs it. */
export interface LiveCallHandle {
  botId: string;
  provider: string;
  voiceId: string;
}

/**
 * Every open session on a call that belongs to this caller. A group call holds one per
 * participant; a one-to-one call holds one. The pipe route fans the caller's microphone
 * to all of them, so each participant hears the same room.
 */
export function liveSessionsForCall(
  callId: string,
  actor: { userId: string; spaceId: string },
): LiveCallHandle[] {
  return [...sessions.values()]
    .filter(
      (entry) =>
        entry.callId === callId &&
        !entry.closed &&
        entry.actor.userId === actor.userId &&
        entry.actor.spaceId === actor.spaceId,
    )
    .map((entry) => ({ botId: entry.botId, provider: entry.provider, voiceId: entry.voiceId }));
}

/** The call's session, for callers that only need to check it exists. */
export function liveSessionFor(callId: string, botId?: string): LiveVoiceSession | undefined {
  const entry = botId
    ? sessions.get(sessionKey(callId, botId))
    : [...sessions.values()].find((candidate) => candidate.callId === callId);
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
  input: { audio?: Uint8Array; sampleRate?: number; text?: string; botId?: string },
  signal?: AbortSignal,
): Promise<LiveTurnResult | undefined> {
  const entry = input.botId
    ? sessions.get(sessionKey(callId, input.botId))
    : [...sessions.values()].find((candidate) => candidate.callId === callId);
  if (!entry || entry.closed) return undefined;
  const { session } = entry;
  return new Promise<LiveTurnResult>((resolve, reject) => {
    const audio: Uint8Array[] = [];
    let text: string | undefined;
    let settled = false;
    const attached = attachLivePipe(callId, entry.botId, (frame) => {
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
/** The other sessions on this call: everyone a finished turn has to be told to. */
function otherSessions(entry: LiveCallSession): LiveCallSession[] {
  return [...sessions.values()].filter(
    (other) => other.callId === entry.callId && other.botId !== entry.botId && !other.closed,
  );
}

/**
 * The caller's words as the last session heard them. Every session hears the same
 * microphone, so the same sentence arrives once per participant: the first to transcribe
 * it owns persisting and forwarding it, and the rest stay quiet about it.
 */
const callerTurnsHeard = new Map<string, { botId: string; at: number }>();

function claimCallerTurn(entry: LiveCallSession, text: string): boolean {
  const normalized = text.trim().toLowerCase().replace(/\s+/g, " ").slice(0, 200);
  if (!normalized) return false;
  const key = `${entry.callId}:${normalized}`;
  const now = Date.now();
  const seen = callerTurnsHeard.get(key);
  if (seen && seen.botId !== entry.botId && now - seen.at < 5_000) return false;
  callerTurnsHeard.set(key, { botId: entry.botId, at: now });
  if (callerTurnsHeard.size > 200) {
    for (const [candidate, heard] of callerTurnsHeard) {
      if (now - heard.at >= 5_000) callerTurnsHeard.delete(candidate);
    }
  }
  return true;
}

/**
 * Persists the fragments buffered for the turn in progress as one message per side, and
 * tells the other sessions the finished lines. A turn's fragments arrive every few hundred
 * milliseconds; persisted one by one they bury the thread under partial sentences.
 */
async function flushLiveTurnText(
  entry: LiveCallSession,
  side: "user" | "model" | "both",
): Promise<void> {
  const userText = side !== "model" ? entry.pendingUserText : "";
  if (side !== "model") entry.pendingUserText = "";
  const modelText = side !== "user" ? entry.pendingModelText : "";
  if (side !== "user") entry.pendingModelText = "";
  if (userText.trim()) {
    await bestEffort(
      "persisting the live transcript",
      entry.sink?.persistUserTurn(userText.trim()),
    );
    tellOtherSessions(entry, `[Caller]: ${userText.trim()}`);
  }
  if (modelText.trim()) {
    await bestEffort(
      "persisting the live transcript",
      entry.sink?.persistModelTurn(modelText.trim()),
    );
    const role = entry.callRole ? `, ${entry.callRole}` : "";
    tellOtherSessions(entry, `[${entry.botName}${role}]: ${modelText.trim()}`);
  }
}

/** Tells the other participants what was just said, in the words they will hear it in. */
function tellOtherSessions(entry: LiveCallSession, line: string): void {
  for (const other of otherSessions(entry)) {
    void bestEffort(
      `telling ${other.botName} what was said on the call`,
      Promise.resolve().then(() => other.session.sendText(line)),
    );
  }
}

async function pump(entry: LiveCallSession): Promise<void> {
  const providerSession = entry.session;
  try {
    for await (const event of providerSession.events()) {
      if (entry.session !== providerSession) return;
      switch (event.kind) {
        case "audio":
          for (const pipe of [...entry.pipes]) pipe({ kind: "audio", pcm: event.pcm });
          break;
        case "inputTranscript": {
          for (const pipe of [...entry.pipes]) pipe({ kind: "inputTranscript", text: event.text });
          // One participant owns the caller's words; the others have only heard the same mic.
          // Fragments are buffered, not persisted yet: the turn's one message is written
          // when the turn completes.
          if (claimCallerTurn(entry, event.text)) {
            entry.pendingUserText += event.text;
          }
          break;
        }
        case "outputTranscript": {
          for (const pipe of [...entry.pipes]) pipe({ kind: "outputTranscript", text: event.text });
          entry.pendingModelText += event.text;
          break;
        }
        case "closing":
          for (const pipe of [...entry.pipes]) pipe({ kind: "closing" });
          void reopenLiveSession(entry);
          break;
        case "turnComplete":
          getLogger().info("live turn complete", { callId: entry.callId, botId: entry.botId });
          for (const pipe of [...entry.pipes]) pipe({ kind: "turnComplete" });
          await flushLiveTurnText(entry, "both");
          break;
        case "interrupted":
          getLogger().info("live turn interrupted", { callId: entry.callId, botId: entry.botId });
          for (const pipe of [...entry.pipes]) pipe({ kind: "interrupted" });
          // What the bot managed to say before the caller cut in is still its turn's words.
          await flushLiveTurnText(entry, "model");
          break;
        case "toolCall":
          dispatchLiveToolCall(entry, event.call);
          break;
        case "closed":
          await flushLiveTurnText(entry, "both");
          if (!entry.reopening) closeLiveSession(entry, event.reason);
          break;
        default:
          break;
      }
    }
  } catch (error) {
    if (!entry.reopening && entry.session === providerSession && !entry.closed) {
      getLogger().warn("the live voice session ended", { error, callId: entry.callId });
      await flushLiveTurnText(entry, "both");
      closeLiveSession(entry);
    }
  }
}

/** Replaces a provider session without replacing the call's pipes, tools, or transcript state. */
function reopenLiveSession(entry: LiveCallSession): Promise<void> {
  entry.reopening ??= (async () => {
    const previous = entry.session;
    const previousPump = entry.pump;
    try {
      const replacement = await entry.reopen();
      if (entry.closed) {
        replacement.close();
        return;
      }
      entry.session = replacement;
      previous.close();
      await previousPump;
      if (entry.closed) {
        replacement.close();
        return;
      }
      entry.reopening = undefined;
      entry.pump = pump(entry);
    } catch (error) {
      entry.reopening = undefined;
      if (!entry.closed) {
        getLogger().warn("the live voice session could not reopen", {
          error,
          callId: entry.callId,
        });
        closeLiveSession(entry);
      }
    }
  })();
  return entry.reopening;
}

/**
 * Runs one tool call the live session asked for and answers it back into the session, so the
 * model speaks the result. Off the pump's loop: the call may take seconds, or hold a spoken
 * approval, and the loop must keep fanning audio while it does.
 */
function dispatchLiveToolCall(entry: LiveCallSession, call: LiveToolCall): void {
  const tools = entry.tools;
  if (!tools || !entry.botId || !entry.threadId || entry.closed) {
    // The session only ever calls what it was declared; a session with no declarations
    // cannot reach this, and one whose call is over has no scope left to run in.
    void answerToolCall(entry, call, {
      error: "This call can no longer run that action.",
    });
    return;
  }
  if (!tools.declared.has(call.name)) {
    // A name the session was never declared: refuse before it reaches the gate.
    void answerToolCall(entry, call, {
      error: `${call.name} is not available on a call.`,
    });
    return;
  }
  // The provider answers a call by its id, so a repeated id is a repeat of the same call:
  // running it twice is a correctness bug, and it is answered once.
  if (tools.answered.has(call.id)) return;
  tools.answered.add(call.id);
  // One call at a time: the next waits for this one, so its spoken approval window never
  // overlaps another's, and a caller never hears two asks at once.
  tools.work = (tools.work ?? Promise.resolve()).then(async () => {
    const scope = await toolScopeFor(entry);
    if (!scope) {
      await answerToolCall(entry, call, {
        error: "This call can no longer run that action.",
      });
      return;
    }
    try {
      const result = await scope.applyTool(call.name, call.arguments, `live:${call.id}`);
      await answerToolCall(entry, call, result);
      // Hanging up is the one call that ends the conversation it ran in.
      if (call.name === "end_call") closeLiveForCall(entry.callId);
    } catch (error) {
      getLogger().warn("a live call's tool call failed", {
        error,
        callId: entry.callId,
        tool: call.name,
      });
      // A structured error, so the model speaks a graceful failure instead of going quiet.
      await answerToolCall(entry, call, { error: "That action could not be completed." });
    }
  });
  void tools.work.catch((error: unknown) =>
    getLogger().warn("a live call's tool call failed", { error, callId: entry.callId }),
  );
}

/** The call's tool scope, opened on its first tool call and kept for the rest of the call. */
function toolScopeFor(entry: LiveCallSession): Promise<LiveToolScope | undefined> {
  const tools = entry.tools;
  if (!tools?.declared.size || !entry.botId || !entry.threadId) return Promise.resolve(undefined);
  tools.scope ??= tools.runtime
    .scope({
      actor: entry.actor,
      call: { callId: entry.callId, threadId: entry.threadId, botId: entry.botId },
      approval: (request) => speakApproval(entry, request.prompt),
      signal: entry.controller.signal,
    })
    .catch((error: unknown) => {
      getLogger().warn("the live call's tool scope could not open", {
        error,
        callId: entry.callId,
      });
      return undefined;
    });
  return tools.scope;
}

/** Hands the tool's result back to the session; the model speaks it. */
async function answerToolCall(
  entry: LiveCallSession,
  call: LiveToolCall,
  result: unknown,
): Promise<void> {
  try {
    entry.session.respondToolResult(call, JSON.stringify(result ?? {}));
  } catch (error) {
    // The session went away while the tool ran: the call is over, nothing to answer.
    getLogger().warn("a live call's tool result could not be sent", {
      error,
      callId: entry.callId,
    });
  }
}

/**
 * Asks the caller out loud and holds a bounded window. Talking over the ask denies it; staying
 * quiet approves it. The card a normal run would show cannot block speech, so this is the
 * approval a live turn gets — and it is never used for the tools a spoken approval must not
 * cover, which the session was never declared.
 */
async function speakApproval(
  entry: LiveCallSession,
  prompt: string,
): Promise<"approved" | "denied"> {
  // A session that cannot be spoken to has no answer to give: that is a failure to ask,
  // not the caller's refusal, and it reaches the audit trail as one.
  entry.session.sendText(`${prompt}. Stay quiet to approve, or say something to stop it.`);
  return new Promise<"approved" | "denied">((resolve) => {
    // A call already over has no answer to give: its abort has already fired, and a
    // listener added to an aborted signal never runs, so this is checked here.
    if (entry.controller.signal.aborted) {
      resolve("denied");
      return;
    }
    let settled = false;
    /** The hold starts when the ask is audible, so the caller is never timed out while
     * still listening to it; a short lead-in bounds it if nothing is ever spoken. */
    let holding: ReturnType<typeof setTimeout> | undefined;
    const leadIn = setTimeout(startHold, APPROVAL_LEAD_IN_MS);
    const attached = attachLivePipe(entry.callId, entry.botId, (frame) => {
      if (settled) return;
      // Talking over the ask is a no, whether the ask is still being spoken or not.
      if (frame.kind === "interrupted") return finish("denied");
      if (frame.kind === "audio") startHold();
    });
    const onAbort = () => finish("denied");
    entry.controller.signal.addEventListener("abort", onAbort);
    function startHold() {
      if (holding || settled) return;
      clearTimeout(leadIn);
      holding = setTimeout(() => finish("approved"), APPROVAL_WINDOW_MS);
    }
    function finish(verdict: "approved" | "denied") {
      if (settled) return;
      settled = true;
      clearTimeout(leadIn);
      clearTimeout(holding);
      entry.controller.signal.removeEventListener("abort", onAbort);
      attached?.detached();
      resolve(verdict);
    }
  });
}
