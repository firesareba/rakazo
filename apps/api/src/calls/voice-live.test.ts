import type { LiveVoiceSession } from "@rakazo/adapter-kit";
import * as adapters from "@rakazo/adapters";
import type { WSContext } from "hono/ws";
import type { WebSocketLike } from "@hono/node-server";
import type { Actor } from "@rakazo/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceDeps } from "./voice.js";
import { relay, startLiveVoiceSession } from "./voice-live.js";

const actor = { userId: "user-1", spaceId: "space-1" } as Actor;

afterEach(() => {
  vi.restoreAllMocks();
});

/** A credential whose provider is whatever the test's provider stub reports. */
function deps(overrides: { bot?: unknown; preference?: unknown } = {}): VoiceDeps {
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

function liveProvider(session: Partial<LiveVoiceSession> = {}) {
  const openLive = vi.fn().mockResolvedValue(session);
  vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
    describe: () => ({ capabilities: { live: true } }),
    openLive,
  } as never);
  return openLive;
}

describe("startLiveVoiceSession", () => {
  it("opens a live session from the caller's voice connection", async () => {
    const session = {} as LiveVoiceSession;
    const openLive = liveProvider(session);
    const started = await startLiveVoiceSession(deps(), actor, {});
    expect(started).toEqual({ session, provider: "gemini-live", voiceId: "voice-1" });
    expect(openLive).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "key",
        voiceId: "voice-1",
        model: "live-model",
      }),
      expect.objectContaining({ userId: "user-1", spaceId: "space-1" }),
    );
  });

  it("starts the session from the bot's persona and voice", async () => {
    const openLive = liveProvider();
    await startLiveVoiceSession(
      deps({ bot: { voiceId: "bot-voice", instructions: "Be brief." } }),
      actor,
      { botId: "bot-1" },
    );
    expect(openLive).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceId: "bot-voice",
        systemInstruction: "Be brief.",
      }),
      expect.objectContaining({ userId: "user-1", spaceId: "space-1" }),
    );
  });

  it("refuses a provider that does not hold live sessions", async () => {
    const openLive = vi.fn();
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
      describe: () => ({ capabilities: { synthesize: true, live: false } }),
      openLive,
    } as never);
    await expect(startLiveVoiceSession(deps(), actor, {})).resolves.toEqual({
      refusal: "This voice provider does not hold live voice sessions.",
    });
    expect(openLive).not.toHaveBeenCalled();
  });

  it("refuses with the configured reason when no voice is set up", async () => {
    const openLive = liveProvider();
    await expect(startLiveVoiceSession(deps({ preference: null }), actor, {})).resolves.toEqual({
      refusal: expect.stringMatching(/voice provider key|pick a voice/i),
    });
    expect(openLive).not.toHaveBeenCalled();
  });

  it("reports the error the provider refused with", async () => {
    liveProvider();
    vi.spyOn(adapters, "createVoiceProvider").mockReturnValue({
      describe: () => ({ capabilities: { live: true } }),
      openLive: vi.fn().mockRejectedValue(new Error("The voice session did not connect in time.")),
    } as never);
    await expect(startLiveVoiceSession(deps(), actor, {})).resolves.toEqual({
      refusal: "The voice session did not connect in time.",
    });
  });
});

function stubSession() {
  const session = {
    frames: [] as Uint8Array[],
    texts: [] as string[],
    endTurns: 0,
    interrupts: 0,
    closed: 0,
    events: undefined as unknown,
    sendAudio: vi.fn((frame: { pcm: Uint8Array; sampleRate: number }) =>
      session.frames.push(frame.pcm),
    ),
    sendText: vi.fn((text: string) => session.texts.push(text)),
    endTurn: vi.fn(() => session.endTurns++),
    interrupt: vi.fn(() => session.interrupts++),
    close: vi.fn(() => session.closed++),
  };
  return session;
}

describe("relay", () => {
  it("announces the call and streams audio up and transcripts back", async () => {
    async function* events() {
      yield { kind: "audio" as const, pcm: new Uint8Array([9, 9]), sampleRate: 24000 };
      yield { kind: "outputTranscript" as const, text: "hello there" };
      yield { kind: "interrupted" as const };
      yield { kind: "closed" as const };
    }
    const session = stubSession();
    session.events = events;
    const sent: Array<string | ArrayBuffer | Uint8Array> = [];
    const ws = {
      send: (data: string | ArrayBuffer | Uint8Array<ArrayBuffer>) => {
        sent.push(data as string | Uint8Array);
      },
      close: vi.fn(),
    } as unknown as WSContext<WebSocketLike>;
    const actions = relay(session as unknown as LiveVoiceSession, "gemini-live", "voice-1");
    actions.onOpen?.({} as Event, ws);
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(3));

    expect(JSON.parse(String(sent[0]))).toEqual({
      type: "ready",
      provider: "gemini-live",
      voiceId: "voice-1",
    });
    expect(sent[1]).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(String(sent[2]))).toEqual({ type: "outputTranscript", text: "hello there" });
    expect(JSON.parse(String(sent[3]))).toEqual({ type: "interrupted" });
  });

  it("sends microphone frames at the live rate and closes the session on hang-up", () => {
    const session = stubSession();
    const ws = { send: vi.fn(), close: vi.fn() } as unknown as WSContext<WebSocketLike>;
    const actions = relay(session as unknown as LiveVoiceSession, "gemini-live", "voice-1");
    actions.onMessage?.({ data: new Uint8Array([1, 2, 3]) } as MessageEvent, ws);
    expect(session.frames).toHaveLength(1);
    expect(session.sendAudio).toHaveBeenCalledWith({
      pcm: new Uint8Array([1, 2, 3]),
      sampleRate: 16000,
    });
    const frame = (data: unknown) =>
      actions.onMessage?.({ data } as MessageEvent, ws);
    frame(JSON.stringify({ type: "text", text: "ping" }));
    frame(JSON.stringify({ type: "endTurn" }));
    frame(JSON.stringify({ type: "interrupt" }));
    frame(JSON.stringify({ type: "nonsense" }));
    frame(42);
    expect(session.texts).toEqual(["ping"]);
    expect(session.endTurns).toBe(1);
    expect(session.interrupts).toBe(1);
    actions.onClose?.({} as CloseEvent, ws);
    expect(session.closed).toBe(1);
  });
});