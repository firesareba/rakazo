import type { ComponentProps } from "react";
import { ComputerOverlay } from "./computers/computer-overlay";
import type { useComputerControls, useComputerState } from "./computers/use-computer";

/**
 * The shell's computer overlay: the chat's own screen controls, the computer's viewport and
 * the shell's teaching actions, in the one component the chat opens over itself.
 */
export function ShellComputerOverlay({
  bot,
  controls,
  viewport,
  recordingSkill,
  teachBusy,
  composerRunning,
  sending,
  sendError,
  onStopTeaching,
  onStopRun,
  onTakeControl,
  onStart,
  onRefreshTeaching,
  onClose,
}: {
  bot: NonNullable<ReturnType<typeof useComputerControls>["computerBot"]>;
  controls: ReturnType<typeof useComputerControls>;
  viewport: ComponentProps<typeof ComputerOverlay>["computerViewport"];
  recordingSkill: ComponentProps<typeof ComputerOverlay>["recordingSkill"];
  teachBusy: boolean;
  composerRunning: boolean;
  sending: boolean;
  sendError: string | null;
  onStopTeaching: () => void | Promise<void>;
  onStopRun: () => void;
  onTakeControl: () => void;
  onStart: () => void;
  onRefreshTeaching: () => Promise<void>;
  onClose: () => void;
}) {
  return (
    <ComputerOverlay
      {...controls.screenProps}
      bot={bot}
      computerViewport={viewport}
      recordingSkill={recordingSkill}
      teachBusy={teachBusy}
      hasControl={controls.hasControl}
      composerRunning={composerRunning}
      sending={sending}
      sendError={sendError}
      onStopTeaching={onStopTeaching}
      onStopRun={onStopRun}
      onRelease={(reason = "done") => controls.onReleaseComputer(bot.id, undefined, reason)}
      onTakeControl={onTakeControl}
      onStart={onStart}
      onRefreshTeaching={onRefreshTeaching}
      onClose={onClose}
    />
  );
}
