import { useLingui } from "@lingui/react/macro";
import { Button } from "@rakazo/ui-web";
import { MicOff, Phone, PhoneOff, PhoneOutgoing } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { LiveCall, LiveTranscript } from "../../../lib/calls/live-audio";
import {
  BargeInDetector,
  LiveAudioPlayer,
  liveCallWithAudio,
  openMicrophone,
  SpeechEndDetector,
} from "../../../lib/calls/live-audio";

/**
 * One live voice call: microphone audio streams to the voice session and spoken audio
 * streams back, so nobody waits on a transcribe-and-synthesize round trip. Barge-in
 * stops the playback mid-sentence. The session lives for as long as this screen.
 */
export function LiveCallOverlay({ callId, onClose }: { callId?: string; onClose: () => void }) {
  // No clock state: the connecting line and live line are plain copy.
  const { t } = useLingui();
  const [status, setStatus] = useState<"connecting" | "live" | "ended">("connecting");
  const [transcript, setTranscript] = useState<LiveTranscript[]>([]);
  const [muted, setMuted] = useState(false);
  const [detail, setDetail] = useState("");
  const callRef = useRef<LiveCall | undefined>(undefined);
  const micRef = useRef<{ close(): void } | undefined>(undefined);
  const playerRef = useRef<LiveAudioPlayer | undefined>(undefined);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  useEffect(() => {
    const player = new LiveAudioPlayer();
    playerRef.current = player;
    let disposed = false;
    const shutdown = () => {
      micRef.current?.close();
      callRef.current?.close();
      player.close();
    };
    // Transcript fragments arrive several times a second while someone speaks; they grow
    // the current turn's line, and a completed or interrupted turn starts a new one.
    let turnEnded = true;
    const call = liveCallWithAudio(
      { callId },
      {
        onReady: (provider) => setDetail(provider),
        onTranscript: (entry) => {
          // The caller's own words arriving while the bot is sounding is a barge-in,
          // whether or not any level detector noticed first.
          if (entry.side === "user" && player.isPlaying()) callRef.current?.interrupt();
          setTranscript((entries) => {
            const last = entries[entries.length - 1];
            if (!turnEnded && last?.side === entry.side) {
              return [...entries.slice(0, -1), { ...last, text: last.text + entry.text }];
            }
            turnEnded = false;
            return [...entries, entry].slice(-200);
          });
        },
        onTurnComplete: () => {
          turnEnded = true;
        },
        onInterrupted: () => {
          turnEnded = true;
          player.flush();
        },
        onClosed: (reason) => {
          shutdown();
          setStatus("ended");
          setDetail(reason ?? "");
        },
        onError: (message) => {
          shutdown();
          setStatus("ended");
          setDetail(message);
        },
      },
      player,
    );
    callRef.current = call;
    const bargeIn = new BargeInDetector();
    const speechEnd = new SpeechEndDetector();
    void openMicrophone((pcm) => {
      if (mutedRef.current) return;
      call.sendAudio(pcm);
      if (bargeIn.feed(pcm, player.isPlaying())) call.interrupt();
      // Hybrid end-of-turn: sustained quiet after speech finalizes the turn at once
      // instead of waiting out the session's own silence window. Not fed while the bot
      // sounds, so its own echo never registers as the caller speaking.
      if (!player.isPlaying() && speechEnd.feed(pcm)) call.endTurn();
    })
      .then((mic) => {
        if (disposed) mic.close();
        else micRef.current = mic;
        setStatus("live");
      })
      .catch((error: unknown) => {
        shutdown();
        setStatus("ended");
        // Only a refused or missing microphone is a permission problem; anything else
        // (a blocked capture module, no audio device) should say what actually failed.
        setDetail(
          error instanceof DOMException &&
            (error.name === "NotAllowedError" || error.name === "NotFoundError")
            ? t`Microphone permission is needed for a live call.`
            : error instanceof Error && error.message
              ? error.message
              : t`The microphone could not be opened.`,
        );
      });
    return () => {
      disposed = true;
      shutdown();
    };
  }, []);

  const hangUp = () => {
    micRef.current?.close();
    callRef.current?.close();
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-6 bg-background/95 p-6">
      <div className="flex size-16 items-center justify-center rounded-full bg-muted">
        <Phone size={22} strokeWidth={1.8} className="text-foreground" />
      </div>
      <div className="flex flex-col items-center gap-1">
        <h1 className="text-title text-foreground">
          {status === "ended" ? t`Call ended` : t`Live call`}
        </h1>
        <p className="text-body text-muted-foreground">
          {status === "connecting" && t`Connecting…`}
          {status === "live" && t`Listening. Interrupt any time by talking.`}
          {status === "ended" && (detail || "")}
        </p>
      </div>
      <div
        className="flex max-h-64 w-full max-w-xl flex-col gap-1 overflow-y-auto rounded-lg border border-border bg-card p-4 text-body"
        aria-live="polite"
      >
        {transcript.map((entry, index) => (
          <p
            key={`${entry.side}-${index}`}
            className={entry.side === "user" ? "text-foreground" : "text-muted-foreground"}
            dir="auto"
          >
            {entry.text}
          </p>
        ))}
      </div>
      <div className="flex items-center gap-3">
        <Button
          variant="outline"
          size="icon"
          aria-label={muted ? t`Unmute microphone` : t`Mute microphone`}
          aria-pressed={muted}
          onClick={() => setMuted((value) => !value)}
          className="rounded-full"
        >
          <MicOff size={16} strokeWidth={1.8} />
        </Button>
        <Button
          variant="destructive"
          size="icon"
          aria-label={t`End call`}
          onClick={hangUp}
          className="rounded-full"
        >
          <PhoneOff size={18} strokeWidth={1.8} />
        </Button>
      </div>
    </div>
  );
}

/** The composer's live-call trigger; hidden when no handler or while talk buttons show. */
export function LiveCallButton({ onOpen, disabled }: { onOpen?: () => void; disabled?: boolean }) {
  const { t } = useLingui();
  if (!onOpen) return null;
  return (
    <Button
      variant="outline"
      size="icon"
      aria-label={t`Start a live call`}
      disabled={disabled}
      onClick={onOpen}
      className="shrink-0 rounded-full text-foreground/75 hover:text-foreground"
    >
      <PhoneOutgoing size={16} strokeWidth={1.8} />
    </Button>
  );
}
