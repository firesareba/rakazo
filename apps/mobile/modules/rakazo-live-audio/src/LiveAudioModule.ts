import { Platform, requireNativeModule } from "expo-modules-core";

/**
 * The native live voice pipe: one mic stream up and one provider audio stream back, over the
 * app's existing live route. Everything protocol-shaped lives in the server; this only
 * carries frames and state.
 */

/** Resolved on first use so tests, web and unsupported platforms import this file cleanly. */
let native: RakazoLiveAudioNative | null | undefined;

function liveAudioNative(): RakazoLiveAudioNative | null {
  if (native !== undefined) return native;
  try {
    native = Platform.OS === "ios" ? requireNativeModule<RakazoLiveAudioNative>("RakazoLiveAudio") : null;
  } catch {
    native = null;
  }
  return native;
}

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
): { remove(): void } | undefined {
  const nativeModule = liveAudioNative();
  if (!nativeModule) return undefined;
  const frameSub = nativeModule.addListener("onFrame", (event: unknown) => {
    onFrame(event as LiveAudioFrame);
  });
  const closeSub = nativeModule.addListener("onClosed", (event: { reason?: string }) => {
    onClosed(event.reason ?? "");
  });
  const result = nativeModule.start(start.url, start.headers ?? {}, start.ownsAudioSession ?? false);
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
  liveAudioNative()?.stop();
}

interface RakazoLiveAudioNative {
  start(url: string, headers: Record<string, string>, ownsAudioSession: boolean): string | null;
  stop(): void;
  addListener(name: string, listener: (event: never) => void): { remove(): void };
}