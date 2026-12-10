import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { VoiceDeps } from "./voice.js";
import { guardLiveClientFrame, mountVoiceLiveRoutes } from "./voice-live.js";

const deps = {} as VoiceDeps;
const env = { webOrigin: "", apiUrl: "", authUrl: "" };

function liveApp(authenticate: () => Promise<null>) {
  const app = new Hono();
  mountVoiceLiveRoutes(app, deps, authenticate, env);
  return app;
}

describe("live voice pipe route", () => {
  it("answers an ordinary request 401 without a session", async () => {
    const res = await liveApp(async () => null).request(
      "http://local/api/voice/live?callId=call-1",
    );
    expect(res.status).toBe(401);
  });

  it("lets an upgrade request reach the socket handler instead of answering it bare", async () => {
    const res = await liveApp(async () => null).request(
      "http://local/api/voice/live?callId=call-1",
      {
        headers: { upgrade: "websocket" },
      },
    );
    // A unit request has no node-server environment, so the adapter cannot complete the
    // upgrade; what matters is that the middleware did not answer it bare, which is the
    // answer that leaves a real socket hanging.
    expect(res.status).not.toBe(401);
  });
});

describe("guardLiveClientFrame", () => {
  it("allows ordinary audio and steering frames", () => {
    const frames: number[] = [];
    expect(guardLiveClientFrame(new Uint8Array(2048), frames, 1000)).toBe("ok");
    expect(guardLiveClientFrame(JSON.stringify({ type: "endTurn" }), frames, 1001)).toBe("ok");
    expect(frames).toHaveLength(2);
  });

  it("refuses an oversized audio frame before counting it", () => {
    const frames: number[] = [];
    expect(guardLiveClientFrame(new Uint8Array(32 * 1024 + 1), frames, 1000)).toBe("too-large");
    expect(frames).toHaveLength(0);
  });

  it("refuses an oversized steering frame before counting it", () => {
    const frames: number[] = [];
    expect(guardLiveClientFrame("x".repeat(8 * 1024 + 1), frames, 1000)).toBe("too-large");
    expect(frames).toHaveLength(0);
  });

  it("bounds a socket's own frame rate without sharing its budget", () => {
    const first: number[] = [];
    const second: number[] = [];
    for (let index = 0; index < 250; index += 1) {
      expect(guardLiveClientFrame(new Uint8Array(2), first, 1000)).toBe("ok");
    }
    expect(guardLiveClientFrame(new Uint8Array(2), first, 1000)).toBe("too-fast");
    expect(guardLiveClientFrame(new Uint8Array(2), second, 1000)).toBe("ok");

    // Frames older than the one-second window no longer count.
    expect(guardLiveClientFrame(new Uint8Array(2), first, 2001)).toBe("ok");
  });
});
