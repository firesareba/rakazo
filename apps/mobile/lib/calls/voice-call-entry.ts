import { displayName } from "@rakazo/core";
export type VoiceCallStatus = {
  ready: boolean;
  transcribe: boolean;
  /** A provider that holds live sessions transcribes the caller's speech on the session. */
  live?: boolean;
};

export type VoiceCallPlan =
  | { kind: "device"; transcribe: boolean }
  | { kind: "provider"; transcribe: boolean }
  | { kind: "settings" }
  | { kind: "dictation" };

export type VoiceCallPlanDeps = {
  autoLanguage?: boolean;
  loadDeviceVoiceEnabled: () => Promise<boolean>;
  dictationAvailable: () => Promise<boolean>;
  loadVoiceStatus: () => Promise<VoiceCallStatus>;
};

/**
 * Chooses the call input/output path before any provider setup is required.
 * A device voice preference is fail-closed like speakText: a read failure must
 * not turn a local-only reply into hosted voice traffic.
 */
export async function resolveVoiceCallPlan(
  deps: VoiceCallPlanDeps,
  purpose: "call" | "dictation" = "call",
): Promise<VoiceCallPlan> {
  let deviceVoiceEnabled = false;
  try {
    deviceVoiceEnabled = await deps.loadDeviceVoiceEnabled();
  } catch {
    deviceVoiceEnabled = true;
  }

  const autoLanguage = purpose === "call" && deps.autoLanguage;
  const deviceDictationAvailable =
    deviceVoiceEnabled && !autoLanguage && (await deps.dictationAvailable());
  // A call on a live provider never needs device speech recognition: the live session hears
  // the caller itself. Load the status first for calls so the device shortcut below cannot
  // settle the plan before a live provider is known. Live counts only for calls: composer
  // dictation has no session to borrow, so it still needs real transcription.
  // A status read that fails must not stop a device-only call that never needed it; without
  // the shortcut the load below runs again and its failure is the caller's to show.
  let loadedStatus: VoiceCallStatus | undefined;
  if (purpose === "call") {
    try {
      loadedStatus = await deps.loadVoiceStatus();
    } catch {
      loadedStatus = undefined;
    }
  }
  const live = purpose === "call" && loadedStatus?.live === true;
  if (deviceVoiceEnabled && deviceDictationAvailable && !live) {
    return { kind: "device", transcribe: false };
  }

  const status = loadedStatus ?? (await deps.loadVoiceStatus());
  const transcribe = status.transcribe || live;
  if (autoLanguage && !transcribe) return { kind: "dictation" };
  if (deviceVoiceEnabled && autoLanguage) {
    return { kind: "device", transcribe };
  }
  if (!status.ready && !(purpose === "dictation" && status.transcribe)) {
    return deviceVoiceEnabled ? { kind: "dictation" } : { kind: "settings" };
  }

  if (!transcribe) {
    const canDictate = deviceVoiceEnabled
      ? deviceDictationAvailable
      : await deps.dictationAvailable();
    if (!canDictate) return { kind: "dictation" };
  }

  return { kind: "provider", transcribe };
}

/**
 * True when the provider can turn call audio into text, by transcription or by holding the
 * call's live session. Any other outcome is false.
 */
export async function probeProviderTranscribe(
  loadVoiceStatus: () => Promise<VoiceCallStatus>,
): Promise<boolean> {
  try {
    const status = await loadVoiceStatus();
    return status.ready && (status.transcribe || status.live === true);
  } catch {
    return false;
  }
}

/** Personalize the greeting only when the profile arrives within 500 ms. */
export async function loadCallCallerName(
  loadMe: () => Promise<{ name?: string | null }>,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const me = await Promise.race([
      loadMe(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 500);
      }),
    ]);
    return displayName(me?.name, "").split(/\s+/)[0] || undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
