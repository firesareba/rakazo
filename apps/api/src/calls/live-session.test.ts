import type { LiveVoiceEvent } from "@rakazo/adapter-kit";
import * as adapters from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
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
  // Held open between events, so the pump parks on it until a test emits one.
  let wake = deferred<void>();
  session.events = async function* run() {
    while (true) {
      const next = queue.shift();
      if (next) {
        yield next;
        continue;
      }
      await wake.promise;
      wake = deferred<void>();
    }
  };
  return {
    session,
    emit(event: LiveVoiceEvent) {
      queue.push(event);
      wake.resolve();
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

/** Deps whose bot and thread resolve, so a call can open and run its tools. */
function ownedBotDeps(overrides: { bot?: unknown; thread?: unknown } = {}): VoiceDeps {
  const base = deps();
  return {
    ...base,
    prisma: {
      ...base.prisma,
      bot: {
        findFirst: vi.fn().mockResolvedValue(
          overrides.bot === undefined
            ? {
                id: "bot-1",
                voiceId: "voice-1",
                instructions: "",
                computer: { id: "c-1", kind: "docker" },
              }
            : overrides.bot,
        ),
      },
      thread: {
        findFirst: vi
          .fn()
          .mockResolvedValue(
            overrides.thread === undefined
              ? { id: "thread-1", botId: "bot-1", groupId: null }
              : overrides.thread,
          ),
      },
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
    const first = await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-1",
    });
    expect(first).toEqual({ ok: true, provider: "gemini-live", voiceId: "voice-1" });
    const second = await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-1",
    });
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

  it("seeds the session with the caller and the recent conversation", async () => {
    const openLive = vi.fn().mockResolvedValue(stubSession([]));
    liveProvider(openLive);
    const base = deps({ bot: { instructions: "Be brief." } });
    const withContext = {
      ...base,
      prisma: {
        ...base.prisma,
        user: { findUnique: vi.fn().mockResolvedValue({ name: "Simha" }) },
        // Newest first, as the query asks for them.
        message: {
          findMany: vi.fn().mockResolvedValue([
            { id: "m2", role: "bot", blocks: [{ kind: "text", text: "Not yet, checking now." }] },
            { id: "m1", role: "user", blocks: [{ kind: "text", text: "Did the deploy finish?" }] },
          ]),
        },
      },
    };
    await openLiveForCall(withContext as never, actor, {
      callId: "call-ctx",
      botId: "bot-a",
      threadId: "thread-1",
    });
    const instruction = openLive.mock.calls[0]?.[0].systemInstruction as string;
    expect(instruction).toContain("Be brief.");
    expect(instruction).toContain("You are speaking with Simha.");
    expect(instruction).toContain("Simha: Did the deploy finish?");
    expect(instruction).toContain("You: Not yet, checking now.");
  });

  it("refuses a provider that cannot hold live sessions", async () => {
    const openLive = vi.fn();
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
      describe: () => ({ capabilities: { live: false } }),
      openLive,
    } as never);
    await expect(
      openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
        botId: "bot-a",
        callId: "call-3",
      }),
    ).resolves.toEqual({
      ok: false,
      refusal: "This voice provider does not hold live voice sessions.",
    });
    expect(openLive).not.toHaveBeenCalled();
  });

  it("reports the error the provider refused with", async () => {
    liveProvider(
      vi.fn().mockRejectedValue(new Error("The voice session did not connect in time.")),
    );
    await expect(
      openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
        botId: "bot-a",
        callId: "call-4",
      }),
    ).resolves.toEqual({
      ok: false,
      refusal: "The voice session did not connect in time.",
    });
  });
});

describe("attachLivePipe", () => {
  it("refuses a call with no session and ends after the call closes", async () => {
    expect(attachLivePipe("no-call", "bot-a", () => undefined)).toBeUndefined();
    liveProvider(vi.fn().mockResolvedValue(stubSession([])));
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-5",
    });
    const detached = { current: () => undefined };
    const attached = attachLivePipe("call-5", "bot-a", () => detached.current());
    expect(attached).toBeDefined();
    closeLiveForCall("call-5");
    expect(attachLivePipe("call-5", "bot-a", () => undefined)).toBeUndefined();
    expect(liveSessionFor("call-5")).toBeUndefined();
  });

  it("fans audio and transcript echoes to every pipe and persists the transcript", async () => {
    const driver = scriptedSession();
    liveProvider(vi.fn().mockResolvedValue(driver.session));
    const sink = { persistUserTurn: vi.fn(), persistModelTurn: vi.fn() };
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-6",
      sink,
    });
    const heard: Array<{ kind: string; text?: string }> = [];
    const first = attachLivePipe("call-6", "bot-a", (frame) => heard.push(frame));
    const second = attachLivePipe("call-6", "bot-a", (frame) => heard.push(frame));
    driver.emit({ kind: "audio", pcm: new Uint8Array([1, 2]), sampleRate: 24000 });
    driver.emit({ kind: "inputTranscript", text: "hello" });
    await vi.waitFor(() => expect(heard.length).toBe(4));
    expect(heard[0]).toMatchObject({ kind: "audio" });
    expect(heard[2]).toEqual({ kind: "inputTranscript", text: "hello" });
    // Fragments are held until the turn completes, then persisted as one message.
    expect(sink.persistUserTurn).not.toHaveBeenCalled();
    driver.emit({ kind: "turnComplete" });
    await vi.waitFor(() => expect(sink.persistUserTurn).toHaveBeenCalledWith("hello"));
    // A detach stops that pipe's delivery, and the other keeps going.
    second?.detached();
    heard.length = 0;
    driver.emit({ kind: "outputTranscript", text: "hi" });
    await vi.waitFor(() => expect(heard.length).toBe(1));
    driver.emit({ kind: "turnComplete" });
    await vi.waitFor(() => expect(sink.persistModelTurn).toHaveBeenCalledWith("hi"));
    void first;
  });

  it("persists one message per turn, not one per transcript fragment", async () => {
    const driver = scriptedSession();
    liveProvider(vi.fn().mockResolvedValue(driver.session));
    const sink = { persistUserTurn: vi.fn(), persistModelTurn: vi.fn() };
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-agg",
      sink,
    });

    driver.emit({ kind: "inputTranscript", text: "What ships " });
    driver.emit({ kind: "inputTranscript", text: "Friday?" });
    driver.emit({ kind: "outputTranscript", text: "The bridge " });
    driver.emit({ kind: "outputTranscript", text: "ships Friday." });
    expect(sink.persistUserTurn).not.toHaveBeenCalled();
    expect(sink.persistModelTurn).not.toHaveBeenCalled();

    driver.emit({ kind: "turnComplete" });
    await vi.waitFor(() => expect(sink.persistUserTurn).toHaveBeenCalledTimes(1));
    expect(sink.persistUserTurn).toHaveBeenCalledWith("What ships Friday?");
    await vi.waitFor(() => expect(sink.persistModelTurn).toHaveBeenCalledTimes(1));
    expect(sink.persistModelTurn).toHaveBeenCalledWith("The bridge ships Friday.");

    // A turn the caller cuts short is still persisted, as the words that were spoken.
    driver.emit({ kind: "outputTranscript", text: "And also" });
    driver.emit({ kind: "interrupted" });
    await vi.waitFor(() => expect(sink.persistModelTurn).toHaveBeenCalledWith("And also"));
    expect(sink.persistModelTurn).toHaveBeenCalledTimes(2);
  });

  it("reopens after provider closing without replacing the call's pipes or transcript state", async () => {
    const first = scriptedSession();
    const second = scriptedSession();
    const openLive = vi
      .fn()
      .mockResolvedValueOnce(first.session)
      .mockResolvedValueOnce(second.session);
    liveProvider(openLive);
    const sink = { persistUserTurn: vi.fn(), persistModelTurn: vi.fn() };
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-reopen",
      sink,
    });
    const frames: Array<{ kind: string }> = [];
    attachLivePipe("call-reopen", "bot-a", (frame) => frames.push(frame));

    first.emit({ kind: "outputTranscript", text: "before the cap" });
    first.emit({ kind: "turnComplete" });
    await vi.waitFor(() => expect(sink.persistModelTurn).toHaveBeenCalledWith("before the cap"));
    first.emit({ kind: "closing" });
    first.emit({ kind: "closed", reason: "session cap" });
    await vi.waitFor(() => expect(openLive).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(liveSessionFor("call-reopen")).toBe(second.session));

    second.emit({ kind: "outputTranscript", text: "after the cap" });
    second.emit({ kind: "turnComplete" });
    await vi.waitFor(() => expect(sink.persistModelTurn).toHaveBeenCalledWith("after the cap"));
    expect(frames.map((frame) => frame.kind)).not.toContain("closed");
    expect(frames.map((frame) => frame.kind)).toContain("closing");
    closeLiveForCall("call-reopen");
    await vi.waitFor(() => expect(second.session.close).toHaveBeenCalledTimes(1));
  });

  it("closes the pipe when the provider session cannot reopen", async () => {
    const first = scriptedSession();
    const openLive = vi
      .fn()
      .mockResolvedValueOnce(first.session)
      .mockRejectedValueOnce(new Error("provider cap"));
    liveProvider(openLive);
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-reopen-failure",
    });
    const frames: Array<{ kind: string }> = [];
    attachLivePipe("call-reopen-failure", "bot-a", (frame) => frames.push(frame));

    first.emit({ kind: "closing" });
    await vi.waitFor(() => expect(openLive).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(frames.map((frame) => frame.kind)).toContain("closed"));
    expect(liveSessionFor("call-reopen-failure")).toBeUndefined();
  });

  it("tells the other participants what was said, once", async () => {
    const forge = scriptedSession();
    const sage = scriptedSession();
    liveProvider(vi.fn().mockResolvedValueOnce(forge.session).mockResolvedValueOnce(sage.session));
    const forgeSink = { persistUserTurn: vi.fn(), persistModelTurn: vi.fn() };
    const sageSink = { persistUserTurn: vi.fn(), persistModelTurn: vi.fn() };
    const forgeParticipant = {
      botId: "bot-forge",
      name: "Forge",
      callRank: 1,
      callRole: "Head of engineering",
    };
    const sageParticipant = {
      botId: "bot-sage",
      name: "Sage",
      callRank: 2,
      callRole: "Head of research",
    };
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-forge",
      callId: "call-group",
      sink: forgeSink,
      meeting: {
        self: forgeParticipant,
        groupName: "Engineering",
        others: [sageParticipant],
      },
    });
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-sage",
      callId: "call-group",
      sink: sageSink,
      meeting: {
        self: sageParticipant,
        groupName: "Engineering",
        others: [forgeParticipant],
      },
    });

    forge.emit({ kind: "outputTranscript", text: "The bridge is ready." });
    forge.emit({ kind: "turnComplete" });
    await vi.waitFor(() =>
      expect(sage.session.texts).toContain("[Forge, Head of engineering]: The bridge is ready."),
    );

    // Both sessions hear the caller; the words are persisted and forwarded once, when
    // the claiming session's turn completes.
    forge.emit({ kind: "inputTranscript", text: "What ships Friday?" });
    sage.emit({ kind: "inputTranscript", text: "What ships Friday?" });
    forge.emit({ kind: "turnComplete" });
    await vi.waitFor(() =>
      expect(
        forgeSink.persistUserTurn.mock.calls.length + sageSink.persistUserTurn.mock.calls.length,
      ).toBe(1),
    );
    await vi.waitFor(() => expect(sage.session.texts).toContain("[Caller]: What ships Friday?"));
    expect(sageSink.persistUserTurn).not.toHaveBeenCalled();
    expect(
      sage.session.texts.filter((text) => text === "[Caller]: What ships Friday?"),
    ).toHaveLength(1);
  });
});

describe("runLiveTurn", () => {
  it("sends an audio turn and collects the spoken reply", async () => {
    const driver = scriptedSession();
    liveProvider(vi.fn().mockResolvedValue(driver.session));
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-9",
    });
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
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-10",
    });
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
          findFirst: vi
            .fn()
            .mockResolvedValue(
              overrides.message === undefined ? { botId: "bot-1" } : overrides.message,
            ),
        },
        bot: {
          findFirst: vi
            .fn()
            .mockResolvedValue(overrides.bot === undefined ? { id: "bot-1" } : overrides.bot),
        },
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
    await expect(
      callerOwnsCall(ownerDeps({ message: { botId: null } }), actor, "call-11"),
    ).resolves.toBe(false);
  });
});

describe("closeLiveForCall", () => {
  it("closes the session so a later answer opens a fresh one", async () => {
    const session = stubSession([]);
    liveProvider(vi.fn().mockResolvedValue(session));
    await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-7",
    });
    closeLiveForCall("call-7");
    await vi.waitFor(() => expect(session.close).toHaveBeenCalledTimes(1));
    expect(liveSessionFor("call-7")).toBeUndefined();
    const fresh = stubSession([]);
    liveProvider(vi.fn().mockResolvedValue(fresh));
    const started = await openLiveForCall(deps({ bot: { voiceId: "voice-1" } }), actor, {
      botId: "bot-a",
      callId: "call-7",
    });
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
      clientNonce: "call:call-8:bot-1:live-model:2",
      blocks: [{ kind: "text", text: "first reply" }],
    });
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

/** A tool runtime standing in for the API's, so a call's tools run in the test. */
function toolRuntime(
  overrides: {
    declarations?: unknown[];
    scope?: { applyTool: ReturnType<typeof vi.fn>; finish?: ReturnType<typeof vi.fn> };
  } = {},
) {
  const applyTool = overrides.scope?.applyTool ?? vi.fn().mockResolvedValue({ ok: true });
  const finish = overrides.scope?.finish ?? vi.fn().mockResolvedValue(undefined);
  return {
    declarations: vi
      .fn()
      .mockResolvedValue(
        overrides.declarations ?? [{ name: "web_search", description: "", parameters: {} }],
      ),
    scope: vi.fn().mockResolvedValue({ runId: "run-1", applyTool, finish }),
    cancel: vi.fn().mockResolvedValue(undefined),
  };
}

describe("live tool dispatch", () => {
  function sessionWithTools(
    overrides: {
      bot?: unknown;
      thread?: unknown;
      declarations?: unknown[];
      scope?: { applyTool: ReturnType<typeof vi.fn>; finish?: ReturnType<typeof vi.fn> };
    } = {},
  ) {
    const driver = scriptedSession();
    const session = driver.session as unknown as Record<string, unknown>;
    session.respondToolResult = vi.fn();
    const openLive = vi.fn().mockResolvedValue(session);
    liveProvider(openLive);
    const tools = toolRuntime(overrides);
    return { driver, session, tools, openLive };
  }

  function depsWithThread(overrides: { bot?: unknown; thread?: unknown } = {}): VoiceDeps {
    return ownedBotDeps(overrides);
  }

  async function openCall(
    callId: string,
    overrides: {
      bot?: unknown;
      thread?: unknown;
      declarations?: unknown[];
      scope?: { applyTool: ReturnType<typeof vi.fn>; finish?: ReturnType<typeof vi.fn> };
    } = {},
  ) {
    const opened = sessionWithTools(overrides);
    await openLiveForCall(depsWithThread(overrides), actor, {
      callId,
      botId: "bot-1",
      threadId: "thread-1",
      runTools: opened.tools as never,
    });
    return opened;
  }

  it("declares the bot's tools to the session when it opens", async () => {
    const opened = await openCall("call-tools-1", {
      declarations: [{ name: "web_search", description: "Search", parameters: {} }],
    });

    expect(opened.tools.declarations).toHaveBeenCalledWith({ botId: "bot-1", spaceId: "space-1" });
    // The same declarations the dispatcher may run reach the provider's setup frame.
    expect(opened.openLive).toHaveBeenCalledWith(
      expect.objectContaining({
        tools: [{ name: "web_search", description: "Search", parameters: {} }],
      }),
      expect.anything(),
    );
  });

  it("ends a previous call's tool scope when the session opens", async () => {
    const opened = await openCall("call-tools-9");
    await openCall("call-tools-9", {});

    expect(opened.tools.cancel).toHaveBeenCalledWith({
      callId: "call-tools-9",
      spaceId: "space-1",
    });
    closeLiveForCall("call-tools-10");
  });

  it("opens no session tools when the thread is not the bot's own", async () => {
    const opened = sessionWithTools();
    const openLive = vi.fn().mockResolvedValue(opened.session);
    liveProvider(openLive);
    await openLiveForCall(
      depsWithThread({ thread: { id: "thread-1", botId: "other-bot" } }),
      actor,
      {
        callId: "call-tools-2",
        botId: "bot-1",
        threadId: "thread-1",
        runTools: opened.tools as never,
      },
    );

    expect(opened.tools.declarations).not.toHaveBeenCalled();
  });

  it("runs a declared tool call once and answers it back into the session", async () => {
    const applyTool = vi.fn().mockResolvedValue({ results: ["an answer"] });
    const { driver, session } = await openCall("call-tools-3", { scope: { applyTool } });
    const respondToolResult = session.respondToolResult as ReturnType<typeof vi.fn>;

    driver.emit({
      kind: "toolCall",
      call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
    });

    await vi.waitFor(() => expect(applyTool).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(respondToolResult).toHaveBeenCalledTimes(1));
    expect(applyTool).toHaveBeenCalledWith("web_search", { query: "weather" }, "live:call-1");
    expect(respondToolResult).toHaveBeenCalledWith(
      { id: "call-1", name: "web_search", arguments: { query: "weather" } },
      JSON.stringify({ results: ["an answer"] }),
    );
  });

  it("runs a tool call once when the provider repeats its id", async () => {
    const applyTool = vi.fn().mockResolvedValue({ ok: true });
    const { driver, session } = await openCall("call-tools-8", { scope: { applyTool } });
    const respondToolResult = session.respondToolResult as ReturnType<typeof vi.fn>;
    const call = {
      id: "call-1",
      name: "web_search",
      arguments: { query: "weather" },
    } as const;

    driver.emit({ kind: "toolCall", call });
    driver.emit({ kind: "toolCall", call });

    await vi.waitFor(() => expect(respondToolResult).toHaveBeenCalledTimes(1));
    expect(applyTool).toHaveBeenCalledTimes(1);
  });

  it("refuses a tool call that arrives after the call closed", async () => {
    const applyTool = vi.fn();
    const { driver, session } = await openCall("call-tools-10", { scope: { applyTool } });
    const respondToolResult = session.respondToolResult as ReturnType<typeof vi.fn>;

    closeLiveForCall("call-tools-10");
    driver.emit({
      kind: "toolCall",
      call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
    });

    await vi.waitFor(() => expect(respondToolResult).toHaveBeenCalledTimes(1));
    expect(applyTool).not.toHaveBeenCalled();
  });

  it("refuses a tool the session was never declared", async () => {
    const applyTool = vi.fn();
    const { driver, session } = await openCall("call-tools-4", { scope: { applyTool } });
    const respondToolResult = session.respondToolResult as ReturnType<typeof vi.fn>;

    driver.emit({
      kind: "toolCall",
      call: { id: "call-1", name: "delete_email", arguments: {} },
    });

    await vi.waitFor(() => expect(respondToolResult).toHaveBeenCalledTimes(1));
    expect(applyTool).not.toHaveBeenCalled();
    expect(respondToolResult.mock.calls[0]?.[1]).toContain("not available on a call");
  });

  it("answers a structured error when the tool fails, and the call keeps running", async () => {
    const applyTool = vi.fn().mockRejectedValue(new Error("the connector refused"));
    const { driver, session } = await openCall("call-tools-5", { scope: { applyTool } });
    const respondToolResult = session.respondToolResult as ReturnType<typeof vi.fn>;

    driver.emit({
      kind: "toolCall",
      call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
    });

    await vi.waitFor(() => expect(respondToolResult).toHaveBeenCalledTimes(1));
    expect(respondToolResult.mock.calls[0]?.[1]).toContain("could not be completed");
  });

  it("ends the call's tool scope when the call closes", async () => {
    const applyTool = vi.fn().mockResolvedValue({ ok: true });
    const finish = vi.fn().mockResolvedValue(undefined);
    const { driver } = await openCall("call-tools-6", { scope: { applyTool, finish } });

    driver.emit({
      kind: "toolCall",
      call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
    });
    // The scope is opened by the call's own queued work, so wait for that before hanging up.
    await vi.waitFor(() => expect(applyTool).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(finish).not.toHaveBeenCalled());
    closeLiveForCall("call-tools-6");
    await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
  });

  it("scopes the call to the answering user and its own thread", async () => {
    const { driver, tools } = await openCall("call-tools-7");

    driver.emit({
      kind: "toolCall",
      call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
    });

    await vi.waitFor(() => expect(tools.scope).toHaveBeenCalledTimes(1));
    expect(tools.scope).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: { userId: "user-1", spaceId: "space-1" },
        call: { callId: "call-tools-7", threadId: "thread-1", botId: "bot-1" },
      }),
    );
  });
});

describe("spoken approval", () => {
  it("speaks the ask, then approves it when the caller stays quiet", async () => {
    vi.useFakeTimers();
    try {
      const driver = scriptedSession();
      const session = driver.session as unknown as Record<string, unknown> & { texts: string[] };
      session.respondToolResult = vi.fn();
      liveProvider(vi.fn().mockResolvedValue(session));
      let ask: ((request: { prompt: string }) => Promise<"approved" | "denied">) | undefined;
      const tools = {
        declarations: vi
          .fn()
          .mockResolvedValue([{ name: "web_search", description: "", parameters: {} }]),
        scope: vi
          .fn()
          .mockImplementation(
            async (input: {
              approval: (request: { prompt: string }) => Promise<"approved" | "denied">;
            }) => {
              ask = input.approval;
              return { runId: "run-1", applyTool: vi.fn(), finish: vi.fn() };
            },
          ),
        cancel: vi.fn(),
      };
      const approvalDeps = {
        ...deps(),
        prisma: {
          ...deps().prisma,
          bot: {
            findFirst: vi.fn().mockResolvedValue({
              id: "bot-1",
              voiceId: "voice-1",
              instructions: "",
              computer: { id: "c-1", kind: "docker" },
            }),
          },
          thread: { findFirst: vi.fn().mockResolvedValue({ id: "thread-1", botId: "bot-1" }) },
        },
      } as unknown as VoiceDeps;
      await openLiveForCall(approvalDeps, actor, {
        callId: "call-approval-1",
        botId: "bot-1",
        threadId: "thread-1",
        runTools: tools as never,
      });

      driver.emit({
        kind: "toolCall",
        call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
      });
      await vi.waitFor(() => expect(tools.scope).toHaveBeenCalledTimes(1));
      const asking = ask!({ prompt: "search the web" });
      // The ask is spoken, and the hold starts once it is audible: silence approves.
      await vi.waitFor(() => expect(session.texts.length).toBe(1));
      expect(String(session.texts[0])).toContain("search the web");
      driver.emit({ kind: "audio", pcm: new Uint8Array([1]), sampleRate: 24000 });
      vi.advanceTimersByTime(60_000);
      await expect(asking).resolves.toBe("approved");
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies the ask when the caller talks over it", async () => {
    vi.useFakeTimers();
    try {
      const driver = scriptedSession();
      const session = driver.session as unknown as Record<string, unknown>;
      session.respondToolResult = vi.fn();
      liveProvider(vi.fn().mockResolvedValue(session));
      let ask: ((request: { prompt: string }) => Promise<"approved" | "denied">) | undefined;
      const tools = {
        declarations: vi
          .fn()
          .mockResolvedValue([{ name: "web_search", description: "", parameters: {} }]),
        scope: vi
          .fn()
          .mockImplementation(
            async (input: {
              approval: (request: { prompt: string }) => Promise<"approved" | "denied">;
            }) => {
              ask = input.approval;
              return { runId: "run-1", applyTool: vi.fn(), finish: vi.fn() };
            },
          ),
        cancel: vi.fn(),
      };
      await openLiveForCall(ownedBotDeps(), actor, {
        callId: "call-approval-2",
        botId: "bot-1",
        threadId: "thread-1",
        runTools: tools as never,
      });

      driver.emit({
        kind: "toolCall",
        call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
      });
      await vi.waitFor(() => expect(tools.scope).toHaveBeenCalledTimes(1));
      const asking = ask!({ prompt: "search the web" });
      // The caller barges in over the ask: that cancels it, and nothing runs.
      driver.emit({ kind: "interrupted" });
      await expect(asking).resolves.toBe("denied");
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies the ask when the call ends before the window closes", async () => {
    vi.useFakeTimers();
    try {
      const driver = scriptedSession();
      const session = driver.session as unknown as Record<string, unknown>;
      session.respondToolResult = vi.fn();
      liveProvider(vi.fn().mockResolvedValue(session));
      let ask: ((request: { prompt: string }) => Promise<"approved" | "denied">) | undefined;
      const tools = {
        declarations: vi
          .fn()
          .mockResolvedValue([{ name: "web_search", description: "", parameters: {} }]),
        scope: vi
          .fn()
          .mockImplementation(
            async (input: {
              approval: (request: { prompt: string }) => Promise<"approved" | "denied">;
            }) => {
              ask = input.approval;
              return { runId: "run-1", applyTool: vi.fn(), finish: vi.fn() };
            },
          ),
        cancel: vi.fn(),
      };
      await openLiveForCall(ownedBotDeps(), actor, {
        callId: "call-approval-3",
        botId: "bot-1",
        threadId: "thread-1",
        runTools: tools as never,
      });

      driver.emit({
        kind: "toolCall",
        call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
      });
      await vi.waitFor(() => expect(tools.scope).toHaveBeenCalledTimes(1));
      const asking = ask!({ prompt: "search the web" });
      closeLiveForCall("call-approval-3");
      await expect(asking).resolves.toBe("denied");
    } finally {
      vi.useRealTimers();
    }
  });
});
