type DraftOrderParticipant = {
  id: string;
  name?: string | null;
  displayName?: string | null;
};

type DraftOrderStripProps = {
  participants: readonly DraftOrderParticipant[];
  pickOrder: readonly number[];
  currentPickIndex: number;
  status: string;
  isCompleted: boolean;
};

export function DraftOrderStrip({
  participants,
  pickOrder,
  currentPickIndex,
  status,
  isCompleted,
}: DraftOrderStripProps) {
  const positionCount = participants.length;
  if (positionCount === 0) return null;

  const displayPickIndex = isCompleted
    ? pickOrder.length - 1
    : Math.max(0, Math.min(currentPickIndex, pickOrder.length - 1));
  const roundNumber = pickOrder.length > 0
    ? Math.floor(displayPickIndex / positionCount) + 1
    : 1;
  const roundStart = (roundNumber - 1) * positionCount;
  const roundEnd = Math.min(roundStart + positionCount, pickOrder.length);
  const roundPicks = pickOrder.slice(roundStart, roundEnd);
  const isForward = roundPicks.length > 1
    ? roundPicks[1] > roundPicks[0]
    : roundNumber % 2 === 1;
  const completedUntil = isCompleted
    ? roundEnd
    : Math.min(Math.max(currentPickIndex, roundStart), roundEnd);
  const completedPositions = new Set(pickOrder.slice(roundStart, completedUntil));
  const activePosition = status === "drafting" && !isCompleted &&
    Number.isInteger(currentPickIndex) &&
    currentPickIndex >= 0 &&
    currentPickIndex < pickOrder.length
    ? pickOrder[currentPickIndex]
    : null;

  return (
    <section
      aria-label="Pořadí hráčů"
      className="min-w-0 rounded-2xl border border-slate-800 bg-slate-950/60 p-3 sm:p-4"
    >
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="text-xs font-bold uppercase tracking-[0.2em] text-slate-400">
          Pořadí hráčů
        </h3>
        <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
          <span>Kolo {roundNumber}</span>
          <span
            aria-label={isForward ? "Směr výběru zleva doprava" : "Směr výběru zprava doleva"}
            className="text-lg leading-none text-[#8ef0b5]"
          >
            {isForward ? "→" : "←"}
          </span>
        </div>
      </div>

      <div className="overflow-x-auto overscroll-x-contain">
        <ol
          className="grid gap-1.5"
          style={{
            gridTemplateColumns: `repeat(${positionCount}, minmax(0, 1fr))`,
            minWidth: `${positionCount * 76}px`,
          }}
        >
          {participants.map((participant, index) => {
            const isCurrent = activePosition === index;
            const hasPicked = completedPositions.has(index);
            const state = isCurrent ? "current" : hasPicked ? "picked" : "waiting";
            const tileStyle = isCurrent
              ? "border-[#18C964] bg-[#18C964] text-slate-950"
              : hasPicked
                ? "border-slate-700 bg-slate-800 text-slate-300"
                : "border-slate-800 bg-slate-900 text-slate-400";
            const participantName =
              participant.displayName?.trim() ||
              participant.name?.trim() ||
              `Účastník ${index + 1}`;

            return (
              <li
                key={`${participant.id}-${index}`}
                aria-current={isCurrent ? "step" : undefined}
                data-draft-order-position={index + 1}
                data-draft-order-state={state}
                className={`relative flex min-w-0 flex-col justify-center rounded-lg border px-2 py-2 ${tileStyle}`}
              >
                <span className="text-[10px] font-bold uppercase tracking-wide opacity-75">
                  Pozice {index + 1}
                </span>
                <span className="truncate text-xs font-semibold" title={participantName}>
                  {participantName}
                </span>
                {hasPicked && !isCurrent ? (
                  <span
                    aria-label="Výběr dokončen"
                    className="absolute right-1.5 top-1 text-[10px] font-black"
                  >
                    ✓
                  </span>
                ) : null}
              </li>
            );
          })}
        </ol>
      </div>
    </section>
  );
}
