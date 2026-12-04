import { NativeEventEmitter, requireNativeModule } from "expo-modules-core";
import { Platform } from "react-native";
import type { EventSubscription } from "expo-modules-core";

/**
 * The native live voice pipe: one mic stream up and one provider audio stream back, over the
 * app's existing live route. Everything protocol-shaped lives in the server; this only
 * carries frames and state.
 */

const native = Platform.OS === "ios" ? requireNativeModule<RakazoLiveAudioNative>("RakazoLiveAudio") : null;

/** What the native layer reports during a call. */
export type LiveAudioFrame =
  | { kind: "ready" }
  | { kind: "inputTranscript" | "outputTranscript"; text: string }
  | { kind: "turnComplete" }
  | { kind: "interrupted" }
  | { kind: "closing" }
  | { kind: "error"; message: string };

export interface LiveAudioStart {
  /** The full socket address, e.g. wss://host/api/voice/live?callId=… */
  url: string;
  /** Server auth headers (the app's normal API server headers). */
  headers?: Record<string, string>;
  /**
   * True only outside a CallKit call: during a call the system owns the audio session and
   * configuring one on top resets it. Defaults to false.
   */
  ownsAudioSession?: boolean;
}

export function startLiveAudio(
  start: LiveAudioStart,
  onFrame: (frame: LiveAudioFrame) => void,
  onClosed: (reason: string) => void,
): EventSubscription | undefined {
  if (!native) return undefined;
  const emitter = new NativeEventEmitter(native);
  const frameSub = emitter.addListener("onFrame", (event: Record<string, unknown>) => {
    onFrame(event as LiveAudioFrame);
  });
  const closeSub = emitter.addListener("onClosed", (event: { reason?: string }) => {
    onClosed(event.reason ?? "");
  });
  const result = native.start(start.url, start.headers ?? {}, start.ownsAudioSession ?? false);
  if (result !== "ok" && result !== "already-starting") {
    frameSub.remove();
    closeSub.remove();
    onFrame({ kind: "error", message: "The live voice session could not start." });
    return undefined;
  }
  return {
    remove() {
      frameSub.remove();
      closeSub.remove();
    },
  };
}

export function stopLiveAudio(): void {
  native?.stop();
}

interface RakazoLiveAudioNative {
  start(url: string, headers: Record<string, string>, ownsAudioSession: boolean): string | null;
  stop(): void;
}