import type { Deferred } from "@rakazo/core/test-async";
import { deferred, flush } from "@rakazo/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveAudioPlayer } from "./live-audio";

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
}

afterEach(() => {
  FakeAudioContext.current = undefined;
  vi.restoreAllMocks();
});

describe("LiveAudioPlayer", () => {
  it("stops current and queued sources on interruption", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const player = new LiveAudioPlayer();
    player.push(new Uint8Array([1, 2]));
    await flush();
    const context = FakeAudioContext.current!;
    context.decodes[0]!.resolve({ duration: 0.1 });
    await flush();
    expect(context.sources).toHaveLength(1);
    player.flush();
    expect(context.sources[0]?.stop).toHaveBeenCalledOnce();

    player.push(new Uint8Array([3, 4]));
    await flush();
    context.decodes[1]!.resolve({ duration: 0.1 });
    await flush();
    expect(context.sources).toHaveLength(2);
    expect(context.sources[1]?.start).toHaveBeenCalledOnce();
  });

  it("does not start a frame whose decode finishes after a flush", async () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const player = new LiveAudioPlayer();
    player.push(new Uint8Array([1, 2]));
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
    player.push(new Uint8Array([1]), "bot-a");
    player.push(new Uint8Array([2]), "bot-a");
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
});
