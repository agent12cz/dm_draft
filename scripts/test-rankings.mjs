import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { defaultDraftItems } from "../src/lib/snakeDraft.js";
import {
  createProductKey,
  createSportRankingKey,
  ensureAllTeamsInOrder,
  calculateCombinedTeamRanking,
  filterRankingsBySport,
} from "../src/lib/rankings.js";
import { getTeamsForSport } from "../src/lib/sportsTeams.js";

console.log("Running rankings logic unit tests...");

// Test 1: createProductKey
{
  assert.equal(createProductKey("Series One", "2026/27"), "series-one__2026-27");
  assert.equal(createProductKey("Ultimate Collection", "2025/26"), "ultimate-collection__2025-26");
  assert.equal(createProductKey("O-Pee-Chee", "2024-25"), "o-pee-chee__2024-25");
  assert.equal(createProductKey("  SP Game Used  ", "  2023/24  "), "sp-game-used__2023-24");
  console.log("✓ Test 1: createProductKey passed");
}

{
  assert.equal(createSportRankingKey("NHL", "Series One", "2026/27"), "series-one__2026-27");
  assert.equal(createSportRankingKey("NBA", "Series One", "2026/27"), "nba__series-one__2026-27");
  assert.equal(createSportRankingKey("NFL", "Series One", "2026/27"), "nfl__series-one__2026-27");
  assert.equal(createSportRankingKey("MLB", "Series One", "2026/27"), "mlb__series-one__2026-27");

  const rankings = [
    { id: "series-one__2026-27", sport: undefined, teamOrder: ["legacy-nhl"] },
    { id: "nba__series-one__2026-27", sport: "NBA", teamOrder: ["nba-atlanta-hawks"] },
  ];
  assert.deepEqual(filterRankingsBySport(rankings, "NHL").map((ranking) => ranking.id), ["series-one__2026-27"]);
  assert.deepEqual(filterRankingsBySport(rankings, "NBA").map((ranking) => ranking.id), ["nba__series-one__2026-27"]);
  assert.equal(getTeamsForSport("NHL").length, 32);
  assert.deepEqual(
    getTeamsForSport("NHL").map((team) => team.id),
    defaultDraftItems.map((team) => team.id),
  );
  assert.equal(getTeamsForSport("NBA").length, 30);
  assert.equal(getTeamsForSport("NFL").length, 32);
  assert.equal(getTeamsForSport("MLB").length, 30);
  const teamCatalogs = Object.fromEntries(
    ["NBA", "NFL", "MLB"].map((sport) => [sport, getTeamsForSport(sport)]),
  );
  const additionalTeams = Object.values(teamCatalogs).flat();
  const teamIds = additionalTeams
    .map((team) => team.id);
  assert.equal(new Set(teamIds).size, teamIds.length);
  const logoPaths = additionalTeams.map((team) => team.logo);
  assert.equal(new Set(logoPaths).size, logoPaths.length);
  for (const team of additionalTeams) {
    assert.match(team.id, new RegExp(`^${team.sport.toLowerCase()}-`));
    assert.match(team.logo, new RegExp(`^/logos/${team.sport.toLowerCase()}/[A-Z]{2,3}\\.png$`));
    assert.equal(team.logo.split("/").pop(), `${team.abbreviation}.png`);
  }

  const logoManifest = readFileSync(new URL("../LOGOS.md", import.meta.url), "utf8");
  for (const [sport, teams] of Object.entries(teamCatalogs)) {
    const section = logoManifest.split(`## ${sport}\n`)[1]?.split("\n## ")[0];
    assert.ok(section, `Missing ${sport} section in LOGOS.md`);
    const rows = [...section.matchAll(/^\| ([^|]+) \| ([A-Z]{2,3}) \| `([^`]+)` \|$/gm)];
    assert.equal(rows.length, teams.length, `${sport} manifest count`);
    assert.deepEqual(
      rows.map(([, name, abbreviation, filename]) => ({ name, abbreviation, filename })),
      teams.map((team) => ({
        name: team.name,
        abbreviation: team.abbreviation,
        filename: `${team.abbreviation}.png`,
      })),
    );
  }
  console.log("✓ Sport ranking keys, legacy NHL fallback and independent team catalogs");
}

// Test 2: ensureAllTeamsInOrder
{
  const partial = ["edmonton-oilers", "colorado-avalanche"];
  const full = ensureAllTeamsInOrder(partial);
  assert.equal(full.length, 32);
  assert.equal(full[0], "edmonton-oilers");
  assert.equal(full[1], "colorado-avalanche");
  const set = new Set(full);
  assert.equal(set.size, 32);
  console.log("✓ Test 2: ensureAllTeamsInOrder passed");
}

{
  for (const teamCount of [14, 30, 32]) {
    const teams = Array.from({ length: teamCount }, (_, index) => ({
      id: `sport-team-${index + 1}`,
      name: `Sport Team ${index + 1}`,
      sport: "Test Sport",
      logo: "",
    }));
    const order = ensureAllTeamsInOrder(
      teams.slice(0, -1).map((team) => team.id).reverse(),
      teams,
    );
    const ranking = calculateCombinedTeamRanking(
      [{
        productName: "Test Product",
        productSeason: "2026",
        boxCount: 1,
        boxPrice: 1,
        teamOrder: order,
      }],
      teams,
    );

    assert.equal(order.length, teamCount);
    assert.equal(new Set(order).size, teamCount);
    assert.equal(ranking.length, teamCount);
    assert.deepEqual(
      ranking.map((team) => team.finalRank).sort((a, b) => a - b),
      Array.from({ length: teamCount }, (_, index) => index + 1),
    );
  }
  console.log("✓ Team order validation and weighted rankings support 14, 30 and 32 teams");
}

{
  for (const sport of ["NBA", "NFL", "MLB"]) {
    const teams = getTeamsForSport(sport);
    const reversedOrder = teams.map((team) => team.id).reverse();
    const ranking = calculateCombinedTeamRanking(
      [{
        sport,
        productName: "League Box",
        productSeason: "2026",
        boxCount: 1,
        boxPrice: 1,
      }],
      teams,
      { [createSportRankingKey(sport, "League Box", "2026")]: reversedOrder },
    );
    assert.equal(ranking.length, teams.length);
    assert.equal(ranking[0].teamId, reversedOrder[0]);
    assert.equal(ranking.at(-1).teamId, reversedOrder.at(-1));
  }

  const legacyNhlOrder = [...defaultDraftItems].reverse().map((team) => team.id);
  const legacyNhlRanking = calculateCombinedTeamRanking(
    [{ productName: "Legacy Box", productSeason: "2025", boxCount: 1, boxPrice: 1 }],
    defaultDraftItems,
    { [createProductKey("Legacy Box", "2025")]: legacyNhlOrder },
  );
  assert.equal(legacyNhlRanking[0].teamId, legacyNhlOrder[0]);
  console.log("✓ Weighted rankings use independent sport keys while retaining legacy NHL keys");
}

// Test 3: User's exact prompt example
// 3× Series One 2026/27 + 1× Ultimate 2025/26
// Formula: (3 * r_series_one + 1 * r_ultimate) / 4
{
  const oilersId = "edmonton-oilers";
  const avalancheId = "colorado-avalanche";

  const customSeriesOne = [oilersId, avalancheId, ...defaultDraftItems.map((t) => t.id).filter((id) => id !== oilersId && id !== avalancheId)];
  // In customSeriesOne: oilers = 1, avalanche = 2

  const otherTeams = defaultDraftItems.map((t) => t.id).filter((id) => id !== oilersId && id !== avalancheId);
  const customUltimate = [
    otherTeams[0], // rank 1
    avalancheId,   // rank 2
    otherTeams[1], // rank 3
    otherTeams[2], // rank 4
    oilersId,      // rank 5
    ...otherTeams.slice(3),
  ];

  const boxes = [
    {
      productName: "Series One",
      productSeason: "2026/27",
      boxCount: 3,
      boxPrice: 2000,
      teamOrder: customSeriesOne,
    },
    {
      productName: "Ultimate",
      productSeason: "2025/26",
      boxCount: 1,
      boxPrice: 5000,
      teamOrder: customUltimate,
    },
  ];

  const results = calculateCombinedTeamRanking(boxes, defaultDraftItems);

  const oilersResult = results.find((r) => r.teamId === oilersId);
  const avalancheResult = results.find((r) => r.teamId === avalancheId);

  // Oilers: (3*1 + 1*5)/4 = 2.0
  assert.equal(oilersResult.score, 2.0);
  assert.equal(oilersResult.bestIndividualRank, 1);

  // Avalanche: (3*2 + 1*2)/4 = 2.0
  assert.equal(avalancheResult.score, 2.0);
  assert.equal(avalancheResult.bestIndividualRank, 2);

  // Tie-breaker check: Oilers (bestRank 1) must be ranked above Avalanche (bestRank 2)
  assert.equal(oilersResult.finalRank < avalancheResult.finalRank, true);
  assert.equal(oilersResult.finalRank, 1);
  assert.equal(avalancheResult.finalRank, 2);
  console.log("✓ Test 3: Prompt example weighted calculation & best individual rank tie-breaker passed");
}

// Test 4: Equal score AND equal best individual rank -> Alphabetical tie-breaker
{
  const teamBoston = "boston-bruins";
  const teamChicago = "chicago-blackhawks";

  const otherTeams = defaultDraftItems
    .map((t) => t.id)
    .filter((id) => id !== teamBoston && id !== teamChicago);

  // Team Boston: rank 1 in Box 1, rank 2 in Box 2. (score = (1+2)/2 = 1.5, best = 1)
  // Team Chicago: rank 2 in Box 1, rank 1 in Box 2. (score = (2+1)/2 = 1.5, best = 1)
  const box1Order = [teamBoston, teamChicago, ...otherTeams];
  const box2Order = [teamChicago, teamBoston, ...otherTeams];

  const boxes = [
    {
      productName: "Box A",
      productSeason: "2026/27",
      boxCount: 1,
      boxPrice: 1000,
      teamOrder: box1Order,
    },
    {
      productName: "Box B",
      productSeason: "2026/27",
      boxCount: 1,
      boxPrice: 1000,
      teamOrder: box2Order,
    },
  ];

  const results = calculateCombinedTeamRanking(boxes, defaultDraftItems);
  const bostonResult = results.find((r) => r.teamId === teamBoston);
  const chicagoResult = results.find((r) => r.teamId === teamChicago);

  assert.equal(bostonResult.score, 1.5);
  assert.equal(chicagoResult.score, 1.5);
  assert.equal(bostonResult.bestIndividualRank, 1);
  assert.equal(chicagoResult.bestIndividualRank, 1);

  // Boston Bruins ("B") comes before Chicago Blackhawks ("C") alphabetically
  assert.equal(bostonResult.finalRank, 1);
  assert.equal(chicagoResult.finalRank, 2);
  console.log("✓ Test 4: Alphabetical tie-breaker passed");
}

// Test 5: Fallback lookup from customRankingsByProductKey
{
  const productKey = createProductKey("Series One", "2026/27");
  const reversedOrder = [...defaultDraftItems.map((t) => t.id)].reverse();
  const customMap = {
    [productKey]: reversedOrder,
  };

  const boxes = [
    {
      productName: "Series One",
      productSeason: "2026/27",
      boxCount: 1,
      boxPrice: 1000,
    },
  ];

  const results = calculateCombinedTeamRanking(boxes, defaultDraftItems, customMap);
  assert.equal(results[0].teamId, reversedOrder[0]);
  assert.equal(results[31].teamId, reversedOrder[31]);
  console.log("✓ Test 5: customRankingsByProductKey resolution passed");
}

{
  const oilersId = "edmonton-oilers";
  const avalancheId = "colorado-avalanche";
  const ownOrder = [
    oilersId,
    avalancheId,
    ...defaultDraftItems.map((team) => team.id).filter((id) => id !== oilersId && id !== avalancheId),
  ];
  const defaultOrder = [
    avalancheId,
    oilersId,
    ...defaultDraftItems.map((team) => team.id).filter((id) => id !== oilersId && id !== avalancheId),
  ];
  const ranking = calculateCombinedTeamRanking(
    [
      { productId: "box-owned", productName: "Owned Box", productSeason: "2026/27", boxCount: 1, boxPrice: 1 },
      { productId: "box-default", productName: "Default Box", productSeason: "2026/27", boxCount: 1, boxPrice: 1 },
    ],
    defaultDraftItems,
    { [createSportRankingKey("NHL", "Default Box", "2026/27")]: defaultOrder },
    { "box-owned": ownOrder },
  );
  const oilers = ranking.find((team) => team.teamId === oilersId);
  const avalanche = ranking.find((team) => team.teamId === avalancheId);
  assert.deepEqual(oilers.individualRanks.map(({ rank }) => rank), [1, 2]);
  assert.deepEqual(avalanche.individualRanks.map(({ rank }) => rank), [2, 1]);
  assert.equal(oilers.score, 1.5);
  assert.equal(avalanche.score, 1.5);
  console.log("✓ Per-box organizer rankings override defaults and combine with default box rankings");
}

{
  const teams = getTeamsForSport("NHL");
  const ownerOrder = teams.map((team) => team.id).reverse();
  const firstDraftOrder = calculateCombinedTeamRanking(
    [{
      productId: "snapshot-box",
      productName: "Snapshot Box",
      productSeason: "2026/27",
      boxCount: 1,
      boxPrice: 1,
    }],
    teams,
    {},
    { "snapshot-box": ownerOrder },
  ).map((team) => team.teamId);
  const laterDefaultOrder = [...teams].map((team) => team.id);
  const laterOwnerOrder = [...ownerOrder].reverse();
  const existingDraftOrder = calculateCombinedTeamRanking(
    [{
      productId: "snapshot-box",
      productName: "Snapshot Box",
      productSeason: "2026/27",
      boxCount: 1,
      boxPrice: 1,
      teamOrder: firstDraftOrder,
    }],
    teams,
    { [createSportRankingKey("NHL", "Snapshot Box", "2026/27")]: laterDefaultOrder },
    { "snapshot-box": laterOwnerOrder },
  ).map((team) => team.teamId);

  assert.deepEqual(existingDraftOrder, firstDraftOrder);
  console.log("✓ Draft ranking snapshots remain unchanged after later default and organizer edits");
}

console.log("\nALL RANKINGS TESTS PASSED SUCCESSFULLY! ✨");
