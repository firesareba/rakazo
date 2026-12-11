// @vitest-environment jsdom

import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BargeInDetector, LiveAudioPlayer, liveCallWithAudio, openMicrophone } from "./live-audio";

class FakeAudioContext {
  static current: FakeAudioContext | undefined;
  currentTime = 10;
  destination = {};
  sources: Array<{
    buffer: unknown;
    connect: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    onended?: () => void;
  }> = [];
  decodes: Array<Deferred<{ duration: number }>> = [];

  constructor() {
    FakeAudioContext.current = this;
  }

  decodeAudioData() {
    const next = deferred<{ duration: number }>();
    this.decodes.push(next);
    return next.promise;
  }

  createBufferSource() {
    const source = {
      buffer: undefined as unknown,
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
      onended: undefined as (() => void) | undefined,
    };
    this.sources.push(source);
    return source;
  }

  close() {
    return Promise.resolve();
  }

  audioWorklet = {
    addModule: vi.fn(async () => {
      throw new Error("Blocked by CSP");
    }),
  };

  processor = {
    onaudioprocess: null as
      | ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void)
      | null,
    connect: vi.fn(),
    disconnect: vi.fn(),
  };

  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }

  createScriptProcessor() {
    return this.processor;
  }
}

afterEach(() => {
  FakeAudioContext.current = undefined;
  vi.restoreAllMocks();
});

describe("LiveAudioPlayer", () => {
  /** One full playback batch (over the 120 ms decode threshold). */
  const batch = () => new Uint8Array(6000);

  it("stops current and queued sources on interruption", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const player = new LiveAudioPlayer();
    player.push(batch());
    await flush();
    const context = FakeAudioContext.current!;
    context.decodes[0]!.resolve({ duration: 0.1 });
    await flush();
    expect(context.sources).toHaveLength(1);
    player.flush();
    expect(context.sources[0]?.stop).toHaveBeenCalledOnce();

    player.push(batch());
    await flush();
    context.decodes[1]!.resolve({ duration: 0.1 });
    await flush();
    expect(context.sources).toHaveLength(2);
    expect(context.sources[1]?.start).toHaveBeenCalledOnce();
  });

  it("does not start a frame whose decode finishes after a flush", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const player = new LiveAudioPlayer();
    player.push(batch());
    await flush();
    const context = FakeAudioContext.current!;
    player.flush();
    context.decodes[0]!.resolve({ duration: 0.1 });
    await flush();
    expect(context.sources).toHaveLength(0);
  });

  it("plays chunks in their original order for each bot", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const player = new LiveAudioPlayer();
    player.push(batch(), "bot-a");
    player.push(batch(), "bot-a");
    await flush();
    const context = FakeAudioContext.current!;
    expect(context.sources).toHaveLength(0);
    context.decodes[0]!.resolve({ duration: 0.1 });
    await flush();
    context.decodes[1]!.resolve({ duration: 0.1 });
    await flush();
    expect(context.sources).toHaveLength(2);
    expect(context.sources[0]?.start).toHaveBeenCalledWith(10);
    expect(context.sources[1]?.start).toHaveBeenCalledWith(10.1);
  });

  it("decodes in batches instead of falling behind on per-chunk decodes", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const player = new LiveAudioPlayer();
    for (let i = 0; i < 5; i++) player.push(new Uint8Array(1000));
    await flush();
    // Nothing decoded yet: the context is only created by the first decode.
    expect(FakeAudioContext.current).toBeUndefined();

    player.push(new Uint8Array(1000));
    await flush();
    const context = FakeAudioContext.current!;
    expect(context.decodes).toHaveLength(1);
    context.decodes[0]!.resolve({ duration: 0.25 });
    await flush();
    expect(context.sources).toHaveLength(1);
    expect(context.sources[0]?.start).toHaveBeenCalledWith(10);
  });
});

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  binaryType = "";
  onopen: (() => void) | undefined;
  onmessage: ((event: { data: unknown }) => void) | undefined;
  onclose: (() => void) | undefined;
  sent: unknown[] = [];
  closed = false;

  constructor() {
    FakeWebSocket.instances.push(this);
  }

  send(data: unknown): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
  }

  open(): void {
    this.onopen?.();
  }

  receive(frame: unknown): void {
    this.onmessage?.({ data: frame });
  }

  drop(): void {
    this.onclose?.();
  }
}

describe("BargeInDetector", () => {
  /** One 16 ms frame at a constant amplitude. */
  const frame = (amplitude: number) => new Uint8Array(new Int16Array(256).fill(amplitude).buffer);
  const loud = frame(12000);
  const quiet = frame(100);

  it("fires once the caller has been loud over the reply for long enough", () => {
    const detector = new BargeInDetector();
    for (let i = 0; i < 7; i++) expect(detector.feed(loud, true)).toBe(false);
    expect(detector.feed(loud, true)).toBe(true);
    // Not again for the same utterance.
    expect(detector.feed(loud, true)).toBe(false);
  });

  it("ignores quiet input and short bursts", () => {
    const detector = new BargeInDetector();
    for (let i = 0; i < 20; i++) expect(detector.feed(quiet, true)).toBe(false);
    expect(detector.feed(loud, true)).toBe(false);
    expect(detector.feed(loud, true)).toBe(false);
    expect(detector.feed(quiet, true)).toBe(false);
  });

  it("re-arms once playback stops", () => {
    const detector = new BargeInDetector();
    for (let i = 0; i < 8; i++) detector.feed(loud, true);
    expect(detector.feed(loud, false)).toBe(false);
    for (let i = 0; i < 7; i++) expect(detector.feed(loud, true)).toBe(false);
    expect(detector.feed(loud, true)).toBe(true);
  });
});

describe("openMicrophone", () => {
  it("falls back to ScriptProcessor when the capture worklet cannot load", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const stop = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) },
    });
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: () => "blob:capture",
      });
      Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
    }
    const onFrame = vi.fn();
    const mic = await openMicrophone(onFrame);

    const processor = FakeAudioContext.current!.processor;
    processor.onaudioprocess?.({
      inputBuffer: { getChannelData: () => new Float32Array([0, -1, 1, 0.5]) },
    });
    expect(onFrame).toHaveBeenCalledWith(
      new Uint8Array(new Int16Array([0, -32768, 32767, 16383]).buffer),
    );

    mic.close();
    expect(stop).toHaveBeenCalledOnce();
  });
});

describe("liveCallWithAudio", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });

  it("reconnects a dropped socket and keeps the call alive", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const onReady = vi.fn();
      const onClosed = vi.fn();
      const call = liveCallWithAudio(
        { callId: "call-1" },
        { onReady, onClosed },
        new LiveAudioPlayer(),
      );
      FakeWebSocket.instances[0]!.open();
      FakeWebSocket.instances[0]!.drop();

      // The retry lands on a fresh socket after a short wait, not on the drop itself.
      expect(FakeWebSocket.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(500);
      const second = FakeWebSocket.instances[1]!;
      expect(onClosed).not.toHaveBeenCalled();

      second.receive(JSON.stringify({ type: "ready", provider: "test", voiceId: "v" }));
      expect(onReady).toHaveBeenCalledOnce();
      call.sendAudio(new Uint8Array([1]));
      expect(second.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a lost connection after the bounded retries", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const onClosed = vi.fn();
      liveCallWithAudio({ callId: "call-1" }, { onClosed }, new LiveAudioPlayer());

      // The initial socket and three retries; the fourth drop ends the call.
      for (let attempt = 0; attempt <= 3; attempt += 1) {
        FakeWebSocket.instances[attempt]!.drop();
        await vi.advanceTimersByTimeAsync(500);
      }
      expect(FakeWebSocket.instances).toHaveLength(4);
      expect(onClosed).toHaveBeenCalledOnce();
      expect(onClosed).toHaveBeenCalledWith("The voice connection was lost.");

      // Nothing reconnects or reports again after the loss is declared.
      FakeWebSocket.instances[3]!.drop();
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(4);
      expect(onClosed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reconnect after the server closes the session", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const onClosed = vi.fn();
      liveCallWithAudio({ callId: "call-1" }, { onClosed }, new LiveAudioPlayer());
      const first = FakeWebSocket.instances[0]!;
      first.receive(JSON.stringify({ type: "closed", reason: "The caller hung up." }));
      expect(onClosed).toHaveBeenCalledWith("The caller hung up.");

      first.drop();
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reconnect after the caller hangs up", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const call = liveCallWithAudio({ callId: "call-1" }, {}, new LiveAudioPlayer());
      const first = FakeWebSocket.instances[0]!;
      call.close();
      expect(first.closed).toBe(true);

      first.drop();
      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reconnect on a pending retry once the caller hangs up", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("WebSocket", FakeWebSocket);
      const call = liveCallWithAudio({ callId: "call-1" }, {}, new LiveAudioPlayer());
      FakeWebSocket.instances[0]!.drop();
      call.close();

      await vi.advanceTimersByTimeAsync(500);
      expect(FakeWebSocket.instances).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
