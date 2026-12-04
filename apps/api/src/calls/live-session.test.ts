import type { LiveVoiceEvent } from "@rakazo/adapter-kit";
import * as adapters from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachLivePipe,
  callerOwnsCall,
  closeLiveForCall,
  liveSessionFor,
  liveTranscriptSink,
  openLiveForCall,
  runLiveTurn,
} from "./live-session.js";
import type { VoiceDeps } from "./voice.js";

const actor = { userId: "user-1", spaceId: "space-1" } as Actor;

afterEach(() => {
  vi.restoreAllMocks();
});

function stubSession(events: LiveVoiceEvent[]) {
  const session = {
    frames: [] as Array<{ pcm: Uint8Array; sampleRate: number }>,
    texts: [] as string[],
    endTurns: 0,
    interrupts: 0,
    closes: 0,
    sendAudio: vi.fn((frame: { pcm: Uint8Array; sampleRate: number }) =>
      session.frames.push(frame),
    ),
    sendText: vi.fn((text: string) => session.texts.push(text)),
    endTurn: vi.fn(() => session.endTurns++),
    interrupt: vi.fn(() => session.interrupts++),
    close: vi.fn(() => {
      session.closes += 1;
      for (const event of events) {
        if (event.kind === "closed") session.emitClosed?.();
      }
    }),
    emitClosed: undefined as undefined | (() => void),
    events: async function* run() {
      for await (const event of events) yield event;
    },
  };
  return session;
}

/** A session whose events run until the test closes it. */
function scriptedSession() {
  const session = stubSession([]);
  const queue: LiveVoiceEvent[] = [];
  let wake: (() => void) | undefined;
  session.events = async function* run() {
    while (true) {
      const next = queue.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  return {
    session,
    emit(event: LiveVoiceEvent) {
      queue.push(event);
      wake?.();
    },
  };
}

function deps(
  overrides: { bot?: unknown; preference?: unknown; openLive?: unknown } = {},
): VoiceDeps {
  return {
    prisma: {
      bot: { findFirst: vi.fn().mockResolvedValue(overrides.bot ?? null) },
      spaceSettingOverride: { findUnique: vi.fn().mockResolvedValue(null) },
      userVoicePreference: {
        findFirst: vi.fn().mockResolvedValue(
          overrides.preference === undefined
            ? {
                isDefault: true,
                voiceId: "voice-1",
                speechModel: "live-model",
                credential: {
                  id: "cred-1",
                  userId: "user-1",
                  provider: "gemini-live",
                  secretId: "secret-1",
                  createdAt: new Date(0),
                  updatedAt: new Date(0),
                },
              }
            : overrides.preference,
        ),
      },
      secret: { findFirst: vi.fn().mockResolvedValue({ id: "secret-1", ciphertext: "c" }) },
    },
    secrets: {
      load: vi.fn().mockResolvedValue("key"),
      put: vi.fn(),
    },
  } as unknown as VoiceDeps;
}

function liveProvider(openLive: (request: unknown) => Promise<unknown>) {
  vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
    describe: () => ({ capabilities: { live: true } }),
    openLive,
  } as never);
}

describe("openLiveForCall", () => {
  it("opens one session for the call and reuses it for the next surface", async () => {
    const session = stubSession([]);
    const openLive = vi.fn().mockResolvedValue(session);
    liveProvider(openLive);
    const first = await openLiveForCall(deps(), actor, { callId: "call-1" });
    expect(first).toEqual({ ok: true, provider: "gemini-live", voiceId: "voice-1" });
    const second = await openLiveForCall(deps(), actor, { callId: "call-1" });
    expect(second).toEqual({ ok: true, provider: "gemini-live", voiceId: "voice-1" });
    expect(openLive).toHaveBeenCalledTimes(1);
    expect(liveSessionFor("call-1")).toBe(session);
  });

  it("starts the session from the bot's instructions", async () => {
    const openLive = vi.fn().mockResolvedValue(stubSession([]));
    liveProvider(openLive);
    await openLiveForCall(deps({ bot: { instructions: "Be brief." } }), actor, {
      callId: "call-2",
      botId: "bot-1",
    });
    expect(openLive).toHaveBeenCalledWith(
      expect.objectContaining({ systemInstruction: "Be brief." }),
      expect.anything(),
    );
  });

  it("refuses a provider that cannot hold live sessions", async () => {
    const openLive = vi.fn();
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
      describe: () => ({ capabilities: { live: false } }),
      openLive,
    } as never);
    await expect(openLiveForCall(deps(), actor, { callId: "call-3" })).resolves.toEqual({
      ok: false,
      refusal: "This voice provider does not hold live voice sessions.",
    });
    expect(openLive).not.toHaveBeenCalled();
  });

  it("reports the error the provider refused with", async () => {
    liveProvider(
      vi.fn().mockRejectedValue(new Error("The voice session did not connect in time.")),
    );
    await expect(openLiveForCall(deps(), actor, { callId: "call-4" })).resolves.toEqual({
      ok: false,
      refusal: "The voice session did not connect in time.",
    });
  });
});

describe("attachLivePipe", () => {
  it("refuses a call with no session and ends after the call closes", async () => {
    expect(attachLivePipe("no-call", () => undefined)).toBeUndefined();
    liveProvider(vi.fn().mockResolvedValue(stubSession([])));
    await openLiveForCall(deps(), actor, { callId: "call-5" });
    const detached = { current: () => undefined };
    const attached = attachLivePipe("call-5", () => detached.current());
    expect(attached).toBeDefined();
    closeLiveForCall("call-5");
    expect(attachLivePipe("call-5", () => undefined)).toBeUndefined();
    expect(liveSessionFor("call-5")).toBeUndefined();
  });

  it("fans audio and transcript echoes to every pipe and persists the transcript", async () => {
    const driver = scriptedSession();
    liveProvider(vi.fn().mockResolvedValue(driver.session));
    const sink = { persistUserTurn: vi.fn(), persistModelTurn: vi.fn() };
    await openLiveForCall(deps(), actor, { callId: "call-6", sink });
    const heard: Array<{ kind: string; text?: string }> = [];
    const first = attachLivePipe("call-6", (frame) => heard.push(frame));
    const second = attachLivePipe("call-6", (frame) => heard.push(frame));
    driver.emit({ kind: "audio", pcm: new Uint8Array([1, 2]), sampleRate: 24000 });
    driver.emit({ kind: "inputTranscript", text: "hello" });
    await vi.waitFor(() => expect(heard.length).toBe(4));
    expect(heard[0]).toMatchObject({ kind: "audio" });
    expect(heard[2]).toEqual({ kind: "inputTranscript", text: "hello" });
    expect(sink.persistUserTurn).toHaveBeenCalledWith("hello");
    // A detach stops that pipe's delivery, and the other keeps going.
    second?.detached();
    heard.length = 0;
    driver.emit({ kind: "outputTranscript", text: "hi" });
    await vi.waitFor(() => expect(heard.length).toBe(1));
    await vi.waitFor(() => expect(sink.persistModelTurn).toHaveBeenCalledWith("hi"));
    void first;
  });
});

describe("runLiveTurn", () => {
  it("sends an audio turn and collects the spoken reply", async () => {
    const driver = scriptedSession();
    liveProvider(vi.fn().mockResolvedValue(driver.session));
    await openLiveForCall(deps(), actor, { callId: "call-9" });
    const turn = runLiveTurn("call-9", { audio: new Uint8Array([1, 2]) });
    await vi.waitFor(() => expect(driver.session.frames.length).toBe(1));
    expect(driver.session.frames[0]).toEqual({ pcm: new Uint8Array([1, 2]), sampleRate: 16000 });
    driver.emit({ kind: "inputTranscript", text: "the user said this" });
    driver.emit({ kind: "audio", pcm: new Uint8Array([9, 9]), sampleRate: 24000 });
    driver.emit({ kind: "turnComplete" });
    await expect(turn).resolves.toEqual({
      text: "the user said this",
      audio: [new Uint8Array([9, 9])],
    });
  });

  it("sends a text turn for a spoken reply", async () => {
    const driver = scriptedSession();
    liveProvider(vi.fn().mockResolvedValue(driver.session));
    await openLiveForCall(deps(), actor, { callId: "call-10" });
    const turn = runLiveTurn("call-10", { text: "Hello there." });
    await vi.waitFor(() => expect(driver.session.texts).toEqual(["Hello there."]));
    driver.emit({ kind: "audio", pcm: new Uint8Array([7, 7]), sampleRate: 24000 });
    driver.emit({ kind: "turnComplete" });
    await expect(turn).resolves.toEqual({ audio: [new Uint8Array([7, 7])] });
  });

  it("returns undefined when the call has no live session", async () => {
    await expect(runLiveTurn("no-call", { text: "hi" })).resolves.toBeUndefined();
  });
});

describe("callerOwnsCall", () => {
  function ownerDeps(overrides: { message?: unknown; bot?: unknown } = {}): VoiceDeps {
    return {
      prisma: {
        message: {
          findFirst: vi.fn().mockResolvedValue(
            overrides.message === undefined
              ? { botId: "bot-1" }
              : overrides.message,
          ),
        },
        bot: { findFirst: vi.fn().mockResolvedValue(overrides.bot === undefined ? { id: "bot-1" } : overrides.bot) },
      },
    } as unknown as VoiceDeps;
  }

  it("admits the caller whose space owns the call's bot", async () => {
    await expect(callerOwnsCall(ownerDeps(), actor, "call-11")).resolves.toBe(true);
    expect(
      (ownerDeps().prisma as unknown as { bot: { findFirst: ReturnType<typeof vi.fn> } }).bot
        .findFirst,
    ).not.toHaveBeenCalled();
  });

  it("refuses a call whose bot is in another space", async () => {
    await expect(callerOwnsCall(ownerDeps({ bot: null }), actor, "call-11")).resolves.toBe(false);
  });

  it("refuses an unknown call id", async () => {
    await expect(callerOwnsCall(ownerDeps({ message: null }), actor, "no-call")).resolves.toBe(
      false,
    );
  });

  it("refuses a call request with no bot", async () => {
    await expect(callerOwnsCall(ownerDeps({ message: { botId: null } }), actor, "call-11"))
      .resolves.toBe(false);
  });
});

describe("closeLiveForCall", () => {
  it("closes the session so a later answer opens a fresh one", async () => {
    const session = stubSession([]);
    liveProvider(vi.fn().mockResolvedValue(session));
    await openLiveForCall(deps(), actor, { callId: "call-7" });
    closeLiveForCall("call-7");
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledTimes(1));
    expect(liveSessionFor("call-7")).toBeUndefined();
    const fresh = stubSession([]);
    liveProvider(vi.fn().mockResolvedValue(fresh));
    const started = await openLiveForCall(deps(), actor, { callId: "call-7" });
    expect(started).toEqual({ ok: true, provider: "gemini-live", voiceId: "voice-1" });
    expect(liveSessionFor("call-7")).toBe(fresh);
  });
});

describe("liveTranscriptSink", () => {
  it("writes each turn as a thread message with a stable nonce", async () => {
    const notify = vi.fn().mockResolvedValue(undefined);
    const created: Array<Record<string, unknown>> = [];
    const sink = liveTranscriptSink(
      {
        prisma: {
          $transaction: async (work: (tx: unknown) => Promise<unknown>) =>
            work({
              $queryRaw: vi.fn().mockResolvedValue([{ bypass: null, key: null, login: "test" }]),
              $executeRaw: vi.fn().mockResolvedValue(1),
              thread: {
                update: vi
                  .fn()
                  .mockResolvedValue({ nextMessageSeq: 7, nextEventSeq: 7, spaceId: "space-1" }),
              },
              message: {
                create: vi.fn(async (args: { data: Record<string, unknown> }) => {
                  created.push(args.data);
                  return { id: "message-1" };
                }),
              },
              event: {
                create: vi.fn(async () => ({ id: "event-1", seq: 9 })),
              },
            }),
        },
        events: { notify },
      } as never,
      { spaceId: "space-1", threadId: "thread-1", botId: "bot-1", userId: "user-1" },
      "call-8",
    );
    await sink.persistUserTurn("first words");
    await sink.persistModelTurn("first reply");
    expect(created[0]).toMatchObject({
      role: "user",
      authorUserId: "user-1",
      clientNonce: "call:call-8:live-user:1",
      blocks: [{ kind: "text", text: "first words" }],
    });
    expect(created[1]).toMatchObject({
      role: "bot",
      botId: "bot-1",
      clientNonce: "call:call-8:live-model:2",
      blocks: [{ kind: "text", text: "first reply" }],
    });
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
