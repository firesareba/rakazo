import { describe, expect, it } from "vitest";
import {
  liveCallTools,
  liveToolDeclarations,
  liveToolRunClientNonce,
} from "./live-tool-context.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "./run-tool-selection.js";

const names = (tools: ReturnType<typeof liveCallTools>) => tools.map((tool) => tool.name);

describe("liveCallTools", () => {
  it("offers the bot's builtins minus what cannot finish in a spoken turn", () => {
    const tools = liveCallTools({});

    expect(names(tools)).toContain("end_call");
    expect(names(tools)).toContain("web_search");
    expect(names(tools)).toContain("message_user");
    // The computer family: nothing a spoken turn can hear an answer from.
    for (const tool of ["shell", "computer_act", "computer_observe", "read_file", "write_file"])
      expect(names(tools)).not.toContain(tool);
    // Already on a call.
    expect(names(tools)).not.toContain("call_user");
  });

  it("never declares money, stored credentials or deletion", () => {
    const tools = liveCallTools({});
    const offered = new Set(names(tools));

    for (const tool of [
      "request_purchase",
      "paid_request",
      "purchase_status",
      "service_call",
      "request_secret",
      "secret_request",
      "forget_secret",
      "generate_secret",
      // Writing or removing what holds stored credentials.
      "remove_mcp_server",
      "add_mcp_server",
      "delete_email",
      "delete_shared_memory",
      "forget_memory",
      "skill_delete",
      "scratchpad_remove",
      "archive_bot",
      // Permanent, per-action approvals the interactive card holds and a spoken window cannot.
      "claim_email_address",
      "set_child_instructions",
      // Membership changes.
      "update_group",
    ])
      expect(offered.has(tool)).toBe(false);
  });

  it("drops a tool the bot turned off", () => {
    const tools = liveCallTools({ disabledBuiltinTools: ["message_user", "web_search"] });

    expect(names(tools)).not.toContain("message_user");
    expect(names(tools)).not.toContain("web_search");
  });

  it("drops the semantic memory tools when no memory provider is configured", () => {
    expect(names(liveCallTools({}))).not.toContain("save_memory");

    const tools = liveCallTools({ semanticMemory: { forgets: false, reflects: false } });
    expect(names(tools)).toContain("recall_memory");
    expect(names(tools)).not.toContain("forget_memory");
    expect(names(tools)).not.toContain("reflect_memory");
  });

  it("only ever names real builtin tools", () => {
    for (const name of names(liveCallTools({})))
      expect(BUILTIN_AGENT_TOOL_NAMES.has(name)).toBe(true);
  });
});

describe("liveToolDeclarations", () => {
  it("maps each tool to the provider-neutral declaration shape", () => {
    const declarations = liveToolDeclarations(liveCallTools({}));

    expect(declarations.length).toBeGreaterThan(0);
    for (const declaration of declarations) {
      expect(declaration.name).toBeTruthy();
      expect(declaration.description).toBeTruthy();
      expect(typeof declaration.parameters).toBe("object");
    }
    expect(declarations.find((tool) => tool.name === "end_call")?.description).toContain("call");
  });
});

describe("liveToolRunClientNonce", () => {
  it("names one run per call and never the call's own nonce", () => {
    const nonce = liveToolRunClientNonce("call-1");

    expect(nonce).not.toBe(liveToolRunClientNonce("call-2"));
    // The hang-up marker owns the call's own nonce, so a live-tool run must not take it.
    expect(liveToolRunClientNonce("call-1")).toMatch(/live-tools$/);
  });
});
