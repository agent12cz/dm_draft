"use client";

import { useEffect, useState } from "react";
import {
  getParticipantDrawTimeline,
  getShufflingParticipants,
  PARTICIPANT_DRAW_REVEAL_MS,
  PARTICIPANT_DRAW_RESULT_MS,
  PARTICIPANT_DRAW_SHUFFLE_MS,
} from "@/lib/participantDraw";

type DrawParticipant = {
  id: string;
  name: string;
  displayName?: string;
};

export function ParticipantDrawReveal({
  participants,
  startedAtMs,
  pending = false,
  pendingStartedAtMs = null,
}: {
  participants: DrawParticipant[];
  startedAtMs: number | null;
  pending?: boolean;
  pendingStartedAtMs?: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  const originMs = startedAtMs ?? (pending ? pendingStartedAtMs : null);
  const totalDurationMs = PARTICIPANT_DRAW_SHUFFLE_MS +
    participants.length * PARTICIPANT_DRAW_REVEAL_MS +
    PARTICIPANT_DRAW_RESULT_MS;

  useEffect(() => {
    if (originMs === null) return;
    let timeout: ReturnType<typeof setTimeout>;
    const tick = () => {
      const currentTime = Date.now();
      setNow(currentTime);
      if (pending || currentTime - originMs < totalDurationMs) {
        timeout = setTimeout(tick, 50);
      }
    };
    tick();
    return () => clearTimeout(timeout);
  }, [originMs, pending, totalDurationMs]);

  if (originMs === null) return null;
  const elapsedMs = Math.max(0, now - originMs);
  const timeline = getParticipantDrawTimeline(elapsedMs, participants.length);
  if (!pending && timeline.phase === "complete") return null;

  const isShuffling = pending || timeline.phase === "shuffle";
  const visibleParticipants = isShuffling
    ? getShufflingParticipants(participants, elapsedMs)
    : participants;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/90 p-3 backdrop-blur-md sm:p-6">
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Losování pořadí účastníků"
        className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[#18C964]/40 bg-slate-900 shadow-[0_0_70px_rgba(24,201,100,0.18)]"
      >
        <header className="border-b border-slate-700/80 px-5 py-5 text-center sm:px-8 sm:py-7">
          <p className="text-xs font-bold uppercase tracking-normal text-[#18C964]">
            DM Draft · Losování pořadí
          </p>
          <h2 className="mt-2 text-2xl font-black text-white sm:text-4xl">
            {isShuffling ? "Mícháme pozice" : timeline.phase === "result" ? "Pořadí vylosováno" : "Odhalujeme pořadí"}
          </h2>
          <p className="mt-2 text-sm text-slate-400">
            {pending
              ? "Bezpečné losování probíhá na serveru"
              : isShuffling
                ? "Každá pozice má stejnou šanci"
                : timeline.phase === "result"
                  ? "Výsledek je uložený a platí pro tento draft"
                  : "Od poslední pozice k první"}
          </p>
        </header>

        <div className="grid min-h-0 grid-cols-1 gap-2 overflow-y-auto p-3 sm:grid-cols-2 sm:gap-3 sm:p-5">
          {visibleParticipants.map((participant, index) => {
            const revealed = !isShuffling && index >= participants.length - timeline.revealedCount;
            const highlighted = !isShuffling && timeline.highlightedIndex === index;
            const participantName = participant.displayName || participant.name || `Účastník ${index + 1}`;

            return (
              <div
                key={participant.id}
                className={`flex min-h-12 items-center gap-3 rounded-xl border px-3 py-2 transition-all duration-300 sm:min-h-14 sm:px-4 ${
                  highlighted
                    ? "scale-[1.02] border-[#18C964] bg-[#18C964]/15 shadow-[0_0_24px_rgba(24,201,100,0.22)]"
                    : revealed || isShuffling
                      ? "border-slate-700 bg-slate-950/70"
                      : "border-slate-800 bg-slate-950/40"
                }`}
              >
                <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-sm font-black ${
                  revealed ? "bg-[#18C964] text-slate-950" : "bg-slate-800 text-slate-500"
                }`}>
                  {isShuffling ? "·" : revealed ? index + 1 : "?"}
                </span>
                <span className={`min-w-0 flex-1 truncate font-semibold ${
                  revealed ? "text-white" : isShuffling ? "text-slate-200" : "text-slate-600"
                }`}>
                  {isShuffling || revealed ? participantName : "Čeká na odhalení"}
                </span>
                {highlighted ? <span className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-[#18C964]" /> : null}
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}