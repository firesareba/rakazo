import type { Bot, Group, VoiceStatus } from "@rakazo/contracts";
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
        live: voiceStatus ? Boolean(voiceStatus.live) : undefined,
        opened: { callId: opened.callId },
      });
    } catch (error) {
      onCallError(errorText(error, "Could not start the call."));
    }
  }
  /** Calls the whole group: every member's session opens, highest rank first. */
  async function callGroup(group: Group) {
    if (!phoneCallsEnabled) return;
    if (!voiceStatus?.ready) {
      openVoiceSettings();
      return;
    }
    const representative = [...group.members].sort(
      (left, right) => (left.callRank ?? Infinity) - (right.callRank ?? Infinity),
    )[0];
    if (!representative) return;
    try {
      const opened = await rpc.threads.startCall({ groupId: group.id });
      startCall({
        botId: representative.botId,
        groupId: group.id,
        botName: group.name,
        botColor: representative.color,
        botAvatarSet: representative.avatarSet,
        transcribe: voiceStatus ? Boolean(voiceStatus.transcribe) : undefined,
        live: voiceStatus ? Boolean(voiceStatus.live) : undefined,
        opened: { callId: opened.callId },
      });
    } catch (error) {
      onCallError(errorText(error, "Could not start the call."));
    }
  }
  /** Returns to the call with this bot when there is one, or starts it. */
  function openCall(bot: Bot) {
    if (call?.botId === bot.id && !call.groupId) {
      setCallMinimized(false);
      return;
    }
    void callBot(bot);
  }
  /** Returns to the call with this group when there is one, or starts it. */
  function openGroupCall(group: Group) {
    if (call?.groupId === group.id) {
      setCallMinimized(false);
      return;
    }
    void callGroup(group);
  }
  return { call, callBot, openCall, callGroup, openGroupCall };
}
