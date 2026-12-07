import { describe, expect, it } from "vitest";
import { liveMeetingInstruction } from "./live-meeting.prompt.js";

const forge = { botId: "bot-forge", name: "Forge", callRank: 1, callRole: "Head of engineering" };
const sage = { botId: "bot-sage", name: "Sage", callRank: 2, callRole: "Head of research" };
const caliper = { botId: "bot-cal", name: "Caliper", callRank: 3, callRole: "" };

describe("live meeting instruction", () => {
  it("tells a bot who it is, where it sits, and who outranks it", () => {
    const instruction = liveMeetingInstruction({
      self: sage,
      groupName: "Engineering",
      others: [forge, caliper],
      callerName: "Riley",
    });

    expect(instruction).toContain("You are Sage, Head of research, rank 2 of 3.");
    expect(instruction).toContain("Forge (rank 1, Head of engineering)");
    expect(instruction).toContain("Caliper (rank 3)");
    expect(instruction).toContain("higher rank");
  });

  it("names the caller when the profile gave a name, and leaves it out when not", () => {
    const meeting = { self: forge, others: [sage] };
    expect(liveMeetingInstruction({ ...meeting, callerName: "Riley" })).toContain(
      "The person you are all speaking with is Riley.",
    );
    expect(liveMeetingInstruction({ ...meeting, callerName: undefined })).not.toContain(
      "The person you are all speaking with",
    );
  });

  it("works for a one-to-one call, where nobody else is on it", () => {
    const instruction = liveMeetingInstruction({ self: forge, others: [] });
    expect(instruction).toContain("rank 1 of 1");
    expect(instruction).toContain("Speak when you have something to add");
  });
});
