import type { Bot, VoiceStatus } from "@rakazo/contracts";
import { errorText } from "@rakazo/i18n/user-error";
import { setCallMinimized, startCall, useCallSession } from "../../lib/calls/call-session";
import { rpc } from "../../lib/query/rpc";

/** The call in progress, and calling a bot from the chat. */
export function useBotCall({
  phoneCallsEnabled,
  voiceStatus,
  openVoiceSettings,
  onCallError,
}: {
  phoneCallsEnabled: boolean;
  voiceStatus: VoiceStatus | null;
  openVoiceSettings: () => void;
  /** Shows why a call could not start, where the caller pressed Call. */
  onCallError: (message: string) => void;
}) {
  const call = useCallSession();
  /** Calls a bot, or opens voice settings first when no voice is connected. */
  async function callBot(bot: Bot) {
    if (!phoneCallsEnabled) return;
    if (!voiceStatus?.ready) {
      openVoiceSettings();
      return;
    }
    try {
      // The server owns the call: it opens the live session and declares the bot's tools to
      // it, so the browser joins a session that already exists.
      const opened = await rpc.threads.startCall({ botId: bot.id });
      startCall({
        botId: bot.id,
        botName: bot.name,
        botColor: bot.color,
        botAvatarSet: bot.avatarSet,
        transcribe: voiceStatus ? Boolean(voiceStatus.transcribe) : undefined,
        opened: { callId: opened.callId },
      });
    } catch (error) {
      onCallError(errorText(error, "Could not start the call."));
    }
  }
  /** Returns to the call with this bot when there is one, or starts it. */
  function openCall(bot: Bot) {
    if (call?.botId === bot.id) {
      setCallMinimized(false);
      return;
    }
    void callBot(bot);
  }
  return { call, callBot, openCall };
}
