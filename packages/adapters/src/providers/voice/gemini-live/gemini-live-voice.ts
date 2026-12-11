import type {
  AdapterContext,
  AdapterDescriptor,
  LiveToolCall,
  LiveVoiceAudioFrame,
  LiveVoiceEvent,
  LiveVoiceRequest,
  LiveVoiceSession,
  SpeechClip,
  VoiceCapabilities,
  VoiceInfo,
  VoiceModelInfo,
  VoiceProvider,
  VoiceSynthesizeRequest,
  VoiceVerifyResult,
} from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import WebSocket from "ws";
import { parsePcmContentType, pcmToWav } from "../../../voice/pcm-wav.js";
import type { VoiceProviderDefinition } from "../../../voice/voice-provider-descriptor.js";

export const GEMINI_LIVE_PROVIDER_ID = "gemini-live";

const DEFAULT_LIVE_MODEL = "gemini-4-live";
const LIVE_MODELS: VoiceModelInfo[] = [
  { id: DEFAULT_LIVE_MODEL, label: "Gemini 4 Live" },
  { id: "gemini-3.8-live", label: "Gemini 3.8 Live" },
  { id: "gemini-3.8-live-extended-thinking", label: "Gemini 3.8 Live Extended Thinking" },
  { id: "gemini-3.1-flash-live-preview", label: "Gemini 3.1 Flash Live" },
  {
    id: "gemini-2.5-flash-native-audio-preview-12-2025",
    label: "Gemini 2.5 Flash Native Audio Dialog",
  },
];
const LIVE_VOICES: VoiceInfo[] = [
  { id: "Aoede", label: "Aoede" },
  { id: "Charon", label: "Charon" },
  { id: "Fenrir", label: "Fenrir" },
  { id: "Kore", label: "Kore" },
  { id: "Leda", label: "Leda" },
  { id: "Orion", label: "Orion" },
  { id: "Orus", label: "Orus" },
  { id: "Puck", label: "Puck" },
  { id: "Zephyr", label: "Zephyr" },
];

const LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const MODELS_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const INPUT_SAMPLE_RATE = 16000;
const OPEN_TIMEOUT_MS = 15_000;

type Socket = WebSocket;
type SocketFactory = (url: string) => Socket;

/** One live session: microphone frames up, model audio and transcripts back, until closed. */
export class GeminiLiveSession implements LiveVoiceSession {
  private socket?: Socket;
  private readonly pending: LiveVoiceEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private finished = false;
  /** Calls already delivered upstream: Gemini Live delivers some calls twice. */
  private readonly seenCalls = new Set<string>();
  /** Calls the caller barged in on, which must not be answered back upstream. */
  private readonly cancelledCalls = new Set<string>();
  /** Resolves once the provider confirms the setup frame. */
  private setupResolve: (() => void) | undefined;
  /** True once the provider confirmed this session's setup. */
  private confirmed = false;

  constructor(
    private readonly request: LiveVoiceRequest,
    private readonly socketFactory: SocketFactory = (url) => new WebSocket(url) as Socket,
  ) {}

  async open(): Promise<void> {
    const preflight = await fetch(`${MODELS_URL}?key=${encodeURIComponent(this.request.apiKey)}`, {
      signal: this.request.signal,
    });
    if (!preflight.ok) {
      throw new Error("Google rejected the API key. Check the Gemini API key in Voice settings.");
    }
    const socket = this.socketFactory(
      `${LIVE_WS_URL}?key=${encodeURIComponent(this.request.apiKey)}`,
    );
    this.socket = socket;
    const log = getLogger();
    socket.on("message", (data: WebSocket.RawData) => this.handleMessage(data));
    socket.on("error", (error: Error) => {
      log.warn("gemini live socket error", { error, model: this.request.model });
      this.finish({ reason: "The voice connection failed." });
    });
    socket.on("close", (code, reason?: WebSocket.RawData) => {
      log.warn("gemini live socket closed", {
        code,
        reason: reason?.toString(),
        model: this.request.model,
        confirmed: this.confirmed,
      });
      this.finish({});
    });
    this.request.signal?.addEventListener("abort", () => this.close(), { once: true });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("The voice session did not connect in time.")),
        OPEN_TIMEOUT_MS,
      );
      let setupDone: (() => void) | undefined;
      const setupTimer = setTimeout(() => {
        // The provider never confirmed the setup, so this session cannot carry a call.
        log.warn("gemini live setup never confirmed", {
          model: this.request.model,
          voiceId: this.request.voiceId,
          timeoutMs: OPEN_TIMEOUT_MS,
        });
        this.close();
        reject(new Error("The voice provider did not confirm the session in time."));
      }, OPEN_TIMEOUT_MS);
      socket.on("open", () => {
        clearTimeout(timer);
        const generationConfig: Record<string, unknown> = {
          responseModalities: ["AUDIO"],
          speechConfig: {
            voiceConfig: { prebuiltVoiceConfig: { voiceName: this.request.voiceId } },
          },
        };
        if (this.request.model?.includes("extended-thinking")) {
          generationConfig.thinkingConfig = { thinkingLevel: "MEDIUM" };
        }
        socket.send(
          JSON.stringify({
            setup: {
              model: `models/${this.request.model || DEFAULT_LIVE_MODEL}`,
              generationConfig,
              // Turn-taking on a short silence, and new speech interrupting playback: the
              // provider defaults leave both to chance, which reads as seconds of lag and
              // a caller talking over a reply that never stops.
              realtimeInputConfig: {
                automaticActivityDetection: {
                  disabled: false,
                  startOfSpeechSensitivity: "START_SENSITIVITY_HIGH",
                  prefixPaddingMs: 100,
                  endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
                  silenceDurationMs: 600,
                },
                activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
              },
              ...(this.request.tools?.length
                ? {
                    tools: [
                      {
                        functionDeclarations: this.request.tools.map((tool) => ({
                          name: tool.name,
                          description: tool.description,
                          // The Schema subset takes a plain parameters object; anything with
                          // JSON-Schema-only keywords belongs in parametersJsonSchema, and the
                          // two are mutually exclusive, so each tool uses the one it fits.
                          ...(hasJsonSchemaKeywords(tool.parameters)
                            ? { parametersJsonSchema: tool.parameters }
                            : { parameters: tool.parameters }),
                        })),
                      },
                    ],
                  }
                : {}),
              ...(this.request.systemInstruction
                ? { systemInstruction: { parts: [{ text: this.request.systemInstruction }] } }
                : {}),
              // Without these the provider sends no transcripts at all, and the session
              // would be audio with nothing to persist or show the caller.
              inputAudioTranscription: {},
              outputAudioTranscription: {},
            },
          }),
        );
        // Nothing else may be sent until the provider confirms the setup: it aborts the
        // connection otherwise. The timeout bounds it, so a provider that never confirms
        // still yields a usable session rather than a hung open.
        setupDone = () => {
          clearTimeout(setupTimer);
          resolve();
        };
        this.setupResolve = setupDone;
      });
      socket.on("error", (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  sendAudio(frame: LiveVoiceAudioFrame): void {
    if (frame.sampleRate !== INPUT_SAMPLE_RATE) {
      throw new Error("Live microphone audio must be 16 kHz mono PCM16.");
    }
    this.send({
      realtimeInput: {
        audio: {
          data: Buffer.from(frame.pcm).toString("base64"),
          mimeType: `audio/pcm;rate=${frame.sampleRate}`,
        },
      },
    });
  }

  sendText(text: string): void {
    this.send({ realtimeInput: { text } });
  }

  endTurn(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  respondToolResult(call: LiveToolCall, result: string): void {
    // The caller barged in on this call: the provider already discarded it, and answering
    // it would let the model act on a result nobody is waiting for.
    if (this.cancelledCalls.has(call.id)) return;
    this.send({
      toolResponse: {
        functionResponses: [
          {
            id: call.id,
            name: call.name,
            response: this.toolResponse(result),
          },
        ],
      },
    });
  }

  /**
   * The tool's result as the object it is, not a JSON string under one key: a structured
   * payload is what the provider reads as a settled answer, and an opaque string reads as
   * ambiguous and makes it retry.
   */
  private toolResponse(result: string): Record<string, unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(result);
    } catch {
      return { status: "ok", result };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return { status: "ok", result };
    const object = parsed as Record<string, unknown>;
    return {
      ...object,
      status: typeof object.error === "string" ? "error" : "ok",
    };
  }

  interrupt(): void {
    // The provider detects barge-in itself and reports it as an "interrupted" event.
  }

  close(): void {
    this.socket?.close();
    this.finish({});
  }

  async *events(): AsyncGenerator<LiveVoiceEvent, void, undefined> {
    while (true) {
      const next = this.pending.shift();
      if (next) {
        yield next;
        if (next.kind === "closed") return;
        continue;
      }
      if (this.finished) return;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  private send(message: unknown): void {
    if (this.finished) return;
    this.socket?.send(JSON.stringify(message));
  }

  private emit(event: LiveVoiceEvent): void {
    this.pending.push(event);
    this.waiters.splice(0).forEach((wake) => {
      wake();
    });
  }

  private finish(event: { reason?: string }): void {
    if (this.finished) return;
    this.finished = true;
    this.emit({ kind: "closed", reason: event.reason });
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: unknown;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    const frame = message as {
      goAway?: unknown;
      setupComplete?: unknown;
      toolCallCancellation?: { ids?: unknown[] };
      toolCall?: { functionCalls?: unknown[] };
      serverContent?: {
        modelTurn?: {
          parts?: Array<{
            inlineData?: { data?: string; mimeType?: string; mime_type?: string };
            inline_data?: { data?: string; mimeType?: string; mime_type?: string };
            functionCall?: unknown;
          }>;
        };
        inputTranscript?: unknown;
        outputTranscript?: unknown;
        inputTranscription?: unknown;
        outputTranscription?: unknown;
        interrupted?: boolean;
        turnComplete?: boolean;
      };
    };
    if (frame.goAway) this.emit({ kind: "closing" });
    // The provider confirms the setup before anything else may be sent.
    if (frame.setupComplete) {
      this.confirmed = true;
      this.setupResolve?.();
      this.setupResolve = undefined;
    }
    // A call the caller interrupted is discarded upstream, so answering it would be wrong.
    for (const id of frame.toolCallCancellation?.ids ?? []) {
      if (typeof id === "string" && id) this.cancelledCalls.add(id);
    }
    // The documented tool-call channel is the top-level `toolCall` frame. A call can also
    // arrive inside a model turn's parts, and a call the provider repeats is dropped here
    // because the answer is matched by id and running it twice is a correctness bug.
    for (const call of [
      ...(frame.toolCall?.functionCalls ?? []),
      ...(frame.serverContent?.modelTurn?.parts ?? [])
        .map((part) => part.functionCall)
        .filter(Boolean),
    ])
      this.emitToolCall(call);
    const content = frame.serverContent;
    if (!content) return;
    for (const part of content.modelTurn?.parts ?? []) {
      const inline = part.inlineData ?? part.inline_data;
      if (inline?.data && /audio\//.test(inline.mimeType ?? inline.mime_type ?? "")) {
        this.emit({
          kind: "audio",
          pcm: new Uint8Array(Buffer.from(inline.data, "base64")),
          sampleRate:
            parsePcmContentType(inline.mimeType ?? inline.mime_type ?? "")?.sampleRate ?? 24000,
        });
      }
    }
    // The wire names these inputTranscription / outputTranscription; the -Transcript
    // spellings are read too, so a provider that differs still delivers them.
    const inputTranscript = content.inputTranscription ?? content.inputTranscript;
    if (inputTranscript) {
      this.emit({ kind: "inputTranscript", text: transcriptText(inputTranscript) });
    }
    const outputTranscript = content.outputTranscription ?? content.outputTranscript;
    if (outputTranscript) {
      this.emit({ kind: "outputTranscript", text: transcriptText(outputTranscript) });
    }
    if (content.interrupted) this.emit({ kind: "interrupted" });
    if (content.turnComplete) this.emit({ kind: "turnComplete" });
  }

  /** One function call the session asked for, unless this session already delivered it. */
  private emitToolCall(call: unknown): void {
    if (!call || typeof call !== "object") return;
    const parsed = call as { id?: unknown; name?: unknown; args?: unknown };
    const name = typeof parsed.name === "string" ? parsed.name : undefined;
    if (!name) return;
    // The response is matched by id when the provider sends one; without one, the call is
    // keyed by what it is, so a repeat is still dropped and it is still answered.
    const id =
      typeof parsed.id === "string" && parsed.id ? parsed.id : `${name}:${stableJson(parsed.args)}`;
    if (this.seenCalls.has(id)) return;
    this.seenCalls.add(id);
    this.emit({
      kind: "toolCall",
      call: { id, name, arguments: toolArguments(parsed.args) } satisfies LiveToolCall,
    });
  }
}

/** The call's arguments, or an empty object when the provider sent none or an unusable shape. */
/** Keywords that only a full JSON Schema has, which the Schema subset does not accept. */
const JSON_SCHEMA_KEYWORDS = [
  "$schema",
  "$id",
  "$ref",
  "additionalProperties",
  "patternProperties",
  "propertyNames",
  "unevaluatedProperties",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "prefixItems",
  "contains",
  "minContains",
  "maxContains",
];

function hasJsonSchemaKeywords(schema: unknown): boolean {
  if (typeof schema !== "object" || schema === null) return false;
  if (Array.isArray(schema)) return schema.some(hasJsonSchemaKeywords);
  const record = schema as Record<string, unknown>;
  return (
    JSON_SCHEMA_KEYWORDS.some((keyword) => keyword in record) ||
    Object.values(record).some(hasJsonSchemaKeywords)
  );
}

/** A stable key for a call the provider sent without an id, so a repeat is recognized. */
function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function toolArguments(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function transcriptText(transcript: unknown): string {
  if (typeof transcript === "string") return transcript;
  return (transcript as { text?: string })?.text ?? "";
}

export class GeminiLiveVoiceProvider implements VoiceProvider {
  constructor(private readonly socketFactory?: SocketFactory) {}

  describe(): AdapterDescriptor<VoiceCapabilities> {
    return {
      id: GEMINI_LIVE_PROVIDER_ID,
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { catalog: true, synthesize: true, transcribe: false, live: true },
    };
  }

  async verify(apiKey: string, context: AdapterContext): Promise<VoiceVerifyResult> {
    const response = await fetch(`${MODELS_URL}?key=${encodeURIComponent(apiKey)}`, {
      signal: context.signal,
    });
    if (response.ok) return { ok: true };
    return {
      ok: false,
      message: "Google rejected the API key. Check the Gemini API key in Voice settings.",
    };
  }

  listVoices(_apiKey: string, _context: AdapterContext): Promise<VoiceInfo[]> {
    return Promise.resolve(LIVE_VOICES);
  }

  listModels(_apiKey: string, _context: AdapterContext): Promise<VoiceModelInfo[]> {
    return Promise.resolve(LIVE_MODELS);
  }

  /** A one-shot session: send one text turn and collect its spoken reply as a WAV clip. */
  async synthesize(request: VoiceSynthesizeRequest, _context: AdapterContext): Promise<SpeechClip> {
    const session = new GeminiLiveSession(
      { apiKey: request.apiKey, voiceId: request.voiceId, model: request.model },
      this.socketFactory,
    );
    await session.open();
    const chunks: Uint8Array[] = [];
    let sampleRate = 24000;
    const closed = session.events();
    session.sendText(request.text);
    session.endTurn();
    try {
      for await (const event of closed) {
        if (event.kind === "audio") {
          chunks.push(event.pcm);
          sampleRate = event.sampleRate;
        }
        if (event.kind === "turnComplete") break;
      }
    } finally {
      session.close();
    }
    if (chunks.length === 0) throw new Error("The voice session returned no audio.");
    const pcm = Buffer.concat(chunks);
    return {
      bytes: pcmToWav(pcm, { sampleRate, channels: 1 }),
      mimeType: "audio/wav",
    };
  }

  async openLive(request: LiveVoiceRequest, _context: AdapterContext): Promise<LiveVoiceSession> {
    const session = new GeminiLiveSession(request, this.socketFactory);
    await session.open();
    return session;
  }
}

export const geminiLiveVoice: VoiceProviderDefinition = {
  catalog: {
    name: "Gemini Live",
    description: "Real-time two-way voice calls with Google's Gemini Live API.",
    transcribe: false,
    speechModel: true,
    speechModels: true,
    live: true,
  },
  create: () => new GeminiLiveVoiceProvider(),
};
