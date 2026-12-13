import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DraftOrderStrip } from "../src/components/DraftOrderStrip.tsx";

function createParticipants(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: `participant-${index + 1}`,
    name: `Hráč ${index + 1}`,
  }));
}

function render({
  participants = createParticipants(8),
  pickOrder = [...Array.from({ length: 8 }, (_, index) => index), ...Array.from({ length: 8 }, (_, index) => 7 - index), ...Array.from({ length: 8 }, (_, index) => index), ...Array.from({ length: 8 }, (_, index) => 7 - index)],
  currentPickIndex = 0,
  status = "drafting",
  isCompleted = false,
} = {}) {
  return renderToStaticMarkup(React.createElement(DraftOrderStrip, {
    participants,
    pickOrder,
    currentPickIndex,
    status,
    isCompleted,
  }));
}

function getTiles(markup) {
  return [...markup.matchAll(
    /<li\b[^>]*data-draft-order-position="(\d+)"[^>]*data-draft-order-state="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g,
  )].map(([, position, state, content]) => ({
    position: Number(position),
    state,
    content,
  }));
}

const midwayThroughFirstRound = render({ currentPickIndex: 3 });
assert.match(midwayThroughFirstRound, /Kolo 1/);
assert.match(midwayThroughFirstRound, /aria-label="Směr výběru zleva doprava"/);
assert.match(midwayThroughFirstRound, />→<\/span>/);
assert.deepEqual(getTiles(midwayThroughFirstRound).map(({ position, state }) => [position, state]), [
  [1, "picked"],
  [2, "picked"],
  [3, "picked"],
  [4, "current"],
  [5, "waiting"],
  [6, "waiting"],
  [7, "waiting"],
  [8, "waiting"],
]);
assert.equal((midwayThroughFirstRound.match(/aria-label="Výběr dokončen"/g) ?? []).length, 3);
console.log("✓ Eight positions show the current player, completed picks, and waiting players");

const startOfSecondRound = render({ currentPickIndex: 8 });
assert.match(startOfSecondRound, /Kolo 2/);
assert.match(startOfSecondRound, /aria-label="Směr výběru zprava doleva"/);
assert.deepEqual(getTiles(startOfSecondRound).map(({ position }) => position), [1, 2, 3, 4, 5, 6, 7, 8]);
assert.equal(getTiles(startOfSecondRound).find(({ state }) => state === "current")?.position, 8);

const reversedRound = render({ currentPickIndex: 10 });
assert.deepEqual(getTiles(reversedRound).map(({ position, state }) => [position, state]), [
  [1, "waiting"],
  [2, "waiting"],
  [3, "waiting"],
  [4, "waiting"],
  [5, "waiting"],
  [6, "current"],
  [7, "picked"],
  [8, "picked"],
]);
console.log("✓ The second round reverses pick state and arrow without reversing physical tile positions");

const multiPositionParticipants = createParticipants(4).map((participant, index) => ({
  ...participant,
  userId: index === 0 || index === 2 ? "same-player" : `player-${index}`,
  name: index === 0 || index === 2 ? "Karel" : participant.name,
}));
const multiPositionMarkup = render({
  participants: multiPositionParticipants,
  pickOrder: [0, 1, 2, 3, 3, 2, 1, 0],
  currentPickIndex: 0,
});
assert.equal(getTiles(multiPositionMarkup).length, 4);
assert.equal((multiPositionMarkup.match(/>Karel<\/span>/g) ?? []).length, 2);
assert.deepEqual(getTiles(multiPositionMarkup).map(({ position }) => position), [1, 2, 3, 4]);
console.log("✓ Multiple positions belonging to one player remain separate tiles");

const threePositions = render({
  participants: createParticipants(3),
  pickOrder: [0, 1, 2, 2, 1, 0],
  currentPickIndex: 4,
});
assert.match(threePositions, /Kolo 2/);
assert.match(threePositions, /aria-label="Směr výběru zprava doleva"/);
assert.deepEqual(getTiles(threePositions).map(({ position, state }) => [position, state]), [
  [1, "waiting"],
  [2, "current"],
  [3, "picked"],
]);
console.log("✓ Other position counts and reversed-round progress are supported");

const completed = render({ currentPickIndex: 32, status: "completed", isCompleted: true });
assert.match(completed, /Kolo 4/);
assert.equal(getTiles(completed).filter(({ state }) => state === "current").length, 0);
assert.equal(getTiles(completed).filter(({ state }) => state === "picked").length, 8);
console.log("✓ Completed drafts show the last round without an active position");
