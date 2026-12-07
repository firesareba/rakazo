import { bestEffort } from "@rakazo/logging/best-effort";
import * as SecureStore from "expo-secure-store";

/**
 * How incoming calls ring. CallKit gives the system ring and wakes the app when it is
 * closed, but it needs a paid Apple Developer account: a free-signed build gets no VoIP
 * pushes at all, so its calls only arrive while the app is running. Ringing in the app
 * instead removes that requirement, at the cost of needing the app open.
 *
 * Defaults to CallKit, which is what a paid build wants. The switch lives in Settings.
 */
const STORAGE_KEY = "rakazo.calls.without-callkit";

let inAppRinging = false;
let loadTask: Promise<void> | undefined;
let writeTask = Promise.resolve();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

/** True when calls ring in the app instead of through CallKit. */
export function ringsWithoutCallKit(): boolean {
  return inAppRinging;
}

/**
 * Who configures the phone's audio session for this call. CallKit does it while the system
 * owns a call, which is a call the user answered from the system ring. A call the user
 * dialled, or one rung in the app, has no such owner, so the pipe configures the session
 * itself; without this nothing does, and the call runs silent.
 */
export function ownsCallAudioSession(call: { answered?: { callId: string } }): boolean {
  return ringsWithoutCallKit() || !call.answered;
}

export function subscribeCallMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function loadCallMode(): Promise<void> {
  if (loadTask) return loadTask;
  loadTask = Promise.resolve().then(async () => {
    try {
      inAppRinging = (await SecureStore.getItemAsync(STORAGE_KEY)) === "true";
    } catch {
      loadTask = undefined;
    } finally {
      notify();
    }
  });
  return loadTask;
}

export function setCallMode(inApp: boolean): Promise<void> {
  inAppRinging = inApp;
  notify();
  const writing = writeTask.then(() => SecureStore.setItemAsync(STORAGE_KEY, String(inApp)));
  // A failed write is logged and forgotten: the next launch reads what the device kept.
  writeTask = bestEffort("write the call mode preference", writing);
  return writing;
}
