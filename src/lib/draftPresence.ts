export const DRAFT_PRESENCE_HEARTBEAT_MS = 90_000;
export const DRAFT_PRESENCE_STALE_AFTER_MS = 180_000;

export type DraftPresenceRecord = {
  userId: string;
  lastSeenAtMs: number;
};

export type ParticipantPresenceStatus = "waiting" | "connected" | "disconnected";

export function getParticipantPresenceStatus(
  userId: string,
  presenceRecords: readonly DraftPresenceRecord[],
  now: number,
): ParticipantPresenceStatus {
  if (!userId) return "waiting";

  const participantRecords = presenceRecords.filter((record) => record.userId === userId);
  if (participantRecords.length === 0) return "waiting";

  return participantRecords.some((record) =>
    Number.isFinite(record.lastSeenAtMs) && now - record.lastSeenAtMs <= DRAFT_PRESENCE_STALE_AFTER_MS,
  )
    ? "connected"
    : "disconnected";
}