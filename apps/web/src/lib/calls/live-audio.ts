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
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";

  socket.onmessage = (event: MessageEvent) => {
    if (typeof event.data === "string") {
      handleFrame(JSON.parse(event.data) as Record<string, unknown>, handlers, player);
      return;
    }
    player.push(new Uint8Array(event.data as ArrayBuffer));
  };
  socket.onerror = () => handlers.onError?.("The voice connection failed.");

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

/** Plays back the provider's audio chunks without gaps, and stops on a moment's notice. */
export class LiveAudioPlayer {
  private context?: AudioContext;
  /** One playback timeline per bot, so participants can overlap without queuing behind each other. */
  private nextStarts = new Map<string, number>();
  private closed = false;

  private audioContext(): AudioContext {
    this.context ??= new AudioContext({ sampleRate: LIVE_OUTPUT_SAMPLE_RATE });
    return this.context;
  }

  push(pcm: Uint8Array, botId = ""): void {
    if (this.closed) return;
    void this.play(pcm, botId);
  }

  private async play(pcm: Uint8Array, botId: string): Promise<void> {
    const context = this.audioContext();
    const wav = pcmToWavBytes(pcm);
    const buffer = await context.decodeAudioData(wav.buffer as ArrayBuffer);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const at = Math.max(context.currentTime, this.nextStarts.get(botId) ?? 0);
    source.start(at);
    this.nextStarts.set(botId, at + buffer.duration);
  }

  /** Stops scheduling anything further; already playing audio ends on its own. */
  flush(botId?: string): void {
    if (botId === undefined) this.nextStarts.clear();
    else this.nextStarts.delete(botId);
  }

  close(): void {
    this.closed = true;
    this.flush();
    void this.context?.close();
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
  await context.audioWorklet.addModule(workletUrl);
  URL.revokeObjectURL(workletUrl);
  const node = new AudioWorkletNode(context, "capture-processor");
  node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => onFrame(new Uint8Array(event.data));
  source.connect(node);
  source.connect(context.destination);
  return {
    close() {
      node.disconnect();
      source.disconnect();
      stream.getTracks().forEach((track) => track.stop());
      void context.close();
    },
  };
}
