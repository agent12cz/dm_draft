import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  DRAFT_PRESENCE_STALE_AFTER_MS,
  getParticipantPresenceStatus,
} from "../src/lib/draftPresence.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/app/draft/[code]/page.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(`${source}\nexport { DraftDetailPageContent as TestContent };`, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
}).outputText;

const now = Date.now();
let fixture;
let presenceFixture = [];
let stateIndex = 0;
let captureEffects = false;
let snapshotListener;
let snapshotDraft;
let resultsTab = "teams";
let accessCallCount = 0;
let testRole = "admin";
const effects = [];
const autoPickCalls = [];
const hooks = {
  useState(initial) {
    const index = stateIndex++;
    const overrides = [
      fixture,
      presenceFixture,
      now,
      false,
      now,
      fixture.participants.map((participant) => participant.name),
    ];
    const isResultsTab = initial === "teams";
    return [isResultsTab ? resultsTab : index < overrides.length ? overrides[index] : typeof initial === "function" ? initial() : initial,
      (value) => { if (index === 0) snapshotDraft = value; if (isResultsTab) resultsTab = value; }];
  },
  useEffect(callback) { if (captureEffects) effects.push(callback); },
  useRef: (initial) => ({ current: initial }),
  useMemo: (callback) => callback(),
  useCallback: (callback) => callback,
};
const container = ({ children, className }) => React.createElement("div", { className }, children);
const chat = () => React.createElement("div", { "data-test": "chat" }, "Chat placeholder");
const testModule = { exports: {} };
runInNewContext(compiled, {
  module: testModule,
  exports: testModule.exports,
  require(name) {
    if (name === "react") return hooks;
    if (name === "next/link") return { __esModule: true, default: container };
    if (name === "next/navigation") return { useParams: () => ({ code: "TEST" }) };
    if (name === "@/components/AuthProvider") return {
      useAuth: () => ({
        user: { uid: testRole, getIdToken: async () => "test-token" },
        profile: { role: testRole },
      }),
    };
    if (name === "@/components/DraftChat") return { DraftChat: chat };
    if (name === "@/components/ParticipantDrawReveal") return {
      ParticipantDrawReveal: ({ participants, startedAtMs, pending }) => React.createElement(
        "div",
        { "data-test": "participant-draw-reveal", "data-started-at": startedAtMs, "data-pending": pending },
        participants.length,
      ),
    };
    if (name === "@/components/Navbar") return { Navbar: () => null };
    if (name === "@/components/PageContainer") return { PageContainer: container };
    if (name === "@/components/Card") return { Card: container };
    if (name === "@/app/auth-guard") return { __esModule: true, default: container };
    if (name === "@/lib/firebase") return { getFirebaseClient: async () => ({ db: {}, firestoreApi: {
      doc: () => "draft",
      onSnapshot: (_ref, callback) => { snapshotListener = callback; return () => {}; },
    } }) };
    if (name === "@/lib/firestoreWorker") return {
      callFirestoreWorker: async () => ({}),
      getDraftPrivateAccess: async () => {
        accessCallCount += 1;
        return {
          authorized: true,
          role: testRole === "superadmin" ? "superadmin" : "owner",
          participants: fixture?.participants ?? [],
        };
      },
    };
    if (name === "@/lib/instantAutoPick") return {
      startInstantAutoPick: (options) => {
        autoPickCalls.push(options);
        return () => {};
      },
    };
    if (name === "@/lib/turnCountdown") return {
      getTurnKey: (draftId, pickIndex, startedAt) => `${draftId}-${pickIndex}-${startedAt}`,
    };
    if (name === "@/lib/draftPresence") return {
      DRAFT_PRESENCE_STALE_AFTER_MS,
      getParticipantPresenceStatus,
    };
    if (name === "@/lib/snakeDraft") return { normalizeDraftItem: (item) => item };
    if (name.startsWith("@/lib/")) return {};
    return require(name);
  },
  console,
  Date,
  Intl,
  Map,
  Set,
});

function createDraft(picks) {
  const teams = Array.from({ length: 32 }, (_, index) => ({
    id: `team-${index + 1}`, name: `Tým ${index + 1}`, sport: "NHL", logo: "",
  }));
  const pickOrder = Array.from({ length: 32 }, (_, index) => {
    const round = Math.floor(index / 8);
    return round % 2 === 0 ? index % 8 : 7 - index % 8;
  });
  const participants = Array.from({ length: 8 }, (_, index) => ({
    id: `participant-${index}`, name: `Hráč ${index + 1}`, userId: `player-${index}`, status: "ready", picks: [],
  }));
  const history = teams.slice(0, picks).map((team, index) => {
    const participantIndex = pickOrder[index];
    participants[participantIndex].picks.push(team.id);
    return { type: "pick", participantIndex, itemId: team.id };
  });
  return {
    id: "TEST", code: "TEST", title: "Testovací draft", sport: "NHL",
    status: picks === 32 ? "completed" : "drafting",
    participantCount: 8, participants, currentPickIndex: picks, pickOrder,
    draftItems: teams, availableItemIds: teams.slice(picks).map((team) => team.id),
    history, turnDurationSeconds: 30, turnStartedAt: { toDate: () => new Date(now) },
    productName: "Box A", productSeason: "2025/26", productPrice: 100,
    boxCount: 2, boxPrice: 100, margin: 20, targetBreakPrice: 220,
    boxes: [
      { productName: "Box A", productSeason: "2025/26", boxCount: 1, boxPrice: 100, productImageUrl: "/box-a.png" },
      { productName: "Box B", productSeason: "2024/25", boxCount: 1, boxPrice: 100, productImageUrl: "/box-b.png" },
    ],
  };
}

function render(picks, boxes, status) {
  fixture = createDraft(picks);
  if (boxes !== undefined) fixture.boxes = boxes;
  if (status !== undefined) fixture.status = status;
  stateIndex = 0;
  return renderToStaticMarkup(React.createElement(testModule.exports.TestContent));
}

const active = render(10);
assert.match(active, /NA TAHU/);
assert.match(active, /Hráč 6/);
assert.match(active, /Tah 11 z 32/);
assert.match(active, /30 s/);
assert.match(active, /Tým 10/);
assert.equal((active.match(/data-test="chat"/g) ?? []).length, 1);
assert.ok(active.indexOf("data-test=\"chat\"") < active.indexOf("Účastníci</h2>"));
assert.doesNotMatch(active, /Vrátit poslední tah/);
assert.match(active, /Přeskočit účastníka/);
assert.doesNotMatch(active, /Vybrat tým za aktuálního účastníka|Dostupné týmy/);
for (let index = 1; index <= 8; index += 1) assert.match(active, new RegExp(`Hráč ${index}`));
assert.match(active, /src="\/box-a\.png"[^>]*object-contain/);
assert.match(active, /src="\/box-b\.png"[^>]*object-contain/);
assert.match(active, /Box A/);
assert.match(active, /Box B/);
console.log("✓ Eight-player active draft shows the current turn, timer, last pick, chat, controls and full box images");

fixture = createDraft(10);
fixture.participantOrderDrawn = true;
fixture.participantDrawStartedAt = { toDate: () => new Date(now - 3000) };
stateIndex = 0;
const drawnMarkup = renderToStaticMarkup(React.createElement(testModule.exports.TestContent));
assert.match(drawnMarkup, /data-test="participant-draw-reveal" data-started-at="[0-9]+" data-pending="false"/);
console.log("✓ Organizer room passes the persisted draw timestamp to the shared reveal overlay after reload");

assert.match(active, /role="tablist" aria-label="Přehled výběrů"/);
assert.match(active, /id="admin-teams-panel" aria-labelledby="admin-teams-tab"(?! hidden)/);
assert.match(active, /id="admin-history-panel" aria-labelledby="admin-history-tab" hidden/);
resultsTab = "history";
const historyTab = render(10);
assert.match(historyTab, /id="admin-history-panel" aria-labelledby="admin-history-tab"(?! hidden)/);
assert.match(historyTab, /id="admin-teams-panel" aria-labelledby="admin-teams-tab" hidden/);
const historyPanel = historyTab.slice(historyTab.indexOf('id="admin-history-panel"'));
assert.ok(historyPanel.indexOf("Tým 10") < historyPanel.indexOf("Tým 9"));
assert.match(historyPanel, /Tah 10[\s\S]*?Tým 10/);
assert.match(historyPanel, /Tah 1[\s\S]*?Tým 1/);
resultsTab = "teams";
assert.equal((active.match(/data-participant-accordion="true"/g) ?? []).length, 8);
assert.doesNotMatch(active, /<details[^>]*data-participant-accordion[^>]* open/);
const accordion = active.match(/<details[^>]*data-participant-accordion[^>]*>([\s\S]*?)<\/details>/)?.[1];
assert.match(accordion, /<summary[\s\S]*?Hráč 1[\s\S]*?Čeká na připojení[\s\S]*?1 týmů[\s\S]*?<\/summary>/);
assert.doesNotMatch(accordion.match(/<summary[\s\S]*?<\/summary>/)?.[0] ?? "", /Posunout|Přiřadit|Vygenerovat/);
assert.match(accordion, /aria-label="Posunout účastníka 1 nahoru"[^>]*disabled=""/);
assert.match(accordion, /placeholder="Jméno účastníka 1" disabled=""/);
assert.match(accordion, /Vygenerovat PIN/);
assert.doesNotMatch(source, /handleUndoLastAction|Vrátit poslední tah/);
const waiting = render(0, undefined, "waiting");
assert.match(waiting, /placeholder="Jméno účastníka 1"(?! disabled="")/);
assert.doesNotMatch(waiting, /aria-label="Posunout účastníka 1 dolů"[^>]*disabled=""/);
assert.doesNotMatch(waiting, /<button[^>]*disabled=""[^>]*>\s*Přiřadit uživatele/);
console.log("✓ Results share two switchable panels; participant accordions start closed and retain controls with post-start locks");

presenceFixture = [{ userId: "player-0", lastSeenAtMs: now }];
fixture = createDraft(10);
fixture.participants[1].userId = "player-0";
stateIndex = 0;
const connectedMarkup = renderToStaticMarkup(React.createElement(testModule.exports.TestContent));
assert.equal((connectedMarkup.match(/>Připojen<\/span>/g) ?? []).length, 2);

presenceFixture = [{ userId: "player-0", lastSeenAtMs: now - DRAFT_PRESENCE_STALE_AFTER_MS - 1 }];
fixture = createDraft(10);
stateIndex = 0;
const disconnectedMarkup = renderToStaticMarkup(React.createElement(testModule.exports.TestContent));
assert.match(disconnectedMarkup, /Hráč 1[\s\S]*?>Odpojen<\/span>/);
assert.equal(getParticipantPresenceStatus("player-0", [
  { userId: "player-0", lastSeenAtMs: now - DRAFT_PRESENCE_STALE_AFTER_MS - 1 },
  { userId: "player-0", lastSeenAtMs: now },
], now), "connected");
presenceFixture = [];
console.log("✓ Organizer shows waiting, live and stale presence correctly; multiple positions/windows share one UID status");

const completed = render(32);
assert.match(completed, /<div class="print-draft-page min-h-screen text-slate-100">/);
assert.equal((completed.match(/class="print-results hidden"/g) ?? []).length, 1);
const printResults = completed.slice(completed.indexOf('<section class="print-results hidden"'));
assert.equal((printResults.match(/class="print-participant"/g) ?? []).length, 8);
for (let index = 1; index <= 32; index++) assert.ok(printResults.includes(`Tým ${index}`));
assert.match(completed, /Draft dokončen/);
assert.match(completed, /Dokončené výběry: 32 z 32/);
assert.match(completed, /Tým 32/);
assert.doesNotMatch(completed, /Vrátit poslední tah/);
assert.doesNotMatch(completed, /Přeskočit účastníka|Vybrat tým za aktuálního účastníka|Dostupné týmy|>Změnit<\/button>/);
assert.doesNotMatch(completed, /Tah 33 z 32|Kolo 5/);
assert.equal((completed.match(/data-test="chat"/g) ?? []).length, 1);
console.log("✓ Completed 32-pick draft keeps chat without undo or unavailable pick and replacement actions");

resultsTab = "history";
const completedHistoryMarkup = render(32);
const completedHistory = completedHistoryMarkup.slice(completedHistoryMarkup.indexOf('id="admin-history-panel"'));
assert.match(completedHistory, /Tah 32[\s\S]*?Tým 32/);
assert.match(completedHistory, /Tah 1[\s\S]*?Tým 1/);
assert.ok(completedHistory.indexOf("Tým 32") < completedHistory.indexOf("Tým 31"));
resultsTab = "teams";
console.log("✓ Admin history keeps the newest pick first and numbers a 32-team draft from pick 1 through pick 32");

for (const [boxes, expected] of [
  [[{ productName: "Jeden box", productSeason: "2025/26", boxCount: 1, boxPrice: 999 }], ["Celkem: 1 box", "1× Jeden box", "2025/26"]],
  [[{ productName: "Stejné boxy", productSeason: "2024/25", boxCount: 3, boxPrice: 999 }], ["Celkem: 3 boxy", "3× Stejné boxy", "2024/25"]],
  [[{ productName: "Box A", productSeason: "2025/26", boxCount: 2, boxPrice: 999 }, { productName: "Box B", productSeason: "2023/24", boxCount: 3, boxPrice: 888 }], ["Celkem: 5 boxů", "2× Box A", "2025/26", "3× Box B", "2023/24"]],
  [[], ["Celkem: 2 boxy", "2× Box A", "2025/26"]],
]) {
  const print = render(10, boxes).match(/<section class="print-break">([\s\S]*?)<\/section>/)?.[1];
  assert.ok(print);
  for (const text of expected) assert.ok(print.includes(text), text);
  assert.doesNotMatch(print, /Kč|Marže|999|888/);
}
console.log("✓ Print composition uses saved quantities and products, including legacy drafts, without prices");

fixture = createDraft(10);
fixture.turnStartedAt = { toDate: () => new Date(now - 10000) };
stateIndex = 0;
captureEffects = true;
renderToStaticMarkup(React.createElement(testModule.exports.TestContent));
captureEffects = false;
const cleanup = effects[0]();
for (let index = 0; index < 8; index += 1) await Promise.resolve();
assert.ok(snapshotListener);
snapshotListener({ id: "TEST", exists: () => true, data: () => fixture });
for (let index = 0; index < 8; index += 1) await Promise.resolve();
assert.ok(snapshotDraft);
const accessCallsAfterSnapshot = accessCallCount;
snapshotListener({ id: "TEST", exists: () => true, data: () => fixture });
for (let index = 0; index < 8; index += 1) await Promise.resolve();
assert.equal(accessCallCount, accessCallsAfterSnapshot);
fixture = snapshotDraft;
stateIndex = 0;
const snapshotMarkup = renderToStaticMarkup(React.createElement(testModule.exports.TestContent));
assert.match(snapshotMarkup, /20 s/);
cleanup();
console.log("✓ Admin countdown reads the turn start timestamp and identical snapshots do not repeat draft.access");

for (testRole of ["organizer", "superadmin"]) {
  fixture = createDraft(10);
  fixture.turnStartedAt = { toDate: () => new Date(now - 31_000) };
  stateIndex = 0;
  effects.length = 0;
  captureEffects = true;
  renderToStaticMarkup(React.createElement(testModule.exports.TestContent));
  captureEffects = false;
  const autoPickEffect = effects.find((effect) => effect.toString().includes("startInstantAutoPick"));
  assert.ok(autoPickEffect, "manager room registers the shared instant autopick effect");
  const callCountBefore = autoPickCalls.length;
  autoPickEffect();
  assert.equal(autoPickCalls.length, callCountBefore + 1);
  const options = autoPickCalls.at(-1);
  assert.equal(options.draftId, "TEST");
  assert.equal(options.currentPickIndex, 10);
  assert.equal(options.turnKey, `TEST-10-${now - 31_000}`);
  assert.equal(await options.getIdToken(false), "test-token");
}
console.log("✓ Expired manager-room turns immediately use the shared autopick trigger for organizers and superadmins");
