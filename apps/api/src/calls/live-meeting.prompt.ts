/**
 * The room each live session is told it is in, so a group call behaves like a meeting
 * rather than several bots answering the same question one after another.
 *
 * Written for the model: it can be read as a participant, not as a settings screen.
 */

/** One other participant on the call, in the order they hold the floor. */
export interface MeetingParticipant {
  botId: string;
  name: string;
  /** 1 speaks first. Distinct within the group's call order. */
  callRank: number;
  /** What they lead in this group, e.g. "Head of research". Empty when unset. */
  callRole: string;
}

export interface MeetingContext {
  /** The bot this session belongs to. */
  self: MeetingParticipant;
  /** The group the call is in, when it is one. */
  groupName?: string;
  /** Everyone else on the call, in call-rank order. */
  others: MeetingParticipant[];
  /** The caller's own name, when the profile gave one. */
  callerName?: string;
}

/** How each other participant is introduced: their name, what they lead, and where they sit. */
function describe(participant: MeetingParticipant): string {
  const rank = `rank ${participant.callRank}`;
  const role = participant.callRole ? `, ${participant.callRole}` : "";
  return `${participant.name} (${rank}${role})`;
}

/**
 * A live session's system instruction for a group call. It follows the bot's own
 * instructions, so the model keeps its own brief while knowing the room it is speaking in.
 */
export function liveMeetingInstruction(meeting: MeetingContext): string {
  const { self, others, groupName, callerName } = meeting;
  const who = groupName ? ` in ${groupName}` : "";
  const othersList = others.map(describe).join(", ");
  const lines = [
    `You are in a group voice call${who}. You are ${self.name}${
      self.callRole ? `, ${self.callRole}` : ""
    }, rank ${self.callRank} of ${others.length + 1}.`,
    `The other participants are: ${othersList}.`,
  ];
  if (callerName) lines.push(`The person you are all speaking with is ${callerName}.`);
  lines.push(
    `Everyone hears the same thing you do, so this is a conversation, not a queue of answers.`,
    `Speak when you have something to add: a question another participant's answer left open, your own field's view, or a correction. Do not restate what was just said.`,
    `When a participant of higher rank (a lower number) is speaking, let them finish and do not start over them.`,
    `You are told what each participant said, and what the caller said, once they finish speaking, so you can answer what they actually asked rather than what you assume.`,
    `Keep to the point: nobody can see a transcript, and several people are waiting to speak.`,
  );
  return lines.join(" ");
}
