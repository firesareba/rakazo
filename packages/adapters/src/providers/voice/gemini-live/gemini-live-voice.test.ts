import { EventEmitter } from "node:events";
import type { AdapterContext, LiveToolDeclaration } from "@rakazo/adapter-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeminiLiveSession, GeminiLiveVoiceProvider } from "./gemini-live-voice.js";

/** Opens itself when the session subscribes, and answers a completed turn on audioStreamEnd. */
class StubSocket extends EventEmitter {
  readonly sent: string[] = [];
  private opened = false;

  override on(event: string, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if (event === "open" && !this.opened) {
      this.opened = true;
      queueMicrotask(() => {
        this.emit("open");
        this.emit("message", JSON.stringify({ setupComplete: {} }));
      });
    }
    return this;
  }

  send(data: string): void {
    this.sent.push(data);
    const message = JSON.parse(data);
    if (message.realtimeInput?.audioStreamEnd) {
      queueMicrotask(() =>
        this.emit(
          "message",
          JSON.stringify({
            serverContent: {
              modelTurn: {
                parts: [
                  {
                    inlineData: {
                      data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                      mimeType: "audio/pcm;rate=24000",
                    },
                  },
                ],
              },
              turnComplete: true,
            },
          }),
        ),
      );
    }
  }

  close(): void {
    this.emit("close");
  }
}

function stubbedSession(tools?: LiveToolDeclaration[]) {
  const socket = new StubSocket();
  const session = new GeminiLiveSession(
    { apiKey: "k", voiceId: "Kore", ...(tools ? { tools } : {}) },
    () => socket as never,
  );
  return { session, socket };
}

beforeEach(() => {
  vi.stubGlobal("fetch", async () => Response.json({ models: [] }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GeminiLiveVoiceProvider", () => {
  it("declares the live capability and static voices", async () => {
    const provider = new GeminiLiveVoiceProvider();
    expect(provider.describe().capabilities).toEqual({
      catalog: true,
      synthesize: true,
      transcribe: false,
      live: true,
    });
    await expect(provider.listVoices("", {} as AdapterContext)).resolves.toHaveLength(9);
    await expect(provider.listModels("", {} as AdapterContext)).resolves.toHaveLength(5);
  });

  it("sends a setup frame with the selected voice and model on open", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    const setup = JSON.parse(socket.sent[0]!).setup;
    expect(setup.model).toBe("models/gemini-4-live");
    expect(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe(
      "Kore",
    );
    expect(setup.generationConfig.responseModalities).toEqual(["AUDIO"]);
    expect(setup.inputAudioTranscription).toEqual({});
    expect(setup.outputAudioTranscription).toEqual({});
    // Turn detection is the provider's own: no realtimeInputConfig override is sent.
    expect(setup.realtimeInputConfig).toBeUndefined();
  });

  it("maps microphone frames and server content into session events", async () => {
    const { session, socket } = stubbedSession();
    await session.open();

    session.sendAudio({ pcm: new Uint8Array([1, 2, 3, 4]), sampleRate: 16000 });
    const sent = JSON.parse(socket.sent[1]!);
    expect(sent.realtimeInput.audio).toEqual({
      data: Buffer.from([1, 2, 3, 4]).toString("base64"),
      mimeType: "audio/pcm;rate=16000",
    });
    const events = session.events();
    socket.emit(
      "message",
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [
              {
                inlineData: {
                  data: Buffer.from([5, 6, 7, 8]).toString("base64"),
                  mimeType: "audio/pcm;rate=24000",
                },
              },
            ],
          },
          outputTranscription: { text: "hello there" },
          interrupted: true,
          turnComplete: true,
        },
      }),
    );
    const audio = (await events.next()).value;
    expect(audio).toMatchObject({ kind: "audio", sampleRate: 24000 });
    expect((await events.next()).value).toEqual({ kind: "outputTranscript", text: "hello there" });
    expect((await events.next()).value).toEqual({ kind: "interrupted" });
    expect((await events.next()).value).toEqual({ kind: "turnComplete" });

    socket.close();
    expect((await events.next()).value).toMatchObject({ kind: "closed" });
    expect((await events.next()).done).toBe(true);
  });

  it("appends context without starting a turn", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    session.sendContext?.("[Forge]: The bridge is ready.", "model");
    expect(JSON.parse(socket.sent[1]!)).toEqual({
      clientContent: {
        turns: [{ role: "model", parts: [{ text: "[Forge]: The bridge is ready." }] }],
        turnComplete: false,
      },
    });
  });

  it("sends an audioStreamEnd frame when the turn ends", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    session.endTurn();
    expect(JSON.parse(socket.sent[1]!)).toEqual({ realtimeInput: { audioStreamEnd: true } });
  });

  it("rejects the session when the key is refused", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: {} }, { status: 401 }));
    const { session } = stubbedSession();
    await expect(session.open()).rejects.toThrow("rejected the API key");
  });

  it("reports goAway as closing before the session ends", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    const events = session.events();
    socket.emit("message", JSON.stringify({ goAway: { timeLeft: "60s" } }));
    expect((await events.next()).value).toEqual({ kind: "closing" });
  });

  it("collects a spoken reply as a playable WAV clip", async () => {
    const socket = new StubSocket();
    const provider = new GeminiLiveVoiceProvider(() => socket as never);
    const speech = await provider.synthesize(
      { text: "Hi", voiceId: "Kore", apiKey: "k" },
      {} as AdapterContext,
    );
    expect(speech.mimeType).toBe("audio/wav");
    expect(new TextDecoder().decode(speech.bytes.subarray(0, 4))).toBe("RIFF");
    expect(speech.bytes.byteLength).toBe(48);
  });

  it("declares its tools to the session in the setup frame", async () => {
    const { session, socket } = stubbedSession([
      { name: "web_search", description: "Search the web", parameters: { type: "object" } },
    ]);
    await session.open();
    const setup = JSON.parse(socket.sent[0]!).setup;
    expect(setup.tools).toEqual([
      {
        functionDeclarations: [
          { name: "web_search", description: "Search the web", parameters: { type: "object" } },
        ],
      },
    ]);
  });

  it("declares a JSON Schema in the field the Schema subset does not take", async () => {
    const { session, socket } = stubbedSession([
      {
        name: "search",
        description: "Search",
        parameters: {
          type: "object",
          properties: { q: { anyOf: [{ type: "string" }, { type: "number" }] } },
        },
      },
    ]);
    await session.open();
    const setup = JSON.parse(socket.sent[0]!).setup;
    expect(setup.tools[0].functionDeclarations[0]).toEqual({
      name: "search",
      description: "Search",
      parametersJsonSchema: {
        type: "object",
        properties: { q: { anyOf: [{ type: "string" }, { type: "number" }] } },
      },
    });
  });

  it("emits a tool call the session asked for", async () => {
    const { session, socket } = stubbedSession();
    await session.open();

    const events = session.events();
    socket.emit(
      "message",
      JSON.stringify({
        toolCall: {
          functionCalls: [{ id: "call-1", name: "web_search", args: { query: "weather" } }],
        },
      }),
    );

    expect((await events.next()).value).toEqual({
      kind: "toolCall",
      call: { id: "call-1", name: "web_search", arguments: { query: "weather" } },
    });
  });

  it("delivers a tool call once, from either channel the provider repeats it on", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    const events = session.events();
    const frame = JSON.stringify({
      toolCall: {
        functionCalls: [{ id: "call-1", name: "web_search", args: { query: "weather" } }],
      },
    });
    socket.emit("message", frame);
    // The same call again on the top-level frame and inside a model turn: one delivery only.
    socket.emit("message", frame);
    socket.emit(
      "message",
      JSON.stringify({
        serverContent: {
          modelTurn: {
            parts: [{ functionCall: { id: "call-1", name: "web_search", args: {} } }],
          },
        },
      }),
    );

    expect((await events.next()).value).toMatchObject({ kind: "toolCall" });
    socket.emit("message", JSON.stringify({ goAway: {} }));
    expect((await events.next()).value).toEqual({ kind: "closing" });
  });

  it("answers a tool call with the frame the provider matches by id", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    session.respondToolResult(
      { id: "call-1", name: "web_search", arguments: {} },
      JSON.stringify({ results: ["an answer"] }),
    );
    expect(JSON.parse(socket.sent[1]!)).toEqual({
      toolResponse: {
        functionResponses: [
          { id: "call-1", name: "web_search", response: { results: ["an answer"], status: "ok" } },
        ],
      },
    });
  });

  it("answers a tool call sent without an id, keyed by what it is", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    const events = session.events();
    socket.emit(
      "message",
      JSON.stringify({
        toolCall: { functionCalls: [{ name: "web_search", args: { query: "weather" } }] },
      }),
    );
    socket.emit(
      "message",
      JSON.stringify({
        toolCall: { functionCalls: [{ name: "web_search", args: { query: "weather" } }] },
      }),
    );
    socket.emit("message", JSON.stringify({ goAway: {} }));
    expect((await events.next()).value).toEqual({
      kind: "toolCall",
      call: {
        id: 'web_search:{"query":"weather"}',
        name: "web_search",
        arguments: { query: "weather" },
      },
    });
    // The repeat is dropped, so it is answered once.
    expect((await events.next()).value).toEqual({ kind: "closing" });
  });

  it("does not answer a tool call the caller interrupted", async () => {
    const { session, socket } = stubbedSession();
    await session.open();
    socket.emit(
      "message",
      JSON.stringify({
        toolCall: {
          functionCalls: [{ id: "call-1", name: "web_search", args: { query: "weather" } }],
        },
      }),
    );
    // The caller talked over it: the provider discards the call and names the ids.
    socket.emit("message", JSON.stringify({ toolCallCancellation: { ids: ["call-1"] } }));
    session.respondToolResult(
      { id: "call-1", name: "web_search", arguments: {} },
      JSON.stringify({ results: ["an answer"] }),
    );
    expect(socket.sent).toHaveLength(1);
  });
});
