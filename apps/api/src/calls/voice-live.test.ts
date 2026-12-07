import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import type { VoiceDeps } from "./voice.js";
import { mountVoiceLiveRoutes } from "./voice-live.js";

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
