import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import {
  getParticipantDrawTimeline,
  getShufflingParticipants,
} from "../src/lib/participantDraw.ts";
import { shuffleParticipantIndexes } from "../workers/firestore.ts";

function parseSource(path, kind = ts.ScriptKind.TS) {
  const text = readFileSync(new URL(path, import.meta.url), "utf8");
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

function findFunction(source, name) {
  let found;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(found, `Expected function ${name}`);
  return found;
}

function findWorkerCall(source, node) {
  const calls = [];
  function visit(current) {
    if (
      ts.isCallExpression(current) &&
      ts.isIdentifier(current.expression) &&
      current.expression.text === "callFirestoreWorker"
    ) {
      calls.push(current);
    }
    ts.forEachChild(current, visit);
  }
  visit(node);
  assert.equal(calls.length, 1, "Each helper should make exactly one Worker call");
  return calls[0];
}

function propertyNames(node) {
  assert.ok(ts.isObjectLiteralExpression(node));
  return node.properties.map((property) => {
    assert.ok(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property));
    return property.name.getText();
  });
}

const drawSource = parseSource("../src/lib/participantDraw.ts");
const drawCall = findWorkerCall(drawSource, findFunction(drawSource, "drawParticipantOrder"));
assert.equal(drawCall.arguments[0].getText(drawSource), '"draft.draw"');
assert.deepEqual(propertyNames(drawCall.arguments[1]), [
  "draftId",
  "expectedParticipantIds",
]);
assert.match(drawCall.arguments[1].getText(drawSource), /participants\.map/);
assert.doesNotMatch(findFunction(drawSource, "drawParticipantOrder").getText(drawSource), /crypto\.getRandomValues|Math\.random/);

const allFourPositionOrders = new Set();
for (let first = 0; first < 4; first += 1) {
  for (let second = 0; second < 3; second += 1) {
    for (let third = 0; third < 2; third += 1) {
      const choices = [first, second, third];
      let choiceIndex = 0;
      allFourPositionOrders.add(shuffleParticipantIndexes(4, () => choices[choiceIndex++]).join(","));
    }
  }
}
assert.equal(allFourPositionOrders.size, 24);

const randomSamples = [0xffff_ffff, 5, 2];
let randomSampleIndex = 0;
assert.deepEqual(
  shuffleParticipantIndexes(3, () => randomSamples[randomSampleIndex++]),
  [1, 0, 2],
);
assert.equal(randomSampleIndex, 3, "out-of-range uint32 values are rejected instead of modulo-biased");
assert.throws(() => shuffleParticipantIndexes(-1), RangeError);
console.log("✓ Server Fisher–Yates produces all 24 four-position permutations; CSPRNG rejection sampling avoids modulo bias");

const startSource = parseSource("../src/lib/startDraft.ts");
const startCall = findWorkerCall(startSource, findFunction(startSource, "startDraft"));
assert.equal(startCall.arguments[0].getText(startSource), '"draft.start"');
assert.deepEqual(propertyNames(startCall.arguments[1]), [
  "draftId",
  "expectedParticipants",
  "expectedTeamRanking",
  "participants",
  "teamRanking",
]);

const updateSource = parseSource("../src/lib/participantUpdate.ts");
const updateCall = findWorkerCall(updateSource, findFunction(updateSource, "commitParticipantUpdate"));
assert.equal(updateCall.arguments[0].getText(updateSource), '"draft.update"');
assert.deepEqual(propertyNames(updateCall.arguments[1]), [
  "draftId",
  "expected",
  "updates",
  "options",
]);

const createSource = parseSource("../src/lib/createDraft.ts");
const createCall = findWorkerCall(createSource, findFunction(createSource, "createDraftWithUniqueCode"));
assert.equal(createCall.arguments[0].getText(createSource), '"draft.create"');
assert.match(findFunction(createSource, "createDraftWithUniqueCode").getText(createSource), /attempt < 10/);
assert.match(findFunction(createSource, "createDraftWithUniqueCode").getText(createSource), /error\.status !== 409/);
console.log("✓ Draft creation, participant draw, start and organizer updates use guarded Worker operations");

const pageSource = parseSource("../src/app/draft/[code]/page.tsx", ts.ScriptKind.TSX);
for (const name of [
  "handleGenerateParticipantPin",
  "handleAssignUserToParticipant",
  "handleRemoveUserFromParticipant",
  "handleJoinDraftFromCode",
  "handleSaveParticipantNames",
  "handleConfirmTeamReplacement",
  "moveParticipant",
]) {
  const body = findFunction(pageSource, name).getText(pageSource);
  assert.ok(
    name === "handleJoinDraftFromCode"
      ? body.includes('callFirestoreWorker("draft.join"')
      : body.includes("commitParticipantUpdate("),
    `${name} must use the guarded Worker helper`,
  );
  assert.ok(!body.includes("firestoreApi.updateDoc("), `${name} must not write directly to Firestore`);
}
assert.ok(findFunction(pageSource, "shuffleParticipants").getText(pageSource).includes("drawParticipantOrder("));
assert.ok(pageSource.text.includes("await startDraft("));
console.log("✓ Organizer page mutations route through guarded helpers instead of direct client writes");

const participantCount = 4;
assert.equal(getParticipantDrawTimeline(5999, participantCount).phase, "shuffle");
assert.deepEqual(getParticipantDrawTimeline(6000, participantCount), {
  phase: "reveal",
  revealedCount: 1,
  highlightedIndex: 3,
});
assert.deepEqual(getParticipantDrawTimeline(6800, participantCount), {
  phase: "reveal",
  revealedCount: 2,
  highlightedIndex: 2,
});
assert.deepEqual(getParticipantDrawTimeline(8400, participantCount), {
  phase: "reveal",
  revealedCount: 4,
  highlightedIndex: 0,
});
assert.equal(getParticipantDrawTimeline(9200, participantCount).phase, "result");
assert.equal(getParticipantDrawTimeline(14200, participantCount).phase, "complete");
assert.deepEqual(getShufflingParticipants(["a", "b", "c"], 0), ["a", "b", "c"]);
assert.deepEqual(getShufflingParticipants(["a", "b", "c"], 120), ["b", "c", "a"]);
console.log("✓ Synchronized draw animation shuffles for 6 seconds, reveals last-to-first every 800 ms and holds the full result for 5 seconds");
