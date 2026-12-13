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

/** Playback worklet: a plain FIFO of Float32 chunks, pulled by the audio graph. */
const PLAYBACK_WORKLET = `
class RakazoPcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.offset = 0;
    this.port.onmessage = (event) => {
      if (event.data === "interrupt") {
        this.queue = [];
        this.offset = 0;
      } else if (event.data instanceof Float32Array) {
        this.queue.push(event.data);
      }
    };
  }
  process(inputs, outputs) {
    const channel = outputs[0][0];
    let index = 0;
    while (index < channel.length && this.queue.length > 0) {
      const current = this.queue[0];
      const count = Math.min(channel.length - index, current.length - this.offset);
      for (let i = 0; i < count; i++) channel[index + i] = current[this.offset + i];
      index += count;
      this.offset += count;
      if (this.offset >= current.length) {
        this.queue.shift();
        this.offset = 0;
      }
    }
    for (; index < channel.length; index++) channel[index] = 0;
    return true;
  }
}
registerProcessor("rakazo-pcm-player", RakazoPcmPlayer);
`;

interface PlaybackNode {
  post(samples: Float32Array): void;
  interrupt(): void;
  disconnect(): void;
}

/**
 * Plays the provider's PCM straight into per-bot playback queues, the way Live API
 * examples do: no decoding step serializes the chunks, so audio cannot fall seconds
 * behind the transcript it arrives with. One timeline per bot, so group participants
 * overlap without queuing behind each other.
 */
export class LiveAudioPlayer {
  private context?: AudioContext;
  private master?: GainNode;
  private nodes = new Map<string, PlaybackNode>();
  /** Chunks received before their bot's node exists, in arrival order. */
  private pending = new Map<string, Float32Array[]>();
  /** Context-clock time the queued audio for a bot runs until. */
  private queuedUntil = new Map<string, number>();
  private initialized?: Promise<void>;
  private workletReady = false;
  private closed = false;
  /** Per-bot output gains, for ducking everyone else under the bot currently heard. */
  private gains = new Map<string, GainNode>();
  private focusedBot?: string;

  private audioContext(): AudioContext {
    this.context ??= new AudioContext({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
    if (this.context.state === "suspended") void this.context.resume();
    return this.context;
  }

  push(pcm: Uint8Array, botId = ""): void {
    if (this.closed || !pcm.byteLength) return;
    const context = this.audioContext();
    const samples = new Float32Array(Math.floor(pcm.byteLength / 2));
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    for (let i = 0; i < samples.length; i += 1) {
      samples[i] = view.getInt16(i * 2, true) / 32768;
    }
    const until =
      Math.max(context.currentTime, this.queuedUntil.get(botId) ?? 0) +
      samples.length / LIVE_OUTPUT_SAMPLE_RATE;
    this.queuedUntil.set(botId, until);
    // The bot now arriving owns the floor: duck everyone else already queued.
    this.focusedBot = botId;
    for (const [id, gain] of this.gains) gain.gain.value = id === botId ? 1 : 0.25;
    const node = this.nodes.get(botId);
    if (node) {
      node.post(samples);
      return;
    }
    const pending = this.pending.get(botId) ?? [];
    pending.push(samples);
    this.pending.set(botId, pending);
    void this.init().then(() => {
      if (!this.closed && !this.nodes.has(botId) && this.pending.has(botId)) {
        this.createNode(botId);
      }
    });
  }

  private init(): Promise<void> {
    this.initialized ??= (async () => {
      const context = this.audioContext();
      this.master = context.createGain();
      this.master.connect(context.destination);
      const url = URL.createObjectURL(new Blob([PLAYBACK_WORKLET], { type: "text/javascript" }));
      try {
        await context.audioWorklet.addModule(url);
        this.workletReady = true;
      } catch {
        this.workletReady = false;
      } finally {
        URL.revokeObjectURL(url);
      }
      for (const botId of [...this.pending.keys()]) this.createNode(botId);
    })();
    return this.initialized;
  }

  private createNode(botId: string): PlaybackNode {
    const context = this.audioContext();
    const gain = context.createGain();
    gain.gain.value = this.focusedBot === undefined || this.focusedBot === botId ? 1 : 0.25;
    gain.connect(this.master!);
    this.gains.set(botId, gain);
    let node: PlaybackNode;
    if (this.workletReady) {
      const worklet = new AudioWorkletNode(context, "rakazo-pcm-player");
      worklet.connect(gain);
      node = {
        post: (samples) => worklet.port.postMessage(samples, [samples.buffer]),
        interrupt: () => worklet.port.postMessage("interrupt"),
        disconnect: () => {
          worklet.disconnect();
          gain.disconnect();
        },
      };
    } else {
      const queue: Float32Array[] = [];
      let offset = 0;
      const processor = context.createScriptProcessor(4096, 0, 1);
      processor.onaudioprocess = (event) => {
        const channel = event.outputBuffer.getChannelData(0);
        let index = 0;
        while (index < channel.length && queue.length > 0) {
          const current = queue[0]!;
          const count = Math.min(channel.length - index, current.length - offset);
          channel.set(current.subarray(offset, offset + count), index);
          index += count;
          offset += count;
          if (offset >= current.length) {
            queue.shift();
            offset = 0;
          }
        }
        for (; index < channel.length; index += 1) channel[index] = 0;
      };
      processor.connect(gain);
      node = {
        post: (samples) => queue.push(samples),
        interrupt: () => {
          queue.length = 0;
          offset = 0;
        },
        disconnect: () => {
          processor.onaudioprocess = null;
          processor.disconnect();
          gain.disconnect();
        },
      };
    }
    this.nodes.set(botId, node);
    for (const samples of this.pending.get(botId) ?? []) node.post(samples);
    this.pending.delete(botId);
    return node;
  }

  /** Whether bot audio is sounding or already queued to sound. */
  isPlaying(): boolean {
    if (!this.context) return false;
    const now = this.context.currentTime;
    for (const until of this.queuedUntil.values()) {
      if (until > now) return true;
    }
    return false;
  }

  /** Stops current and queued audio on a moment's notice. */
  flush(botId?: string): void {
    const stop = (id: string) => {
      this.pending.delete(id);
      this.queuedUntil.delete(id);
      this.nodes.get(id)?.interrupt();
    };
    if (botId === undefined) {
      for (const id of new Set([...this.pending.keys(), ...this.nodes.keys()])) stop(id);
      return;
    }
    stop(botId);
  }

  close(): void {
    this.closed = true;
    this.flush();
    for (const node of this.nodes.values()) node.disconnect();
    this.nodes.clear();
    this.master?.disconnect();
    void this.context?.close();
  }
}

/**
 * Barge-in from the caller's own level: sustained loud frames while bot audio is playing
 * mean the caller is talking over the reply. Fires once per utterance; the provider's own
 * interruption signal stays the primary path, this covers playback the provider missed.
 */
/** RMS level of a PCM16 frame, 0 for silence. */
function pcmRms(pcm: Uint8Array): number {
  const samples = Math.floor(pcm.byteLength / 2);
  if (!samples) return 0;
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let sum = 0;
  for (let i = 0; i < samples; i += 1) {
    const value = view.getInt16(i * 2, true) / 32768;
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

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
    this.loudMs = pcmRms(pcm) >= this.threshold ? this.loudMs + samples / 16 : 0;
    if (this.loudMs >= this.sustainedMs && !this.fired) {
      this.fired = true;
      return true;
    }
    return false;
  }
}

/**
 * Hybrid end-of-turn, the documented fast path: speech heard locally, then sustained quiet
 * means the caller is done. Firing sends `audioStreamEnd`, which finalizes the turn at
 * once instead of waiting out the session's own silence window; the session's detection
 * remains the fallback when this misses.
 */
export class SpeechEndDetector {
  private speaking = false;
  private silenceMs = 0;

  constructor(
    private readonly threshold = 0.03,
    private readonly silenceMsNeeded = 500,
  ) {}

  /** True once, when sustained quiet follows speech: the turn is over. */
  feed(pcm: Uint8Array): boolean {
    const samples = Math.floor(pcm.byteLength / 2);
    if (!samples) return false;
    if (pcmRms(pcm) >= this.threshold) {
      this.speaking = true;
      this.silenceMs = 0;
      return false;
    }
    if (!this.speaking) return false;
    this.silenceMs += samples / 16;
    if (this.silenceMs < this.silenceMsNeeded) return false;
    this.speaking = false;
    this.silenceMs = 0;
    return true;
  }
}

/** A group call's tagged audio chunk, base64 on the wire. */
function pcmFromBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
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
    audio: {
      sampleRate: LIVE_INPUT_RATE,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
    },
  });
  const context = new AudioContext({ sampleRate: LIVE_INPUT_RATE });
  const source = context.createMediaStreamSource(stream);
  const workletUrl = URL.createObjectURL(
    new Blob(
      [
        `class CaptureProcessor extends AudioWorkletProcessor {
          constructor() {
            super();
            // 512 samples = 32 ms at 16 kHz: the chunk size the Live API examples use,
            // instead of one websocket message per 8 ms render quantum.
            this.buffer = new Float32Array(512);
            this.index = 0;
          }
          process(inputs) {
            const channel = inputs[0]?.[0];
            if (channel) {
              for (let i = 0; i < channel.length; i++) {
                this.buffer[this.index++] = channel[i];
                if (this.index >= this.buffer.length) {
                  this.port.postMessage(toInt16(this.buffer));
                  this.index = 0;
                }
              }
            }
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
        const channel = event.inputBuffer.getChannelData(0);
        for (let offset = 0; offset < channel.length; offset += 512) {
          onFrame(pcm16FromFloat32(channel.subarray(offset, offset + 512)));
        }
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
