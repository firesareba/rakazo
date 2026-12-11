import { bestEffort } from "@rakazo/logging/best-effort";

/**
 * One live voice call in the browser: microphone audio up at the provider's live rate,
 * spoken audio back, with barge-in. The provider key stays on the server: the socket is
 * the only thing the browser opens.
 */

/** The rate the server relays to the provider; the browser resamples down to it. */
const LIVE_INPUT_RATE = 16000;
/** The rate the provider speaks at; chunks are decoded and played back. */
const LIVE_OUTPUT_SAMPLE_RATE = 24000;

export type LiveTranscript = { side: "user" | "model"; text: string; botId?: string };

export interface LiveCallHandlers {
  onReady?(provider: string, voiceId: string): void;
  onTranscript?(entry: LiveTranscript): void;
  onTurnComplete?(): void;
  onInterrupted?(): void;
  onClosed?(reason?: string): void;
  onError?(message: string): void;
}

export interface LiveCall {
  /** A chunk of microphone audio, 16 kHz mono PCM16, typically 20-64 ms at a time. */
  sendAudio(pcm: Uint8Array): void;
  endTurn(): void;
  interrupt(): void;
  close(): void;
}

export function liveCallWithAudio(
  input: { callId?: string; botId?: string; voiceId?: string },
  handlers: LiveCallHandlers,
  player: LiveAudioPlayer,
): LiveCall {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const params = new URLSearchParams();
  if (input.callId) params.set("callId", input.callId);
  if (input.botId) params.set("botId", input.botId);
  if (input.voiceId) params.set("voiceId", input.voiceId);
  const url = `${protocol}//${location.host}/api/voice/live?${params}`;

  /** A dropped socket is retried a bounded number of times before the call is declared lost. */
  const MAX_SOCKET_RETRIES = 3;
  const SOCKET_RETRY_MS = 500;
  let socket: WebSocket;
  let retries = 0;
  /** The caller hung up or the server ended the session: no further reconnecting. */
  let terminal = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    socket.onopen = () => {
      retries = 0;
    };
    socket.onmessage = (event: MessageEvent) => {
      if (typeof event.data === "string") {
        try {
          const frame = JSON.parse(event.data) as Record<string, unknown>;
          if (frame.type === "closed") terminal = true;
          handleFrame(frame, handlers, player);
        } catch {
          handlers.onError?.("The voice connection sent an invalid frame.");
        }
        return;
      }
      player.push(new Uint8Array(event.data as ArrayBuffer));
    };
    // The error event always precedes close, and close decides between reconnecting and
    // reporting the loss, so nothing is reported here.
    socket.onclose = () => {
      if (terminal) return;
      if (retries >= MAX_SOCKET_RETRIES) {
        terminal = true;
        handlers.onClosed?.("The voice connection was lost.");
        return;
      }
      retries += 1;
      retryTimer = setTimeout(connect, SOCKET_RETRY_MS);
    };
  };
  connect();

  return {
    sendAudio(pcm) {
      if (socket.readyState !== WebSocket.OPEN) return;
      // A copy on its own buffer: the socket sends one contiguous ArrayBuffer.
      const frame = new Uint8Array(pcm.byteLength);
      frame.set(pcm);
      socket.send(frame.buffer as ArrayBuffer);
    },
    endTurn() {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "endTurn" }));
    },
    interrupt() {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "interrupt" }));
      player.flush();
    },
    close() {
      terminal = true;
      clearTimeout(retryTimer);
      player.close();
      socket.close(1000);
    },
  };
}

function handleFrame(
  frame: Record<string, unknown>,
  handlers: LiveCallHandlers,
  player?: LiveAudioPlayer,
): void {
  const botId = typeof frame.botId === "string" ? frame.botId : undefined;
  switch (frame.type) {
    case "ready":
      handlers.onReady?.(String(frame.provider), String(frame.voiceId));
      break;
    case "audio":
      // A group call's audio arrives tagged and encoded, one timeline per bot.
      if (player && typeof frame.data === "string") {
        player.push(pcmFromBase64(frame.data), botId ?? "");
      }
      break;
    case "inputTranscript":
      handlers.onTranscript?.({ side: "user", text: String(frame.text), botId });
      break;
    case "outputTranscript":
      handlers.onTranscript?.({ side: "model", text: String(frame.text), botId });
      break;
    case "turnComplete":
      handlers.onTurnComplete?.();
      break;
    case "interrupted":
      handlers.onInterrupted?.();
      break;
    case "closing":
      break;
    case "closed":
      handlers.onClosed?.(typeof frame.reason === "string" ? frame.reason : undefined);
      break;
    case "error":
      handlers.onError?.(String(frame.message));
      break;
  }
}

/** Audio gathered before one decode: 120 ms at the provider's rate. Decoding every small
 * chunk through a serial chain falls behind realtime and delays playback by seconds. */
const PLAYBACK_BATCH_BYTES = 5760;

/** Plays back the provider's audio chunks without gaps, and stops on a moment's notice. */
export class LiveAudioPlayer {
  private context?: AudioContext;
  /** One playback timeline per bot, so participants can overlap without queuing behind each other. */
  private nextStarts = new Map<string, number>();
  private pending = new Map<string, Promise<void>>();
  /** Chunks received but not yet at a full batch to decode, per bot. */
  private batch = new Map<string, { chunks: Uint8Array[]; bytes: number }>();
  private sources = new Map<string, Set<AudioBufferSourceNode>>();
  private generations = new Map<string, number>();
  private closed = false;

  private audioContext(): AudioContext {
    this.context ??= new AudioContext({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
    return this.context;
  }

  push(pcm: Uint8Array, botId = ""): void {
    if (this.closed) return;
    const generation = this.generations.get(botId) ?? 0;
    const pending = this.batch.get(botId) ?? { chunks: [], bytes: 0 };
    pending.chunks.push(pcm);
    pending.bytes += pcm.byteLength;
    this.batch.set(botId, pending);
    if (pending.bytes < PLAYBACK_BATCH_BYTES) return;
    this.batch.delete(botId);
    const merged = new Uint8Array(pending.bytes);
    let offset = 0;
    for (const chunk of pending.chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const previous = this.pending.get(botId) ?? Promise.resolve();
    const next = bestEffort(
      "decode live call audio",
      previous.then(() => this.play(merged, botId, generation)),
    );
    this.pending.set(botId, next);
  }

  private async play(pcm: Uint8Array, botId: string, generation: number): Promise<void> {
    const context = this.audioContext();
    const wav = pcmToWavBytes(pcm);
    const buffer = await context.decodeAudioData(wav.buffer as ArrayBuffer);
    if (this.closed || (this.generations.get(botId) ?? 0) !== generation) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const at = Math.max(context.currentTime, this.nextStarts.get(botId) ?? 0);
    const sources = this.sources.get(botId) ?? new Set<AudioBufferSourceNode>();
    sources.add(source);
    this.sources.set(botId, sources);
    source.onended = () => {
      sources.delete(source);
      if (!sources.size) this.sources.delete(botId);
    };
    source.start(at);
    this.nextStarts.set(botId, at + buffer.duration);
  }

  /** Whether bot audio is sounding or already scheduled to sound. */
  isPlaying(): boolean {
    if (this.sources.size) return true;
    if (!this.context) return false;
    const now = this.context.currentTime;
    for (const next of this.nextStarts.values()) {
      if (next > now) return true;
    }
    return false;
  }

  /** Stops current and queued audio; late decodes cannot start again after an interruption. */
  flush(botId?: string): void {
    const stop = (id: string) => {
      this.nextStarts.delete(id);
      this.batch.delete(id);
      this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
      for (const source of this.sources.get(id) ?? []) source.stop();
      this.sources.delete(id);
    };
    if (botId === undefined) {
      for (const id of new Set([
        ...this.nextStarts.keys(),
        ...this.sources.keys(),
        ...this.pending.keys(),
        ...this.batch.keys(),
      ]))
        stop(id);
      this.pending.clear();
      return;
    }
    stop(botId);
    this.pending.delete(botId);
  }

  close(): void {
    this.closed = true;
    this.flush();
    void this.context?.close();
  }
}

/**
 * Barge-in from the caller's own level: sustained loud frames while bot audio is playing
 * mean the caller is talking over the reply. Fires once per utterance; the provider's own
 * interruption signal stays the primary path, this covers playback the provider missed.
 */
export class BargeInDetector {
  private loudMs = 0;
  private fired = false;

  constructor(
    private readonly threshold = 0.03,
    private readonly sustainedMs = 120,
  ) {}

  feed(pcm: Uint8Array, botPlaying: boolean): boolean {
    if (!botPlaying) {
      this.loudMs = 0;
      this.fired = false;
      return false;
    }
    const samples = Math.floor(pcm.byteLength / 2);
    if (!samples) return false;
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    let sum = 0;
    for (let i = 0; i < samples; i += 1) {
      const value = view.getInt16(i * 2, true) / 32768;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / samples);
    this.loudMs = rms >= this.threshold ? this.loudMs + samples / 16 : 0;
    if (this.loudMs >= this.sustainedMs && !this.fired) {
      this.fired = true;
      return true;
    }
    return false;
  }
}

/** A group call's tagged audio chunk, base64 on the wire. */
function pcmFromBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Raw 16-bit PCM as a playable WAV buffer, since decodeAudioData needs a container. */
function pcmToWavBytes(pcm: Uint8Array): Uint8Array {
  const header = 44;
  const wav = new Uint8Array(header + pcm.byteLength);
  const view = new DataView(wav.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) wav[offset + i] = text.charCodeAt(i);
  };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, LIVE_OUTPUT_SAMPLE_RATE, true);
  view.setUint32(28, LIVE_OUTPUT_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  wav.set(pcm, header);
  return wav;
}

/** Float32 samples as mono PCM16, clamped the same way the capture worklet clamps them. */
function pcm16FromFloat32(float: Float32Array): Uint8Array {
  const int16 = new Int16Array(float.length);
  for (let i = 0; i < float.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, float[i]!));
    int16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return new Uint8Array(int16.buffer);
}

/**
 * Captures microphone audio as 16 kHz mono PCM16 frames. Uses an AudioWorklet when the
 * browser has one and falls back to ScriptProcessor where it does not.
 */
export async function openMicrophone(onFrame: (pcm: Uint8Array) => void): Promise<{
  close(): void;
}> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  const context = new AudioContext({ sampleRate: LIVE_INPUT_RATE });
  const source = context.createMediaStreamSource(stream);
  const workletUrl = URL.createObjectURL(
    new Blob(
      [
        `class CaptureProcessor extends AudioWorkletProcessor {
          process(inputs) {
            const channel = inputs[0]?.[0];
            if (channel) this.port.postMessage(toInt16(channel));
            return true;
          }
          toInt16(float) {
            const int16 = new Int16Array(float.length);
            for (let i = 0; i < float.length; i += 1) {
              const sample = Math.max(-1, Math.min(1, float[i]));
              int16[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
            }
            return int16;
          }
        }
        registerProcessor("capture-processor", CaptureProcessor);`,
      ],
      { type: "text/javascript" },
    ),
  );
  try {
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, "capture-processor");
    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => onFrame(new Uint8Array(event.data));
    source.connect(node);
    // The node outputs silence; connecting it (not the mic source) to the destination keeps
    // the graph pulling the worklet without playing the microphone back through the speakers.
    node.connect(context.destination);
    return {
      close() {
        node.disconnect();
        source.disconnect();
        for (const track of stream.getTracks()) track.stop();
        void context.close();
      },
    };
  } catch (error) {
    try {
      // The worklet module can be refused (for example by a strict CSP) in a browser that
      // still has ScriptProcessor: capture there rather than failing the call.
      const processor = context.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (event) => {
        onFrame(pcm16FromFloat32(event.inputBuffer.getChannelData(0)));
      };
      source.connect(processor);
      // A processor only runs while connected to the destination; it outputs silence.
      processor.connect(context.destination);
      return {
        close() {
          processor.onaudioprocess = null;
          processor.disconnect();
          source.disconnect();
          for (const track of stream.getTracks()) track.stop();
          void context.close();
        },
      };
    } catch {
      source.disconnect();
      for (const track of stream.getTracks()) track.stop();
      void context.close();
      throw error;
    }
  } finally {
    URL.revokeObjectURL(workletUrl);
  }
}
