import * as SecureStore from "expo-secure-store";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadCallMode,
  ringsWithoutCallKit,
  setCallMode,
  subscribeCallMode,
} from "./call-mode";

vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
}));

const store = vi.mocked(SecureStore);

beforeEach(() => {
  store.getItemAsync.mockReset().mockResolvedValue(null);
  store.setItemAsync.mockReset().mockResolvedValue(undefined);
});

describe("call mode", () => {
  it("rings through CallKit until the preference says otherwise", async () => {
    await loadCallMode();
    expect(ringsWithoutCallKit()).toBe(false);
  });

  it("rings in the app once it is turned on, and says so to listeners", async () => {
    let seen = false;
    const unsubscribe = subscribeCallMode(() => {
      seen = ringsWithoutCallKit();
    });
    await setCallMode(true);
    expect(ringsWithoutCallKit()).toBe(true);
    expect(store.setItemAsync).toHaveBeenCalledWith("rakazo.calls.without-callkit", "true");
    expect(seen).toBe(true);
    unsubscribe();
  });

  it("reads the stored choice back on the next launch", async () => {
    store.getItemAsync.mockResolvedValue("true");
    // A fresh module state, as a cold start has.
    vi.resetModules();
    const fresh = await import("./call-mode");
    await fresh.loadCallMode();
    expect(fresh.ringsWithoutCallKit()).toBe(true);
  });
});