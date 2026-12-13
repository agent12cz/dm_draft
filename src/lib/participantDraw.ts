import { callFirestoreWorker } from "@/lib/firestoreWorker";

type Participant = { id: string };

export const PARTICIPANT_DRAW_SHUFFLE_MS = 6000;
export const PARTICIPANT_DRAW_REVEAL_MS = 800;
export const PARTICIPANT_DRAW_RESULT_MS = 5000;

export type ParticipantDrawTimeline = {
  phase: "shuffle" | "reveal" | "result" | "complete";
  revealedCount: number;
  highlightedIndex: number | null;
};

export class ParticipantDrawError extends Error {
  constructor(public readonly reason: "already-drawn" | "not-waiting" | "participants-changed" | "not-found") {
    super(reason);
  }
}

export function getParticipantDrawTimeline(elapsedMs: number, participantCount: number): ParticipantDrawTimeline {
  if (elapsedMs < PARTICIPANT_DRAW_SHUFFLE_MS) {
    return { phase: "shuffle", revealedCount: 0, highlightedIndex: null };
  }

  const revealElapsed = elapsedMs - PARTICIPANT_DRAW_SHUFFLE_MS;
  const revealDuration = participantCount * PARTICIPANT_DRAW_REVEAL_MS;
  if (revealElapsed < revealDuration) {
    const revealStep = Math.floor(revealElapsed / PARTICIPANT_DRAW_REVEAL_MS);
    return {
      phase: "reveal",
      revealedCount: revealStep + 1,
      highlightedIndex: participantCount - revealStep - 1,
    };
  }

  if (revealElapsed < revealDuration + PARTICIPANT_DRAW_RESULT_MS) {
    return { phase: "result", revealedCount: participantCount, highlightedIndex: null };
  }

  return { phase: "complete", revealedCount: participantCount, highlightedIndex: null };
}

export function getShufflingParticipants<T>(participants: readonly T[], elapsedMs: number) {
  if (participants.length < 2) return [...participants];
  const offset = Math.floor(elapsedMs / 120) % participants.length;
  return [...participants.slice(offset), ...participants.slice(0, offset)];
}

export async function drawParticipantOrder(
  draftId: string,
  participants: readonly Participant[],
) {
  await callFirestoreWorker("draft.draw", {
    draftId,
    expectedParticipantIds: participants.map((participant) => participant.id),
  });
}
