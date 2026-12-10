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
    native =
      Platform.OS === "ios" ? requireNativeModule<RakazoLiveAudioNative>("RakazoLiveAudio") : null;
  } catch {
    native = null;
  }
  return native;
}

/** What the native layer reports during a call. */
export type LiveAudioFrame =
  | { kind: "ready"; botId?: string }
  | { kind: "inputTranscript" | "outputTranscript"; text: string; botId?: string }
  | { kind: "turnComplete" | "interrupted"; botId?: string }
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
  /** The bots on this call, in call order; each gets its own player node. */
  botIds?: string[];
}

/**
 * Starts the pipe. The native side runs off the JavaScript thread, so this resolves when
 * the session is up; it rejects only when the native module itself cannot be reached.
 */
export async function startLiveAudio(
  start: LiveAudioStart,
  onFrame: (frame: LiveAudioFrame) => void,
  onClosed: (reason: string) => void,
): Promise<{ remove(): void } | undefined> {
  const nativeModule = liveAudioNative();
  if (!nativeModule) return undefined;
  const frameSub = nativeModule.addListener("onFrame", (event: unknown) => {
    onFrame(event as LiveAudioFrame);
  });
  const closeSub = nativeModule.addListener("onClosed", (event: { reason?: string }) => {
    onClosed(event.reason ?? "");
  });
  const remove = () => {
    frameSub.remove();
    closeSub.remove();
  };
  let result: string | null;
  try {
    result = await nativeModule.start(
      start.url,
      start.headers ?? {},
      start.ownsAudioSession ?? false,
      start.botIds ?? [],
    );
  } catch {
    remove();
    onFrame({ kind: "error", message: "The live voice session could not start." });
    return undefined;
  }
  if (result === "cancelled") {
    remove();
    return undefined;
  }
  if (result !== "ok" && result !== "already-starting") {
    remove();
    onFrame({ kind: "error", message: "The live voice session could not start." });
    return undefined;
  }
  return { remove };
}

export function stopLiveAudio(url?: string): void {
  liveAudioNative()?.stop(url);
}

interface RakazoLiveAudioNative {
  start(
    url: string,
    headers: Record<string, string>,
    ownsAudioSession: boolean,
    botIds: string[],
  ): Promise<string | null>;
  stop(url?: string): void;
  addListener(name: string, listener: (event: never) => void): { remove(): void };
}
