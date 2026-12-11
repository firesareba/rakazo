// @vitest-environment jsdom

import type { Group } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startCall } from "../../lib/calls/call-session";
import { rpc } from "../../lib/query/rpc";
import { useBotCall } from "./use-bot-call";

vi.mock("../../lib/query/rpc", () => ({
  rpc: { threads: { startCall: vi.fn() } },
}));
vi.mock("../../lib/calls/call-session", () => ({
  startCall: vi.fn(),
  setCallMinimized: vi.fn(),
  useCallSession: vi.fn(() => null),
}));

const group: Group = {
  id: "group-1",
  spaceId: "space-1",
  name: "Review team",
  pinned: false,
  sectionId: null,
  archivedAt: null,
  members: [
    { botId: "bot-2", name: "Writer", color: "green", callRank: 2, callRole: "" },
    {
      botId: "bot-1",
      name: "Researcher",
      color: "blue",
      callRank: 1,
      callRole: "Head of research",
    },
  ],
  threadId: "thread-1",
  preview: "",
  unread: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z",
};

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useBotCall group calls", () => {
  it("starts the group on the server and joins with the highest-ranked member", async () => {
    vi.mocked(rpc.threads.startCall).mockResolvedValue({ callId: "call-group-1", live: true });
    let api: ReturnType<typeof useBotCall> | undefined;
    function Harness() {
      api = useBotCall({
        phoneCallsEnabled: true,
        voiceStatus: {
          configured: true,
          ready: true,
          transcribe: true,
          live: true,
          provider: "gemini-live",
          voiceId: "voice-1",
        },
        openVoiceSettings: vi.fn(),
        onCallError: vi.fn(),
      });
      return null;
    }
    await act(async () => root.render(<Harness />));

    await act(async () => api!.callGroup(group));

    expect(rpc.threads.startCall).toHaveBeenCalledWith({ groupId: "group-1" });
    expect(startCall).toHaveBeenCalledWith(
      expect.objectContaining({
        botId: "bot-1",
        groupId: "group-1",
        botName: "Review team",
        transcribe: true,
        live: true,
        opened: { callId: "call-group-1" },
      }),
    );
  });

  it("opens the raw-audio live pipe instead of the turn call when the shell offers one", async () => {
    vi.mocked(rpc.threads.startCall).mockResolvedValue({ callId: "call-group-1", live: true });
    const onLiveCall = vi.fn();
    let api: ReturnType<typeof useBotCall> | undefined;
    function Harness() {
      api = useBotCall({
        phoneCallsEnabled: true,
        voiceStatus: {
          configured: true,
          ready: true,
          transcribe: false,
          live: true,
          provider: "gemini-live",
          voiceId: "voice-1",
        },
        openVoiceSettings: vi.fn(),
        onCallError: vi.fn(),
        onLiveCall,
      });
      return null;
    }
    await act(async () => root.render(<Harness />));

    await act(async () => api!.callGroup(group));

    expect(onLiveCall).toHaveBeenCalledWith("call-group-1");
    expect(startCall).not.toHaveBeenCalled();
  });
});
