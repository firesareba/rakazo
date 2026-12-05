import type { ConnectorTool, JobTransaction, LiveToolDeclaration } from "@rakazo/adapter-kit";
import { liveToolsExpireJob, liveToolsExpireJobKey } from "@rakazo/adapter-kit";
import { disabledBuiltinToolSet } from "@rakazo/contracts";
import { CALL_CLIENT_NONCE_PREFIX } from "@rakazo/core";
import type { Bot, Computer, Run, Task, Thread } from "@rakazo/db";
import { effectiveMemoryScope } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import { createApprovedEffectReplayQueue } from "../../approvals/approval-effect.js";
import { createBrowserProvider } from "../../browser/browser-provider-factory.js";
import { selectMemoryTools } from "../../memory/memory-tools.js";
import { builtinAgentTools } from "../../tools/builtin.tool-definition.js";
import { computerTools } from "../../tools/builtin-computer.tool-definition.js";
import { createWebProvider } from "../../web/web-provider-factory.js";
import { lazyRunComputer } from "../assembly/run-computer.js";
import type { LiveToolApproval } from "../assembly/run-context.js";
import { withRunLease } from "../assembly/run-messages.js";
import { createRunTrustLoaders } from "../assembly/run-trust.js";
import type { ExecutorDeps } from "../executor/executor-deps.js";
import { createRunWorkspaceCheckpoint } from "../lifecycle/run-lifecycle.js";
import { createReplyState } from "../lifecycle/run-progress.js";
import { applyTool } from "./run-tools.js";

/**
 * A live voice call's tool scope.
 *
 * A duplex session decides for itself which tool to call, so it needs the same tool
 * machinery a run turn uses — the approval gate, effects, audit and the refusal paths —
 * without a model turn to hang them on. This builds that scope over one run row per
 * call: the row carries the effects and audit writes, and it waits on nobody, so no
 * worker ever turns the call's tools into an unattended turn. A backup job keyed to the
 * call ends the row if the call's process dies before it can.
 */

/** Never declared to a live session: a spoken approval must not cover these. */
const LIVE_EXCLUDED_TOOLS = new Set([
  // Money.
  "request_purchase",
  "paid_request",
  "purchase_status",
  "service_call",
  // Stored credentials: asking for one, removing what holds one, and writing a new one.
  "request_secret",
  "secret_request",
  "forget_secret",
  "generate_secret",
  "remove_mcp_server",
  "add_mcp_server",
  // Deletions and other changes a spoken approval must not stand behind.
  "delete_email",
  "delete_shared_memory",
  "forget_memory",
  "skill_delete",
  "scratchpad_remove",
  "archive_bot",
  // Permanent, per-action approvals the card holds and a spoken window cannot.
  "claim_email_address",
  "set_child_instructions",
  // Membership changes.
  "update_group",
]);

/**
 * Cannot finish inside a spoken turn: the bot's computer, its files, the page browser, the
 * owner's paired desktop, media generation and file uploads. A live turn speaks its result,
 * so none of these has an answer the caller can hear.
 */
const LIVE_UNSPOKEN_TOOLS = new Set([
  ...computerTools.map((tool) => tool.name),
  // Already on a call: a second one cannot start from inside it.
  "call_user",
  // The question card waits for a screen; the caller is talking, so the session asks aloud.
  "ask_user",
]);

/** The lease owner of a live call's run row. Nothing else claims it, by design. */
export const LIVE_TOOL_LEASE_OWNER = "live-voice";

/** The run's task prompt, kept for the audit trail; no model turn ever reads it. */
const LIVE_TASK_PROMPT =
  "Live voice call tools: the actions the caller asked for by voice, run one call at a time.";

/**
 * How long a call's tool row may sit unfinished before its backup job ends it. A call that
 * ends normally finishes its own row long before this; this is the crash path only.
 */
const LIVE_TOOL_ROW_TIMEOUT_MS = 15 * 60 * 1000;

export function liveToolRunClientNonce(callId: string): string {
  return `${CALL_CLIENT_NONCE_PREFIX}${callId}:live-tools`;
}

/**
 * What a live session may call: the builtin agent tools the bot keeps, minus what cannot
 * finish in a spoken turn and what a spoken approval must not cover. The same computation
 * feeds the session's declarations and the execution scope, so the two never drift.
 */
export function liveCallTools(options: {
  disabledBuiltinTools?: readonly string[];
  semanticMemory?: { forgets: boolean; reflects: boolean } | undefined;
}): ConnectorTool[] {
  const disabled = disabledBuiltinToolSet(options.disabledBuiltinTools);
  const offered = builtinAgentTools.filter(
    (tool) =>
      !disabled.has(tool.name) &&
      !LIVE_EXCLUDED_TOOLS.has(tool.name) &&
      !LIVE_UNSPOKEN_TOOLS.has(tool.name),
  );
  return selectMemoryTools(
    offered,
    Boolean(options.semanticMemory),
    options.semanticMemory?.forgets ?? false,
    options.semanticMemory?.reflects ?? false,
  );
}

/** The provider-neutral declarations a live session is opened with. */
export function liveToolDeclarations(tools: readonly ConnectorTool[]): LiveToolDeclaration[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
}

/** One call's tool scope: the run row its effects and audit rows hang off. */
export interface LiveToolScope {
  runId: string;
  /** Runs one declared tool under the call's scope; every other name is refused by the gate. */
  applyTool(name: string, args: Record<string, unknown>, executionId: string): Promise<unknown>;
  /** Ends the scope when the call ends; a late tool call finds it finished. */
  finish(): Promise<void>;
}

export interface LiveToolScopeInput {
  /** The answering user, whose space owns the bot and the call. */
  actor: { userId: string; spaceId: string };
  call: { callId: string; threadId: string; botId: string };
  /** Speaks an approval into the session; the gate calls it instead of showing a card. */
  approval: LiveToolApproval;
  signal: AbortSignal;
}

export interface LiveToolRuntime {
  /** The declarations a live session opens with, from the same set the scope runs. */
  declarations(input: { botId: string; spaceId: string }): Promise<LiveToolDeclaration[]>;
  /** The call's scope, created on its first tool call and reused for the rest of the call. */
  scope(input: LiveToolScopeInput): Promise<LiveToolScope | undefined>;
  /** Ends a scope a crashed session left behind, so the next call starts clean. */
  cancel(input: { callId: string; spaceId: string }): Promise<void>;
}

/** The tool scope a live voice call runs its tools under, bound to one deployment's deps. */
export function createLiveToolRuntime(deps: ExecutorDeps): LiveToolRuntime {
  const toolSet = async (botId: string, spaceId: string) => {
    const bot = await deps.prisma.bot.findFirst({
      where: { id: botId, spaceId },
      select: { disabledBuiltinTools: true },
    });
    const configuredMemory = await deps.memoryProviders.resolve(spaceId);
    return liveCallTools({
      disabledBuiltinTools: bot?.disabledBuiltinTools ?? undefined,
      semanticMemory: configuredMemory
        ? {
            forgets: Boolean(configuredMemory.provider.forget),
            reflects: Boolean(configuredMemory.provider.reflect),
          }
        : undefined,
    });
  };

  return {
    async declarations({ botId, spaceId }) {
      return liveToolDeclarations(await toolSet(botId, spaceId));
    },

    async scope(input) {
      const { actor, call } = input;
      // The session's ids were checked against the actor's space when the call was answered;
      // read them back through the same rows so a tool call cannot name another account.
      const bot = (await deps.prisma.bot.findFirst({
        where: { id: call.botId, spaceId: actor.spaceId },
        include: { computer: true },
      })) as (Bot & { computer: Computer | null }) | null;
      const thread = await deps.prisma.thread.findFirst({
        where: { id: call.threadId, spaceId: actor.spaceId },
      });
      if (!bot?.computer || !thread) {
        getLogger().warn("live tool scope refused", {
          "bot.id": call.botId,
          "thread.id": call.threadId,
          "space.id": actor.spaceId,
        });
        return undefined;
      }
      const run = await openToolRun(deps, actor, call);
      const scopeDeps = withRunLease(deps, run.id, {
        owner: LIVE_TOOL_LEASE_OWNER,
        fence: 1,
      });
      const ctx = await buildToolContext(scopeDeps, {
        actor,
        call,
        bot,
        thread,
        run,
        tools: liveCallTools({
          disabledBuiltinTools: bot.disabledBuiltinTools ?? undefined,
          semanticMemory: await memoryCapability(deps, actor.spaceId),
        }),
        approval: input.approval,
        signal: input.signal,
      });
      return {
        runId: run.id,
        applyTool: (name, args, executionId) =>
          applyTool(ctx, name, args, executionId, undefined, undefined),
        finish: () => finishToolRun(deps, call, run),
      };
    },

    async cancel({ callId, spaceId }) {
      await deps.prisma.run.updateMany({
        where: {
          spaceId,
          clientNonce: liveToolRunClientNonce(callId),
          status: "waiting_input",
        },
        data: { status: "cancelled", completedAt: new Date(), leaseOwner: null },
      });
    },
  };
}

async function memoryCapability(deps: ExecutorDeps, spaceId: string) {
  const configured = await deps.memoryProviders.resolve(spaceId);
  return configured
    ? {
        forgets: Boolean(configured.provider.forget),
        reflects: Boolean(configured.provider.reflect),
      }
    : undefined;
}

/**
 * The call's run row, waiting on nobody: the run starter only dispatches a run whose
 * `wakeAt` has passed, and this row has none, so no worker turns the call's tools into a
 * turn. Its backup job, keyed to the call, is the row's only end besides the call's own.
 */
async function openToolRun(
  deps: ExecutorDeps,
  actor: { userId: string; spaceId: string },
  call: { callId: string; threadId: string; botId: string },
): Promise<Run> {
  const clientNonce = liveToolRunClientNonce(call.callId);
  const existing = await deps.prisma.run.findFirst({
    where: { spaceId: actor.spaceId, clientNonce, status: "waiting_input" },
  });
  if (existing) return existing;
  // The row, its task and the backup job that ends them if the call's process dies commit
  // together, so a crash cannot leave a row with no end and no job to end it.
  return deps.prisma.$transaction(async (tx) => {
    const task = await tx.task.create({
      data: {
        spaceId: actor.spaceId,
        botId: call.botId,
        threadId: call.threadId,
        userId: actor.userId,
        prompt: LIVE_TASK_PROMPT,
        status: "queued",
      },
    });
    const run = await tx.run.create({
      data: {
        spaceId: actor.spaceId,
        botId: call.botId,
        threadId: call.threadId,
        taskId: task.id,
        userId: actor.userId,
        status: "waiting_input",
        trigger: "user",
        clientNonce,
        leaseOwner: LIVE_TOOL_LEASE_OWNER,
        leaseFence: 1,
      },
    });
    await deps.jobs.enqueueIn(
      tx as JobTransaction,
      liveToolsExpireJob(call.callId, new Date(Date.now() + LIVE_TOOL_ROW_TIMEOUT_MS)),
    );
    return run;
  });
}

/**
 * Completes the run and its task when the call ends, so neither row is left hanging and the
 * backup job that would have ended them has nothing left to do.
 */
async function finishToolRun(
  deps: ExecutorDeps,
  call: { callId: string },
  run: Run,
): Promise<void> {
  const finished = await deps.prisma.run.updateMany({
    where: { id: run.id, status: "waiting_input", leaseOwner: LIVE_TOOL_LEASE_OWNER },
    data: { status: "completed", completedAt: new Date(), leaseOwner: null },
  });
  await deps.jobs.cancel(liveToolsExpireJobKey(call.callId));
  if (finished.count !== 1) return;
  await bestEffort(
    "completing the call's tool task",
    deps.prisma.task.updateMany({ where: { id: run.taskId }, data: { status: "completed" } }),
  );
}

/**
 * Ends a live call's tool row and its task, for the call that never ended: the row waits on
 * nobody, so this job is its only end besides the call's own. The row's nonce names one
 * call, so it is matched on that alone.
 */
export async function expireLiveToolScope(
  deps: Pick<ExecutorDeps, "prisma">,
  input: { callId: string },
): Promise<void> {
  const run = await deps.prisma.run.findFirst({
    where: { clientNonce: liveToolRunClientNonce(input.callId), status: "waiting_input" },
    select: { id: true, taskId: true },
  });
  if (!run) return;
  await deps.prisma.$transaction(async (tx) => {
    const cancelled = await tx.run.updateMany({
      where: { id: run.id, status: "waiting_input", leaseOwner: LIVE_TOOL_LEASE_OWNER },
      data: { status: "cancelled", completedAt: new Date(), leaseOwner: null },
    });
    if (cancelled.count !== 1) return;
    await tx.task.updateMany({ where: { id: run.taskId }, data: { status: "cancelled" } });
  });
}

/**
 * The scoped run context. Every field a tool, the gate or a refusal reads is filled here;
 * the model turn's own pieces (history, prompt, computer) are absent because no model runs,
 * and the computer is a refusal stub so a tool that slipped past the declarations cannot
 * reach one.
 */
async function buildToolContext(
  scopeDeps: ReturnType<typeof withRunLease>,
  input: {
    actor: { userId: string; spaceId: string };
    call: { callId: string; threadId: string; botId: string };
    bot: Bot & { computer: Computer | null };
    thread: Thread;
    run: Run;
    tools: ConnectorTool[];
    approval: LiveToolApproval;
    signal: AbortSignal;
  },
) {
  const { bot, thread, run, tools, approval, signal } = input;
  const task = await scopeDeps.prisma.task.findUniqueOrThrow({ where: { id: run.taskId } });
  const abortController = new AbortController();
  signal.addEventListener("abort", () => abortController.abort(), { once: true });
  // Nothing stops the model here, because no model runs: only the call's own end aborts,
  // and that must end the tools too, so this one stays un-aborted.
  const runtimeAbortController = new AbortController();
  const runSecrets = [...scopeDeps.secrets];
  const computer = bot.computer!;
  // No connector tools are declared to a live session, so no plugin reaches one: the map
  // below stays empty and every connector name is refused as unavailable.
  const pluginProviders: Array<{
    connectorId: string;
    provider: string;
    status: string;
    organizationId?: string | null;
  }> = [];
  const configuredMemory = await scopeDeps.memoryProviders.resolve(run.spaceId);
  const reply = await createReplyState(scopeDeps, run, runSecrets);
  const offeredNames = new Set(tools.map((tool) => tool.name));
  const ctx = {
    deps: scopeDeps,
    providers: {
      web: scopeDeps.web ?? createWebProvider(),
      mediaGeneration: scopeDeps.mediaGeneration,
      media: {},
      paidServices: scopeDeps.paidServices,
      browser:
        scopeDeps.browser ?? createBrowserProvider(undefined, { sandbox: scopeDeps.sandbox }),
      cloudAgent: scopeDeps.cloudAgent,
    },
    run,
    runId: run.id,
    workerId: LIVE_TOOL_LEASE_OWNER,
    fence: 1,
    attempt: { id: `live:${input.call.callId}` },
    bot,
    thread,
    task,
    context: {
      operationId: run.id,
      traceId: run.id,
      spaceId: run.spaceId,
      userId: run.userId,
      botId: bot.id,
      runId: run.id,
      signal: abortController.signal,
    },
    abortController,
    runtimeAbortController,
    fleetRun: {
      spaceId: run.spaceId,
      userId: run.userId,
      botId: bot.id,
      groupId: thread.groupId ?? null,
      threadId: thread.id,
      runId: run.id,
    },
    secrets: runSecrets,
    source: {
      ownerStartedRun: true,
      meetingChat: false,
      messagingChannelRun: false,
      channelId: undefined,
      historySearchBeforeSeq: Number.MAX_SAFE_INTEGER,
      myChatsAllowed: false,
      conversationThreadId: thread.id,
      voiceCall: true,
      callEndRun: false,
      // A call's request nonce is one per utterance, so this holds the tool row's own:
      // callIdFromClientNonce recovers the call's id from it, as it does from any of them.
      callClientNonce: liveToolRunClientNonce(input.call.callId),
      peerMessage: undefined,
      userComputerOwner: undefined,
      ownerComputerRoutine: false,
      replaysOutsideContent: false,
      loadsSavedContext: false,
    },
    computer: {
      stored: computer,
      mode: "team" as const,
      lease: null,
      lazy: lazyRunComputer(() => {
        throw new Error("The computer is not available in a live voice call.");
      }),
      get: () => {
        throw new Error("The computer is not available in a live voice call.");
      },
      copyEarlierFiles: () => undefined,
      checkpoint: createRunWorkspaceCheckpoint(() => Promise.resolve(), {
        id: computer.id,
        kind: computer.kind,
      }),
      hostEnvironment: undefined,
      graphical: false,
      graphicalToolsAllowed: false,
      pageBrowserAllowed: false,
      acceptsImages: false,
      modelSeesImages: false,
      heldForTakeover: false,
    },
    tools: {
      offered: tools,
      builtins: tools,
      connector: new Map(),
      // Everything the session was not declared is disabled here, so a name the live model
      // invented is refused by the same gate that refuses a tool the bot turned off.
      disabled: new Set(
        builtinAgentTools.map((tool) => tool.name).filter((name) => !offeredNames.has(name)),
      ),
      connectedPlugins: pluginProviders,
      approvedReplays: createApprovedEffectReplayQueue([]),
    },
    trust: {
      ...createRunTrustLoaders(scopeDeps, {
        run: {
          userId: run.userId,
          spaceId: run.spaceId,
          trigger: run.trigger,
          threadId: thread.id,
          sourceMessageId: run.sourceMessageId,
        },
        runId: run.id,
        botId: bot.id,
        taskPrompt: task.prompt,
        ownerStartedRun: true,
        messagingChannelRun: false,
        sourceMessage: null,
        connectedPlugins: pluginProviders,
      }),
      searchResultUrls: new Set<string>(),
    },
    memory: {
      semantic: configuredMemory?.provider ?? null,
      scope: configuredMemory
        ? effectiveMemoryScope(bot.memoryScope, configuredMemory.defaultScope)
        : null,
    },
    scripted: false,
    script: undefined,
    allowSilentEmptyRun: true,
    groupReplyOptional: false,
    emptyResponseText: undefined,
    // The caller hears the session's words, which the transcript sink already persists, so
    // nothing a tool wrote mid-turn is promoted into the thread as a second reply.
    replyMode: "chat" as const,
    liveApproval: approval,
    state: {
      lease: {
        valid: true,
        completed: false,
        retainComputer: false,
        renewedAt: Date.now(),
        handedBack: false,
      },
      computerUse: { reason: "none" as const, tool: undefined, screenRelease: undefined },
      runningHelpers: new Map(),
      reply,
      approval: { pausePending: false, request: undefined },
      effects: {
        counts: new Map<string, number>(),
        consumedIds: new Set<string>(),
        occurrences: [],
        restoredPending: undefined,
        pendingTurnCheckpoints: new Map(),
        storedTurnCheckpoint: false,
      },
      screen: {
        lastFrameId: undefined,
        unchangedVisualStreak: { count: 0 },
        turn: { controlFence: undefined, mustLook: false },
      },
      toolCallStreak: { key: undefined, count: 0 },
      overLimitActionCalls: 0,
      toolResults: new Map(),
      tainted: false,
      taintedBeyondOwnComputer: false,
      outsideText: "",
      ownInstructionsBaseline: bot.instructions ?? "",
      earlierAttempt: undefined,
      walletHosts: new Set<string>(),
      vaultUses: new Set<string>(),
      handedOff: false,
      terminalCheckpointComplete: false,
    },
    settleRunningHelpers: () => Promise.resolve(),
    stopHeartbeatAfterCompletion: () => undefined,
  };
  return ctx;
}

/** The task row a live scope reads its prompt from, for the audit trail. */
export type LiveToolTask = Task;
