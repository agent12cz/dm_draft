import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  executeFirestoreSecurityOperation,
  runImmediateDraftPick,
  runExpiredDraftPicks,
  runLegacyDraftPrivacyMigration,
  runProductOwnershipMigration,
  runUserRoleMigration,
  VERIFIED_PRODUCT_MIGRATION_OWNER_UID,
} from "../workers/firestore.ts";
import { resetRateLimits } from "../workers/rateLimit.ts";
import { buildSnakeOrder, defaultDraftItems } from "../src/lib/snakeDraft.ts";
import { getTeamsForSport } from "../src/lib/sportsTeams.ts";
import { createSportRankingKey } from "../src/lib/rankings.ts";
import { getUserRole } from "../src/lib/roles.ts";

const PROJECT_ID = "dm-draft-security-test";
const serviceAccount = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const privateKeyBytes = new Uint8Array(
  await crypto.subtle.exportKey("pkcs8", serviceAccount.privateKey),
);
const privateKey = [
  "-----BEGIN PRIVATE KEY-----",
  btoa(Array.from(privateKeyBytes, (byte) => String.fromCharCode(byte)).join(""))
    .match(/.{1,64}/g)
    .join("\n"),
  "-----END PRIVATE KEY-----",
].join("\n");
const env = {
  FIREBASE_PROJECT_ID: PROJECT_ID,
  FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
    project_id: PROJECT_ID,
    client_email: "security-test@dm-draft-security-test.iam.gserviceaccount.com",
    private_key: privateKey,
  }),
};

function encode(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") {
    return Number.isSafeInteger(value)
      ? { integerValue: String(value) }
      : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  if (typeof value === "object" && value.__firestoreTimestamp === true) {
    return { timestampValue: value.value };
  }
  if (typeof value === "object") {
    return {
      mapValue: {
        fields: Object.fromEntries(
          Object.entries(value).map(([key, entry]) => [key, encode(entry)]),
        ),
      },
    };
  }
  throw new Error(`Unsupported test value: ${typeof value}`);
}

function decode(value) {
  if ("stringValue" in value) return value.stringValue;
  if ("booleanValue" in value) return value.booleanValue;
  if ("integerValue" in value) return Number(value.integerValue);
  if ("doubleValue" in value) return value.doubleValue;
  if ("timestampValue" in value) {
    return { __firestoreTimestamp: true, value: value.timestampValue };
  }
  if ("nullValue" in value) return null;
  if ("arrayValue" in value) return (value.arrayValue.values ?? []).map(decode);
  if ("mapValue" in value) {
    return Object.fromEntries(
      Object.entries(value.mapValue.fields ?? {}).map(([key, entry]) => [key, decode(entry)]),
    );
  }
  return undefined;
}

function documentFields(fields) {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, encode(value)]));
}

function resourcePath(url) {
  const marker = "/documents/";
  const start = url.pathname.indexOf(marker);
  if (start < 0) throw new Error(`Unexpected Firestore URL: ${url}`);
  return url.pathname
    .slice(start + marker.length)
    .split("/")
    .map((segment) => decodeURIComponent(segment))
    .join("/");
}

function createFirestoreMock(initial = {}) {
  let version = 0;
  let updateSequence = 0;
  const documents = new Map(
    Object.entries(initial).map(([name, fields]) => [
      name,
      {
        name: `projects/${PROJECT_ID}/databases/(default)/documents/${name}`,
        fields: documentFields(fields),
        updateTime: `update-${++updateSequence}`,
      },
    ]),
  );
  const transactions = new Map();
  let nextTransactionId = 0;
  const calls = [];
  let beforeNextCommit;

  function applyWrite(write) {
    if (write.delete) {
      const path = resourcePath(new URL(`https://firestore.googleapis.com/v1/${write.delete}`));
      const existing = documents.get(path);
      if (write.currentDocument?.updateTime && existing?.updateTime !== write.currentDocument.updateTime) {
        return false;
      }
      documents.delete(path);
      return;
    }

    const nameUrl = new URL(`https://firestore.googleapis.com/v1/${write.update.name}`);
    const path = resourcePath(nameUrl);
    const existing = documents.get(path);
    if (write.currentDocument?.exists === false && existing) return false;
    if (write.currentDocument?.updateTime && existing?.updateTime !== write.currentDocument.updateTime) {
      return false;
    }
    const target = existing ?? {
      name: write.update.name,
      fields: {},
    };
    for (const fieldPath of write.updateMask?.fieldPaths ?? Object.keys(write.update.fields ?? {})) {
      if (fieldPath in (write.update.fields ?? {})) {
        target.fields[fieldPath] = write.update.fields[fieldPath];
      } else {
        delete target.fields[fieldPath];
      }
    }
    for (const transform of write.updateTransforms ?? []) {
      if (transform.setToServerValue === "REQUEST_TIME") {
        target.fields[transform.fieldPath] = { timestampValue: new Date().toISOString() };
      }
    }
    target.updateTime = `update-${++updateSequence}`;
    documents.set(path, target);
    return true;
  }

  const fetchMock = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ url: String(input), init });
    if (url.href === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      return Response.json({ access_token: "mock-access-token", expires_in: 3600 });
    }

    if (url.pathname.endsWith(":beginTransaction")) {
      const id = `tx-${++nextTransactionId}`;
      transactions.set(id, { version, documents: structuredClone(documents) });
      return Response.json({ transaction: id });
    }

    if (url.pathname.endsWith(":rollback")) return Response.json({});

    if (url.pathname.endsWith(":commit")) {
      const body = JSON.parse(init.body);
      if (beforeNextCommit) {
        const callback = beforeNextCommit;
        beforeNextCommit = undefined;
        await callback();
      }
      const transaction = body.transaction ? transactions.get(body.transaction) : null;
      if (transaction && transaction.version !== version) {
        return Response.json({ error: { status: "ABORTED" } }, { status: 409 });
      }
      for (const write of body.writes ?? []) {
        if (applyWrite(write) === false) {
          return Response.json({ error: { status: "ALREADY_EXISTS" } }, { status: 409 });
        }
      }
      version += 1;
      return Response.json({ writeResults: [{}] });
    }

    if (url.pathname.endsWith(":runQuery")) {
      const query = JSON.parse(init.body).structuredQuery;
      if (query.from[0].collectionId === "users") {
        if (query.where.compositeFilter) {
          assert.equal(query.where.compositeFilter.op, "AND");
          const fieldPaths = new Set(
            query.where.compositeFilter.filters.map((filter) => filter.fieldFilter.field.fieldPath),
          );
          assert.deepEqual([...fieldPaths], ["displayName"]);
        } else {
          assert.equal(query.where.fieldFilter.op, "EQUAL");
          assert.equal(query.where.fieldFilter.field.fieldPath, "email");
        }
        const filters = query.where.compositeFilter
          ? query.where.compositeFilter.filters
          : [query.where];
        assert.equal(query.limit, 20);
        assert.deepEqual(query.select.fields, [{ fieldPath: "displayName" }, { fieldPath: "email" }]);
        const results = [...documents.entries()]
          .filter(([name]) => name.startsWith("users/"))
          .map(([name, document]) => ({
            document: {
              name: `projects/${PROJECT_ID}/databases/(default)/documents/${name}`,
              fields: document.fields,
            },
          }))
          .filter(({ document }) => {
            const fields = Object.fromEntries(
              Object.entries(document.fields).map(([key, value]) => [key, decode(value)]),
            );
            return filters.every((filter) => {
              const { fieldPath } = filter.fieldFilter.field;
              const value = String(fields[fieldPath] ?? "");
              const boundary = filter.fieldFilter.value.stringValue;
              if (filter.fieldFilter.op === "EQUAL") return value === boundary;
              return filter.fieldFilter.op === "GREATER_THAN_OR_EQUAL"
                ? value >= boundary
                : value <= boundary;
            });
          })
          .slice(0, query.limit);
        return Response.json(results);
      }
      if (query.from[0].collectionId === "publicDrafts") {
        return Response.json([...documents.entries()]
          .filter(([path, document]) => {
            if (!path.startsWith("publicDrafts/") || path.split("/").length !== 2) return false;
            const fields = Object.fromEntries(Object.entries(document.fields).map(([key, value]) => [key, decode(value)]));
            return fields.status === "drafting" && Number(fields.turnDurationSeconds) > 0 &&
              Date.parse(fields.turnStartedAt?.value ?? "") + fields.turnDurationSeconds * 1000 <= Date.now();
          })
          .map(([, document]) => ({ document: structuredClone(document) })));
      }
      return Response.json([]);
    }

    if (url.searchParams.has("pageSize")) {
      const collection = resourcePath(url);
      const prefix = `${collection}/`;
      const documentsInCollection = [...documents.entries()]
        .filter(([name]) => name.startsWith(prefix) && !name.slice(prefix.length).includes("/"))
        .map(([, document]) => structuredClone(document));
      return Response.json({ documents: documentsInCollection });
    }

    if (init.method === "PATCH") {
      const path = resourcePath(url);
      const value = JSON.parse(init.body);
      const document = {
        name: value.name,
        fields: value.fields,
        updateTime: `update-${++updateSequence}`,
      };
      documents.set(path, document);
      version += 1;
      return Response.json(structuredClone(document));
    }

    if (init.method === "POST") {
      throw new Error(`Unexpected POST request: ${url}`);
    }

    const path = resourcePath(url);
    const transaction = url.searchParams.get("transaction");
    const source = transaction
      ? transactions.get(transaction)?.documents
      : documents;
    const document = source?.get(path);
    if (!document) return Response.json({ error: { status: "NOT_FOUND" } }, { status: 404 });
    return Response.json(structuredClone(document));
  };

  return {
    fetchMock,
    documents,
    calls,
    get version() { return version; },
    beforeNextCommit(callback) { beforeNextCommit = callback; },
    read(path) {
      const document = documents.get(path);
      if (!document) return null;
      return Object.fromEntries(
        Object.entries(document.fields).map(([key, value]) => [key, decode(value)]),
      );
    },
    seed(path, fields) {
      documents.set(path, {
        name: `projects/${PROJECT_ID}/databases/(default)/documents/${path}`,
        fields: documentFields(fields),
        updateTime: `update-${++updateSequence}`,
      });
      version += 1;
    },
  };
}

const firestore = createFirestoreMock({
  "users/owner": {
    uid: "owner",
    email: "owner@example.test",
    displayName: "Owner",
    role: "organizer",
  },
  "users/player-1": {
    uid: "player-1",
    email: "player1@example.test",
    displayName: "Player One",
    role: "participant",
  },
  "users/player-2": {
    uid: "player-2",
    email: "player2@example.test",
    displayName: "Player Two",
    role: "participant",
  },
  "users/stranger": {
    uid: "stranger",
    email: "stranger@example.test",
    displayName: "Stranger",
    role: "participant",
    preferences: { theme: "dark" },
  },
  "users/global-admin": {
    uid: "global-admin",
    email: "admin@example.test",
    displayName: "Global Admin",
    role: "admin",
  },
  "users/organizer-2": {
    uid: "organizer-2",
    email: "organizer2@example.test",
    displayName: "Other Organizer",
    role: "organizer",
  },
  "users/superadmin": {
    uid: "superadmin",
    email: "superadmin@example.test",
    displayName: "Superadmin",
    role: "superadmin",
  },
  "users/demoted-owner": {
    uid: "demoted-owner",
    email: "demoted-owner@example.test",
    displayName: "Demoted Owner",
    role: "player",
  },
});

async function operation(actorId, name, payload = {}) {
  const profile = firestore.read(`users/${actorId}`);
  return executeFirestoreSecurityOperation(
    env,
    { uid: actorId, email: profile?.email },
    { operation: name, ...payload },
    firestore.fetchMock,
  );
}

firestore.seed("publicDrafts/owner-draft", {
  code: "OWNER1",
  title: "Owner draft",
  status: "waiting",
  ownerUserId: "forged-public-owner",
});
firestore.seed("draftPrivate/owner-draft", { ownerUserId: "owner" });
firestore.seed("publicDrafts/other-organizer-draft", {
  code: "ORG21",
  title: "Other organizer draft",
  status: "waiting",
});
firestore.seed("draftPrivate/other-organizer-draft", { ownerUserId: "organizer-2" });
firestore.seed("publicDrafts/ownerless-draft", {
  code: "OLD01",
  title: "Ownerless draft",
  status: "waiting",
});
const ownedDrafts = await operation("owner", "draft.list");
assert.deepEqual(ownedDrafts.drafts.map(({ id }) => id), ["owner-draft"]);
assert.equal(ownedDrafts.drafts[0].ownerUserId, undefined);
const allDrafts = await operation("global-admin", "draft.list");
assert.deepEqual(
  allDrafts.drafts.map(({ id }) => id).sort(),
  ["other-organizer-draft", "owner-draft", "ownerless-draft"],
);
await assert.rejects(
  operation("player-1", "draft.list"),
  (error) => error.status === 403,
);
console.log("✓ Draft list returns only organizer-owned drafts and all drafts to superadmins");

await assert.rejects(
  operation("player-1", "product.create", {
    product: { name: "Player box", season: "2026/27", defaultPrice: 1 },
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("player-1", "product.list"),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("owner", "product.create", {
    product: {
      name: "Forged owner box",
      season: "2026/27",
      defaultPrice: 1,
      createdByUid: "global-admin",
    },
  }),
  (error) => error.status === 400,
);

const createdBasketballBox = await operation("global-admin", "product.create", {
  product: {
    name: "NBA hobby box",
    season: "2026/27",
    defaultPrice: 1200,
    active: true,
    imageUrl: "/nba-box.png",
    sport: "NBA",
  },
});
assert.equal(firestore.read(`products/${createdBasketballBox.productId}`).sport, "NBA");
assert.equal(firestore.read(`products/${createdBasketballBox.productId}`).active, true);
assert.equal(firestore.read(`products/${createdBasketballBox.productId}`).createdByUid, "global-admin");
assert.equal(firestore.read(`products/${createdBasketballBox.productId}`).archived, false);

const ownerBox = await operation("owner", "product.create", {
  product: {
    name: "Organizer NHL box",
    season: "2026/27",
    defaultPrice: 1500,
    active: true,
    sport: "NHL",
  },
});
assert.equal(firestore.read(`products/${ownerBox.productId}`).createdByUid, "owner");
assert.equal(firestore.read(`products/${ownerBox.productId}`).active, true);
const ownerBoxView = (await operation("owner", "product.list")).products.find(
  (product) => product.id === ownerBox.productId,
);
assert.equal(ownerBoxView.isOwner, true);
assert.equal(ownerBoxView.canEdit, true);
const superadminBoxViews = (await operation("global-admin", "product.list")).products;
assert.equal(superadminBoxViews.find((product) => product.id === ownerBox.productId).isOwner, false);
assert.equal(superadminBoxViews.find((product) => product.id === ownerBox.productId).canEdit, true);

const ownerBoxUpdate = {
  name: "Organizer NHL box",
  season: "2026/27",
  defaultPrice: 1500,
  active: true,
  sport: "NHL",
};
await assert.rejects(
  operation("player-1", "product.update", {
    productId: ownerBox.productId,
    product: ownerBoxUpdate,
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("player-1", "product.archive", { productId: ownerBox.productId }),
  (error) => error.status === 403,
);
const sharedDraftData = {
  title: "Shared owner box",
  sport: "NHL",
  boxes: [{ productId: ownerBox.productId, sport: "NHL", boxCount: 1 }],
  participantCount: 1,
  participants: [{ id: "shared-seat", name: "Player", picks: [] }],
  draftItems: defaultDraftItems,
  availableItemIds: defaultDraftItems.map((team) => team.id),
  teamRanking: defaultDraftItems.map((team) => team.id),
  pickOrder: buildSnakeOrder(1, defaultDraftItems.length),
  history: [],
};
const otherOrganizerProducts = await operation("organizer-2", "product.list");
const sharedBoxView = otherOrganizerProducts.products.find((product) => product.id === ownerBox.productId);
assert.equal(sharedBoxView.createdByDisplayName, "Owner");
assert.equal(sharedBoxView.canEdit, false);
assert.equal(sharedBoxView.isOwner, false);
assert.equal("createdByUid" in sharedBoxView, false);
assert.equal("email" in sharedBoxView, false);
assert.ok(otherOrganizerProducts.products.some((product) =>
  product.id === createdBasketballBox.productId && product.canEdit === false,
));
await operation("organizer-2", "draft.create", {
  draftId: "SHARED-BOX-DRAFT",
  data: sharedDraftData,
});
assert.equal(firestore.read("draftPrivate/SHARED-BOX-DRAFT").ownerUserId, "organizer-2");

await assert.rejects(
  operation("organizer-2", "product.update", {
    productId: ownerBox.productId,
    product: ownerBoxUpdate,
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("organizer-2", "product.archive", { productId: ownerBox.productId }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("organizer-2", "product.restore", { productId: ownerBox.productId }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("owner", "product.update", {
    productId: ownerBox.productId,
    product: { ...ownerBoxUpdate, createdByUid: "organizer-2" },
  }),
  (error) => error.status === 400,
);
assert.equal(firestore.read(`products/${ownerBox.productId}`).createdByUid, "owner");
await operation("owner", "product.update", {
  productId: ownerBox.productId,
  product: { ...ownerBoxUpdate, active: false },
});
assert.equal(firestore.read(`products/${ownerBox.productId}`).active, false);
await operation("owner", "product.update", {
  productId: ownerBox.productId,
  product: ownerBoxUpdate,
});
assert.equal(firestore.read(`products/${ownerBox.productId}`).active, true);
await operation("owner", "product.archive", { productId: ownerBox.productId });
const archivedBox = firestore.read(`products/${ownerBox.productId}`);
assert.equal(archivedBox.active, false);
assert.equal(archivedBox.archived, true);
assert.equal(archivedBox.createdByUid, "owner");
assert.equal(firestore.read("publicDrafts/SHARED-BOX-DRAFT").boxes[0].productId, ownerBox.productId);
assert.equal(
  (await operation("organizer-2", "product.list")).products.some((product) => product.id === ownerBox.productId),
  false,
);
assert.equal(
  (await operation("owner", "product.list")).products.find((product) => product.id === ownerBox.productId).archived,
  true,
);
await assert.rejects(
  operation("organizer-2", "draft.create", {
    draftId: "ARCHIVED-BOX-DRAFT",
    data: sharedDraftData,
  }),
  (error) => error.status === 400,
);
assert.equal(firestore.read("publicDrafts/ARCHIVED-BOX-DRAFT"), null);
await operation("owner", "product.restore", { productId: ownerBox.productId });
assert.equal(firestore.read(`products/${ownerBox.productId}`).archived, false);
assert.equal(firestore.read(`products/${ownerBox.productId}`).active, false);
await operation("owner", "product.update", {
  productId: ownerBox.productId,
  product: ownerBoxUpdate,
});
assert.equal(firestore.read(`products/${ownerBox.productId}`).active, true);

firestore.seed("products/legacy-nhl-box", {
  name: "Legacy NHL box",
  season: "2025/26",
  defaultPrice: 900,
  active: true,
  imageUrl: null,
});
const legacyBoxView = (await operation("owner", "product.list")).products.find((product) =>
  product.id === "legacy-nhl-box",
);
assert.equal(legacyBoxView.canEdit, false);
assert.equal(legacyBoxView.createdByDisplayName, "Autor není přiřazen");
await assert.rejects(
  operation("owner", "product.update", {
    productId: "legacy-nhl-box",
    product: { ...ownerBoxUpdate, sport: "NHL" },
  }),
  (error) => error.status === 403,
);
await operation("global-admin", "product.update", {
  productId: createdBasketballBox.productId,
  product: {
    name: "NBA hobby box",
    season: "2026/27",
    defaultPrice: 1100,
    active: false,
    imageUrl: "/nba-box-updated.png",
  },
});
await operation("global-admin", "product.update", {
  productId: "legacy-nhl-box",
  product: {
    name: "Legacy NHL box",
    season: "2025/26",
    defaultPrice: 950,
    active: true,
    imageUrl: null,
  },
});
assert.equal(firestore.read(`products/${createdBasketballBox.productId}`).sport, "NBA");
assert.equal(firestore.read(`products/${createdBasketballBox.productId}`).active, false);
assert.equal(firestore.read("products/legacy-nhl-box").sport, "NHL");

const legacyNhlOrder = defaultDraftItems.map((team) => team.id).reverse();
firestore.seed("teamRankings/series-one__2026-27", {
  series: "Series One",
  season: "2026/27",
  productKey: "series-one__2026-27",
  teamOrder: legacyNhlOrder,
  createdAt: "original-created-at",
});
const sportRankingOrders = {
  NBA: ["nba-atlanta-hawks", "nba-boston-celtics"],
  NFL: ["nfl-arizona-cardinals", "nfl-atlanta-falcons"],
  MLB: ["mlb-arizona-diamondbacks", "mlb-atlanta-braves"],
};
for (const [sport, teamOrder] of Object.entries(sportRankingOrders)) {
  const productKey = `${sport.toLowerCase()}__series-one__2026-27`;
  await operation("global-admin", "ranking.save", {
    productKey,
    sport,
    series: "Series One",
    season: "2026/27",
    teamOrder,
  });
  assert.deepEqual(firestore.read(`teamRankings/${productKey}`).teamOrder, teamOrder);
  assert.equal(firestore.read(`teamRankings/${productKey}`).sport, sport);
}
await assert.rejects(
  operation("global-admin", "ranking.save", {
    productKey: "nba__series-one__2026-27",
    sport: "NBA",
    series: "Series One",
    season: "2026/27",
    teamOrder: ["nba-boston-celtics"],
  }),
  (error) => error.status === 409,
);
const nbaRankingCreatedAt = firestore.read("teamRankings/nba__series-one__2026-27").createdAt;
await operation("global-admin", "ranking.save", {
  productKey: "nba__series-one__2026-27",
  rankingId: "nba__series-one__2026-27",
  sport: "NBA",
  series: "Series One",
  season: "2026/27",
  teamOrder: ["nba-boston-celtics", "nba-atlanta-hawks"],
});
assert.deepEqual(firestore.read("teamRankings/nba__series-one__2026-27").createdAt, nbaRankingCreatedAt);
assert.deepEqual(
  firestore.read("teamRankings/nba__series-one__2026-27").teamOrder,
  ["nba-boston-celtics", "nba-atlanta-hawks"],
);
assert.deepEqual(firestore.read("teamRankings/series-one__2026-27").teamOrder, legacyNhlOrder);
assert.equal(firestore.read("teamRankings/series-one__2026-27").sport, undefined);
await assert.rejects(
  operation("global-admin", "ranking.save", {
    productKey: "series-one__2026-27",
    sport: "NBA",
    series: "Series One",
    season: "2026/27",
    teamOrder: sportRankingOrders.NBA,
  }),
  (error) => error.status === 400,
);

const ownerRankingKey = createSportRankingKey("NHL", "Organizer NHL box", "2026/27");
firestore.seed(`teamRankings/${ownerRankingKey}`, {
  series: "Organizer NHL box",
  season: "2026/27",
  productKey: ownerRankingKey,
  sport: "NHL",
  teamOrder: legacyNhlOrder,
});
const ownerCustomOrder = defaultDraftItems.map((team) => team.id).reverse();
await operation("owner", "ranking.save", {
  scope: "organizer",
  productId: ownerBox.productId,
  teamOrder: ownerCustomOrder,
});
const ownerRankingList = await operation("owner", "ranking.list");
assert.deepEqual(ownerRankingList.overrides.map((ranking) => ranking.productId), [ownerBox.productId]);
assert.deepEqual(ownerRankingList.overrides[0].teamOrder, ownerCustomOrder);
assert.deepEqual(ownerRankingList.defaults.find((ranking) => ranking.id === ownerRankingKey).teamOrder, legacyNhlOrder);
assert.equal((await operation("organizer-2", "ranking.list")).overrides.length, 0);
assert.equal((await operation("global-admin", "ranking.list")).overrides.length, 0);
assert.deepEqual(
  (await operation("global-admin", "ranking.list", { targetUid: "owner" })).overrides[0].teamOrder,
  ownerCustomOrder,
);
await assert.rejects(
  operation("player-1", "ranking.list"),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("owner", "ranking.list", { targetUid: "organizer-2" }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("owner", "ranking.save", {
    scope: "organizer",
    targetUid: "organizer-2",
    productId: ownerBox.productId,
    teamOrder: ownerCustomOrder,
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("player-1", "ranking.save", {
    scope: "organizer",
    productId: ownerBox.productId,
    teamOrder: ownerCustomOrder,
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("owner", "ranking.save", {
    scope: "organizer",
    productId: ownerBox.productId,
    ownerUid: "organizer-2",
    teamOrder: ownerCustomOrder,
  }),
  (error) => error.status === 400,
);
await assert.rejects(
  operation("owner", "ranking.save", {
    scope: "default",
    productKey: ownerRankingKey,
    series: "Organizer NHL box",
    season: "2026/27",
    sport: "NHL",
    teamOrder: ownerCustomOrder,
  }),
  (error) => error.status === 403,
);
await operation("global-admin", "ranking.save", {
  scope: "organizer",
  targetUid: "organizer-2",
  productId: ownerBox.productId,
  teamOrder: ownerCustomOrder,
});
assert.equal((await operation("organizer-2", "ranking.list")).overrides.length, 1);
assert.equal((await operation("owner", "ranking.list")).overrides.length, 1);
assert.deepEqual(firestore.read(`teamRankings/${ownerRankingKey}`).teamOrder, legacyNhlOrder);
await operation("global-admin", "ranking.reset", {
  targetUid: "organizer-2",
  productId: ownerBox.productId,
});
assert.equal((await operation("organizer-2", "ranking.list")).overrides.length, 0);
assert.equal((await operation("owner", "ranking.list")).overrides.length, 1);
await operation("owner", "ranking.reset", { productId: ownerBox.productId });
assert.equal((await operation("owner", "ranking.list")).overrides.length, 0);
assert.deepEqual(firestore.read(`teamRankings/${ownerRankingKey}`).teamOrder, legacyNhlOrder);
console.log("✓ Organizer rankings are private, owner-isolated, server-authorized and reset without changing defaults");

function loadClientHelper(path) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const testModule = { exports: {} };
  runInNewContext(compiled, {
    module: testModule,
    exports: testModule.exports,
    require: (name) => {
      assert.equal(name, "@/lib/firestoreWorker");
      return {
        callFirestoreWorker: (name, payload) =>
          operation("owner", name, JSON.parse(JSON.stringify(payload))),
      };
    },
    Error,
  });
  return testModule.exports;
}

const { commitParticipantUpdate } = loadClientHelper("../src/lib/participantUpdate.ts");
const { startDraft } = loadClientHelper("../src/lib/startDraft.ts");

assert.equal(getUserRole("admin"), "superadmin");
assert.equal(getUserRole("participant"), "player");
assert.equal(getUserRole("organizer"), "organizer");
assert.equal(getUserRole("unexpected"), null);

await executeFirestoreSecurityOperation(
  env,
  { uid: "new-player", email: "new-player@example.test" },
  { operation: "profile.save", displayName: "New Player", role: "superadmin" },
  firestore.fetchMock,
);
assert.equal(firestore.read("users/new-player").role, "player");

const listedUsers = await operation("global-admin", "users.list");
assert.ok(listedUsers.users.some((user) =>
  user.uid === "global-admin" && user.role === "superadmin",
));
assert.ok(listedUsers.users.some((user) =>
  user.uid === "player-1" && user.role === "player",
));
assert.ok(listedUsers.users.every((user) =>
  Object.keys(user).sort().join(",") === "displayName,email,role,uid",
));
for (const actorId of ["player-1", "owner"]) {
  await assert.rejects(
    operation(actorId, "users.list"),
    (error) => error.status === 403,
  );
  await assert.rejects(
    operation(actorId, "users.set-role", { uid: "stranger", role: "organizer" }),
    (error) => error.status === 403,
  );
}
await operation("stranger", "profile.save", {
  displayName: "Stranger",
  role: "superadmin",
});
assert.equal(firestore.read("users/stranger").role, "participant");
assert.equal(firestore.read("users/stranger").displayName, "Stranger");
const strangerBeforeRoleChange = firestore.read("users/stranger");
await assert.rejects(
  operation("global-admin", "users.set-role", { uid: "global-admin", role: "player" }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("global-admin", "users.set-role", { uid: "superadmin", role: "player" }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("global-admin", "users.set-role", { uid: "stranger", role: "superadmin" }),
  (error) => error.status === 400,
);
assert.deepEqual(firestore.read("users/stranger"), strangerBeforeRoleChange);
const promotedStranger = await operation("global-admin", "users.set-role", {
  uid: "stranger",
  role: "organizer",
});
assert.equal(promotedStranger.role, "organizer");
assert.equal(firestore.read("users/stranger").email, strangerBeforeRoleChange.email);
assert.equal(firestore.read("users/stranger").displayName, strangerBeforeRoleChange.displayName);
assert.deepEqual(firestore.read("users/stranger").preferences, { theme: "dark" });
await operation("global-admin", "users.set-role", { uid: "stranger", role: "player" });
assert.equal(firestore.read("users/stranger").role, "player");
console.log("✓ User listing and role changes are superadmin-only, self-protected and preserve profile data");

for (const [uid, expectedRole] of [
  ["owner", "organizer"],
  ["superadmin", "superadmin"],
]) {
  for (const attemptedRole of ["player", null]) {
    await operation(uid, "profile.save", {
      displayName: firestore.read(`users/${uid}`).displayName,
      role: attemptedRole,
    });
    assert.equal(firestore.read(`users/${uid}`).role, expectedRole);
  }
}
console.log("✓ Profile saves cannot change or clear organizer or superadmin roles");

await assert.rejects(
  operation("stranger", "draft.create", {
    draftId: "PLAYER-CREATE",
    data: {
      sport: "NHL",
      boxes: [{ productId: "unused" }],
      draftItems: defaultDraftItems,
    },
  }),
  (error) => error.status === 403,
);
assert.equal(firestore.read("publicDrafts/PLAYER-CREATE"), null);

await operation("owner", "draft.create", {
  draftId: "ROOM1",
  data: {
    ownerUserId: "forged-owner",
    title: "Test draft",
    status: "waiting",
    participantCount: 2,
    participants: [
      {
        id: "p1",
        name: "Player One",
        userId: "player-1",
        uid: "player-1",
        email: "forged@example.test",
        participantPin: "123456",
        picks: [],
        status: "ready",
      },
      {
        id: "p2",
        name: "Player Two",
        userId: "player-2",
        email: "player2@example.test",
        participantPin: "654321",
        picks: [],
        status: "ready",
      },
    ],
    playerPriorities: { "player-1": ["team-a"] },
  },
});

const publicDraft = firestore.read("publicDrafts/ROOM1");
const privateDraft = firestore.read("draftPrivate/ROOM1");
assert.equal(publicDraft.ownerUserId, undefined);
assert.equal(publicDraft.playerPriorities, undefined);
assert.equal(publicDraft.privacyVersion, 1);
assert.equal(publicDraft.participants[0].userId, undefined);
assert.equal(publicDraft.participants[0].email, undefined);
assert.equal(publicDraft.participants[0].participantPin, undefined);
assert.equal(privateDraft.ownerUserId, "owner");
assert.equal(privateDraft.participants[0].email, "");
assert.equal(privateDraft.participants[1].email, "player2@example.test");
await assert.rejects(
  operation("organizer-2", "draft.update", {
    draftId: "ROOM1",
    updates: { title: "Not the owner" },
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("organizer-2", "draft.delete", { draftId: "ROOM1" }),
  (error) => error.status === 403,
);
assert.equal(firestore.read("publicDrafts/ROOM1").title, "Test draft");
assert.ok(firestore.read("publicDrafts/ROOM1"));
assert.equal(
  (await operation("superadmin", "draft.access", { draftId: "ROOM1" })).role,
  "superadmin",
);

await operation("owner", "draft.create", {
  draftId: "DEMOTED-PLAYER",
  data: {
    title: "Organizer also participates",
    status: "waiting",
    participantCount: 1,
    participants: [{
      id: "owner-seat",
      name: "Owner",
      userId: "owner",
      uid: "owner",
      picks: [],
    }],
    draftItems: [{ id: "team-a", name: "Team A" }],
  },
});
const ownerProfile = firestore.read("users/owner");
await operation("global-admin", "users.set-role", { uid: "owner", role: "player" });
assert.equal(firestore.read("users/owner").role, "player");
await assert.rejects(
  operation("owner", "draft.update", {
    draftId: "ROOM1",
    updates: { title: "Demoted owner" },
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("owner", "draft.update", {
    draftId: "DEMOTED-PLAYER",
    updates: { title: "Player cannot manage the draft" },
  }),
  (error) => error.status === 403,
);
const demotedPlayerAccess = await operation("owner", "draft.access", {
  draftId: "DEMOTED-PLAYER",
});
assert.equal(demotedPlayerAccess.role, "participant");
assert.equal(demotedPlayerAccess.participantIndex, 0);
await operation("owner", "profile.save", {
  displayName: "Demoted Owner",
  role: "organizer",
});
assert.equal(firestore.read("users/owner").role, "player");
assert.equal(
  (await operation("owner", "draft.access", { draftId: "DEMOTED-PLAYER" })).role,
  "participant",
);
console.log("✓ A demoted organizer loses draft management but retains assigned-player access");
await operation("global-admin", "users.set-role", { uid: "owner", role: "organizer" });
assert.equal(firestore.read("users/owner").role, "organizer");
await operation("owner", "profile.save", {
  displayName: ownerProfile.displayName,
  role: "player",
});

const superadminDraftItems = getTeamsForSport("NBA");
firestore.seed("products/role-test-box", {
  name: "Role test box",
  season: "2026",
  defaultPrice: 100,
  active: true,
  sport: "NBA",
});
await operation("superadmin", "draft.create", {
  draftId: "SUPERADMIN-CREATE",
  data: {
    title: "Superadmin draft",
    sport: "NBA",
    boxes: [{ productId: "role-test-box", sport: "NBA" }],
    draftItems: superadminDraftItems,
  },
});
assert.equal(firestore.read("draftPrivate/SUPERADMIN-CREATE").ownerUserId, "superadmin");
console.log("✓ Draft creation stores ownership and participant credentials outside public documents");
console.log("✓ Only organizers create drafts; only an owner with organizer role or a superadmin can manage them");
console.log("✓ An owner-side assignment never resolves a profile email the owner did not already know");

{
  const productIds = {};
  for (const sport of ["NHL", "NBA", "NFL", "MLB"]) {
    const product = await operation("global-admin", "product.create", {
      product: {
        name: `${sport} test box`,
        season: "2026",
        defaultPrice: 100,
        active: true,
        sport,
      },
    });
    productIds[sport] = product.productId;
  }

  for (const sport of ["NHL", "NBA", "NFL", "MLB"]) {
    const teams = getTeamsForSport(sport);
    const draftId = `${sport}-TEST`;
    const participant = { id: "p1", name: "Player One", userId: "player-1", status: "ready", picks: [] };
    const teamOrder = teams.map((team) => team.id);
    const data = {
      title: `${sport} roster test`,
      sport,
      status: "waiting",
      boxes: [{ sport, productId: productIds[sport], productName: `${sport} test box`, productSeason: "2026", boxCount: 1, boxPrice: 100 }],
      participantCount: 1,
      participants: [participant],
      pickOrder: buildSnakeOrder(1, teams.length),
      draftItems: teams,
      availableItemIds: teamOrder,
      teamRanking: teamOrder,
      history: [],
    };

    await operation("owner", "draft.create", { draftId, data });
    assert.equal(firestore.read(`publicDrafts/${draftId}`).sport, sport);
    assert.deepEqual(firestore.read(`publicDrafts/${draftId}`).availableItemIds, teamOrder);
    await operation("player-1", "draft.priorities", { draftId, priorities: [...teamOrder].reverse() });
    await operation("owner", "draft.start", { draftId, participants: [participant], teamRanking: teamOrder });
    for (let index = 0; index < teams.length; index += 1) {
      await operation("player-1", "draft.pick", {
        draftId,
        itemId: teams[index].id,
        expectedPickIndex: index,
      });
    }
    const finished = firestore.read(`publicDrafts/${draftId}`);
    assert.equal(finished.status, "completed");
    assert.deepEqual(finished.availableItemIds, []);
    assert.equal(finished.history.length, teams.length);
  }

  const invalidRoster = getTeamsForSport("NHL");
  await assert.rejects(
    operation("owner", "draft.create", {
      draftId: "MIXED-SPORT",
      data: {
        sport: "NBA",
        boxes: [{ sport: "NBA", productId: productIds.NBA }],
        draftItems: invalidRoster,
        availableItemIds: invalidRoster.map((team) => team.id),
        teamRanking: invalidRoster.map((team) => team.id),
      },
    }),
    (error) => error.status === 400,
  );
  assert.equal(firestore.read("publicDrafts/MIXED-SPORT"), null);
  const nbaTeams = getTeamsForSport("NBA");
  await assert.rejects(
    operation("owner", "draft.create", {
      draftId: "MIXED-BOX",
      data: {
        sport: "NBA",
        boxes: [{ sport: "NBA", productId: productIds.NHL }],
        draftItems: nbaTeams,
        availableItemIds: nbaTeams.map((team) => team.id),
        teamRanking: nbaTeams.map((team) => team.id),
      },
    }),
    (error) => error.status === 400,
  );
  assert.equal(firestore.read("publicDrafts/MIXED-BOX"), null);
  console.log("✓ NHL, NBA, NFL and MLB drafts create, start, pick every league team, and reject mismatched rosters");
}

resetRateLimits();
const nameMatches = await operation("owner", "draft.search-users", {
  draftId: "ROOM1",
  prefix: "Player",
});
assert.deepEqual(nameMatches.users.map((user) => user.uid), ["player-1", "player-2"]);
assert.ok(nameMatches.users.every((user) => user.email === undefined));
const emailMatches = await operation("owner", "draft.search-users", {
  draftId: "ROOM1",
  prefix: "player2@example.test",
});
assert.deepEqual(emailMatches.users, [
  { uid: "player-2", displayName: "Player Two", email: "player2@example.test" },
]);
// Email prefixes must never act as an enumeration oracle: only the exact,
// complete address may match, so partial probes return nothing.
for (const probe of ["player2@", "player2@e", "player2@example.tes", "PLAYER2@EXAMPLE.TES"]) {
  assert.deepEqual(
    (await operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: probe })).users,
    [],
  );
}
await assert.rejects(
  operation("stranger", "draft.search-users", { draftId: "ROOM1", prefix: "Player" }),
  (error) => error.status === 403,
);
console.log("✓ Organizer user search matches name prefixes and exact emails only; partial email probes return nothing");

firestore.seed("users/dan", {
  userId: "dan",
  displayName: "Dan",
  email: "registered@example.test",
  role: "participant",
  secret: "must-not-leak",
});
const danSearch = await operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: "da" });
assert.deepEqual(danSearch.users, [{ uid: "dan", displayName: "Dan" }]);
for (const prefix of ["DA", "Da", "da"]) {
  assert.deepEqual((await operation("owner", "draft.search-users", { draftId: "ROOM1", prefix })).users,
    [{ uid: "dan", displayName: "Dan" }]);
}
// Partial email fragments no longer find anyone; the full address still does.
for (const prefix of ["reg", "r", "REGISTERED@", "registered@example.tes"]) {
  assert.deepEqual((await operation("owner", "draft.search-users", { draftId: "ROOM1", prefix })).users, []);
}
assert.deepEqual(
  (await operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: "registered@example.test" })).users,
  [{ uid: "dan", displayName: "Dan", email: "registered@example.test" }],
);

resetRateLimits();
for (let attempt = 0; attempt < 10; attempt += 1) {
  const allowed = await operation("owner", "draft.search-users", {
    draftId: "ROOM1",
    prefix: `probe-${attempt}@example.test`,
  });
  assert.deepEqual(allowed.users, []);
}
await assert.rejects(
  operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: "player2@example.test" }),
  (error) => error.status === 429 && /email lookups/i.test(error.message),
);
// Name searches keep working while the email budget is exhausted.
assert.deepEqual(
  (await operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: "Player" })).users
    .map((user) => user.uid),
  ["player-1", "player-2"],
);
// Every UID has its own independent email budget.
assert.deepEqual(
  (await operation("global-admin", "draft.search-users", { draftId: "ROOM1", prefix: "player2@example.test" })).users,
  [{ uid: "player-2", displayName: "Player Two", email: "player2@example.test" }],
);
// The exhausted owner stays blocked even for an otherwise valid exact address.
await assert.rejects(
  operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: "registered@example.test" }),
  (error) => error.status === 429,
);
// Once the 60-second window passes, email lookups are allowed again.
{
  const realDateNow = Date.now;
  try {
    Date.now = () => realDateNow() + 61_000;
    const afterWindow = await operation("owner", "draft.search-users", {
      draftId: "ROOM1",
      prefix: "player2@example.test",
    });
    assert.deepEqual(afterWindow.users, [
      { uid: "player-2", displayName: "Player Two", email: "player2@example.test" },
    ]);
  } finally {
    Date.now = realDateNow;
  }
}
resetRateLimits();
console.log("✓ Exact-email lookups are throttled to 10 per minute per UID; name searches and other users stay unaffected");
console.log("✓ The email budget recovers after the 60-second window");

// The participant-assignment path cannot be used as an unlimited email oracle:
// mismatched email claims share the same per-UID budget as exact searches.
firestore.seed("publicDrafts/EMAIL-PROBE", {
  title: "Probe", status: "waiting", participantCount: 1,
  participants: [{ id: "slot", name: "", picks: [] }],
});
firestore.seed("draftPrivate/EMAIL-PROBE", { ownerUserId: "owner", participants: [{}], playerPriorities: {} });
resetRateLimits();
for (let attempt = 0; attempt < 10; attempt += 1) {
  await operation("owner", "draft.update", {
    draftId: "EMAIL-PROBE",
    updates: { participants: [{ id: "slot", name: "Dan", userId: "dan", uid: "dan", email: ` GUESS-${attempt}@Example.TEST `, picks: [] }] },
  });
  assert.equal(firestore.read("draftPrivate/EMAIL-PROBE").participants[0].email, "");
  await operation("owner", "draft.update", {
    draftId: "EMAIL-PROBE",
    updates: { participants: [{ id: "slot", name: "", userId: "", uid: "", email: "", picks: [] }] },
  });
}
await assert.rejects(
  operation("owner", "draft.update", {
    draftId: "EMAIL-PROBE",
    updates: { participants: [{ id: "slot", name: "Dan", userId: "dan", uid: "dan", email: "guess-x@example.test", picks: [] }] },
  }),
  (error) => error.status === 429,
);
// The shared budget also blocks the search channel once exhausted via claims.
await assert.rejects(
  operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: "player2@example.test" }),
  (error) => error.status === 429,
);
// Assignments without an email and with the exactly known address stay free.
await operation("owner", "draft.update", {
  draftId: "EMAIL-PROBE",
  updates: { participants: [{ id: "slot", name: "Dan", userId: "dan", uid: "dan", email: "", picks: [] }] },
});
await operation("owner", "draft.update", {
  draftId: "EMAIL-PROBE",
  updates: { participants: [{ id: "slot", name: "", userId: "", uid: "", email: "", picks: [] }] },
});
await operation("owner", "draft.update", {
  draftId: "EMAIL-PROBE",
  updates: { participants: [{ id: "slot", name: "Dan", userId: "dan", uid: "dan", email: "REGISTERED@example.test", picks: [] }] },
});
assert.equal(firestore.read("draftPrivate/EMAIL-PROBE").participants[0].email, "registered@example.test");
resetRateLimits();
console.log("✓ Mismatched email claims in assignments share the email budget; known addresses and plain assignments stay free");
firestore.seed("users/legacy-uid", { uid: "legacy-uid", displayName: "DANA", email: "legacy@example.test", role: "participant" });
firestore.seed("users/document-uid", { uid: "forged", userId: "forged", displayName: "Daniel", role: "admin", privateData: "hidden" });
const legacyMatches = await operation("owner", "draft.search-users", { draftId: "ROOM1", prefix: "da" });
assert.deepEqual(legacyMatches.users.map((candidate) => candidate.uid).sort(), ["dan", "document-uid", "legacy-uid"]);
assert.ok(legacyMatches.users.every((candidate) => Object.keys(candidate).sort().join(",") === "displayName,uid"));
firestore.seed("publicDrafts/SEARCH-ASSIGN", {
  title: "Assignment test", status: "waiting", participantCount: 1,
  participants: [{ id: "slot", name: "", picks: [] }],
});
firestore.seed("draftPrivate/SEARCH-ASSIGN", { ownerUserId: "owner", participants: [{}], playerPriorities: {} });
for (const actorId of ["stranger", "player-1", "dan"]) {
  const callsBefore = firestore.calls.length;
  await assert.rejects(
    operation(actorId, "draft.search-users", { draftId: "SEARCH-ASSIGN", prefix: "da" }),
    (error) => error.status === 403,
  );
  assert.equal(firestore.calls.slice(callsBefore).some((call) => call.url.endsWith(":runQuery")), false);
  await assert.rejects(
    operation(actorId, "draft.update", { draftId: "SEARCH-ASSIGN", updates: { participants: [{ id: "slot", userId: "dan" }] } }),
    (error) => error.status === 403,
  );
}
for (const uid of ["dan", "legacy-uid", "document-uid"]) {
  const candidate = legacyMatches.users.find((entry) => entry.uid === uid);
  await operation("owner", "draft.update", {
    draftId: "SEARCH-ASSIGN",
    updates: { participants: [{ id: "slot", name: candidate.displayName, userId: candidate.uid, uid: candidate.uid, email: "forged@example.test", picks: [] }] },
  });
  const assigned = await operation(uid, "draft.access", { draftId: "SEARCH-ASSIGN" });
  assert.equal(assigned.participantIndex, 0);
  assert.equal(assigned.participants[0].userId, uid);
  await operation(uid, "draft.priorities", { draftId: "SEARCH-ASSIGN", priorities: ["team-b", "team-a"] });
  assert.deepEqual(firestore.read("draftPrivate/SEARCH-ASSIGN").playerPriorities[uid], ["team-b", "team-a"]);
  // Assigning a uid with a guessed email must not resolve the real address.
  assert.equal(firestore.read("draftPrivate/SEARCH-ASSIGN").participants[0].email, "");
  const ownerView = await operation("owner", "draft.access", { draftId: "SEARCH-ASSIGN" });
  assert.equal(ownerView.participants[0].email, "");
}
// Supplying the exact known address keeps it, matching the exact-email search flow.
await operation("owner", "draft.update", {
  draftId: "SEARCH-ASSIGN",
  updates: { participants: [{ id: "slot", name: "Dan", userId: "dan", uid: "dan", email: "REGISTERED@example.test", picks: [] }] },
});
assert.equal(firestore.read("draftPrivate/SEARCH-ASSIGN").participants[0].email, "registered@example.test");
await operation("owner", "draft.update", { draftId: "SEARCH-ASSIGN", updates: { status: "completed" } });
await assert.rejects(
  operation("owner", "draft.search-users", { draftId: "SEARCH-ASSIGN", prefix: "da" }),
  (error) => error.status === 403,
);
console.log("✓ Legacy uid/userId profiles and mixed-case prefixes are found with only UID/name returned");
console.log("✓ Only the organizer can search/assign before start; assigned players can save their own priorities");

const sentMessage = await operation("player-1", "draft.message", { draftId: "ROOM1", text: "Ahoj!" });
assert.equal(sentMessage.status, "sent");
const storedMessage = firestore.read(`publicDrafts/ROOM1/messages/${sentMessage.messageId}`);
assert.equal(storedMessage.userId, undefined);
assert.equal(storedMessage.uid, undefined);
assert.equal(storedMessage.displayName, "Player One");
assert.equal(storedMessage.role, "participant");
assert.equal(storedMessage.text, "Ahoj!");
assert.match(storedMessage.authorId, /^[A-Za-z0-9_-]{22}$/);
const authorAccess = await operation("player-1", "draft.access", { draftId: "ROOM1" });
assert.equal(authorAccess.chatAuthorId, storedMessage.authorId);
const readerAccess = await operation("player-2", "draft.access", { draftId: "ROOM1" });
assert.notEqual(readerAccess.chatAuthorId, storedMessage.authorId);
const crossDraftAccess = await operation("player-1", "draft.access", { draftId: "SEARCH-ASSIGN" });
assert.notEqual(crossDraftAccess.chatAuthorId, storedMessage.authorId);
const ownerMessage = await operation("owner", "draft.message", { draftId: "ROOM1", text: "Vítejte" });
assert.equal(firestore.read(`publicDrafts/ROOM1/messages/${ownerMessage.messageId}`).role, "admin");
assert.equal(firestore.read(`publicDrafts/ROOM1/messages/${ownerMessage.messageId}`).userId, undefined);
await assert.rejects(
  operation("stranger", "draft.message", { draftId: "ROOM1", text: "spy" }),
  (error) => error.status === 403,
);
console.log("✓ Chat messages publish an opaque per-draft author ID instead of the sender's UID");

let searchRequestCount = 0;
const brokenSearchRequest = async (input, init) => {
  if (String(input).endsWith(":runQuery")) {
    searchRequestCount++;
    return Response.json({ error: { status: "INVALID_ARGUMENT", message: "private-email@example.test private-token" } }, { status: 400 });
  }
  return firestore.fetchMock(input, init);
};
await assert.rejects(
  executeFirestoreSecurityOperation(
    env, { uid: "owner" }, { operation: "draft.search-users", draftId: "ROOM1", prefix: "da" }, brokenSearchRequest,
  ),
  (error) => {
    assert.equal(error.status, 400);
    assert.equal(error.operation, "Firestore user search");
    assert.equal(error.reason, "INVALID_ARGUMENT");
    assert.doesNotMatch(error.message, /private-email|private-token/);
    return true;
  },
);
assert.ok(searchRequestCount > 0 && searchRequestCount <= 8);
console.log("✓ A rejected upstream query stays an explicit failure and its body never enters diagnostics");

firestore.seed("publicDrafts/PRIVATE-PICK", {
  status: "drafting",
  participants: [{ id: "slot", name: "Dan", picks: [] }],
  pickOrder: [0],
  currentPickIndex: 0,
  availableItemIds: ["team-a", "team-b"],
  draftItems: [{ id: "team-a", name: "Team A" }, { id: "team-b", name: "Team B" }],
  teamRanking: ["team-a", "team-b"],
  history: [],
  turnDurationSeconds: 15,
  turnStartedAt: { __firestoreTimestamp: true, value: new Date(Date.now() - 30_000).toISOString() },
});
firestore.seed("draftPrivate/PRIVATE-PICK", {
  ownerUserId: "owner",
  participants: [{ userId: "", uid: "dan", email: "registered@example.test" }],
  playerPriorities: {},
});
await operation("dan", "draft.priorities", { draftId: "PRIVATE-PICK", priorities: ["team-b", "team-a"] });
const privatePick = await runImmediateDraftPick(
  env, { draftId: "PRIVATE-PICK", userId: "owner", expectedPickIndex: 0 }, firestore.fetchMock,
);
assert.equal(privatePick.status, "picked");
assert.equal(privatePick.itemId, "team-b");
assert.equal(privatePick.reason, "player-priorities");
assert.equal(firestore.read("publicDrafts/PRIVATE-PICK").participants[0].userId, undefined);
console.log("✓ Autopick joins private participant UID to priorities saved through the Worker");

function seedAutoPick(draftId, publicOverrides = {}, privateOverrides = {}) {
  firestore.seed(`publicDrafts/${draftId}`, {
    title: "Autopick test",
    status: "drafting",
    participants: [
      { id: "slot-1", name: "Player One", picks: [], status: "ready" },
      { id: "slot-2", name: "Player Two", picks: [], status: "ready" },
    ],
    pickOrder: [0, 1, 0, 1],
    currentPickIndex: 0,
    availableItemIds: ["team-a", "team-b", "team-c", "team-d"],
    draftItems: ["team-a", "team-b", "team-c", "team-d"].map((id) => ({ id, name: id })),
    teamRanking: ["team-a", "team-b", "team-c", "team-d"],
    history: [],
    turnDurationSeconds: 15,
    turnStartedAt: { __firestoreTimestamp: true, value: new Date(Date.now() - 30_000).toISOString() },
    ...publicOverrides,
  });
  firestore.seed(`draftPrivate/${draftId}`, {
    ownerUserId: "owner",
    participants: [
      { userId: "", uid: "player-1", email: "player1@example.test", participantPin: "112233" },
      { userId: "player-2", uid: "wrong-uid", email: "player2@example.test" },
    ],
    playerPriorities: {},
    ...privateOverrides,
  });
}
function expireAutoPick(draftId) {
  firestore.seed(`publicDrafts/${draftId}`, {
    ...firestore.read(`publicDrafts/${draftId}`),
    turnStartedAt: { __firestoreTimestamp: true, value: new Date(Date.now() - 30_000).toISOString() },
  });
}

{
  const draftId = "PRESENCE-TEST";
  seedAutoPick(draftId, { status: "paused" });

  await operation("player-1", "draft.presence", { draftId });
  const presencePath = [...firestore.documents.keys()].find((path) =>
    path.startsWith(`draftPrivate/${draftId}/presence/`),
  );
  assert.ok(presencePath);
  const presence = firestore.read(presencePath);
  assert.equal(presence.userId, "player-1");
  assert.ok(Date.parse(presence.lastSeenAt.value) > 0);
  await operation("player-1", "draft.presence", { draftId });
  assert.equal([...firestore.documents.keys()].filter((path) =>
    path.startsWith(`draftPrivate/${draftId}/presence/`),
  ).length, 1);

  await assert.rejects(
    operation("stranger", "draft.presence", { draftId }),
    (error) => error.status === 403,
  );
  await assert.rejects(
    operation("owner", "draft.presence", { draftId }),
    (error) => error.status === 403,
  );
  assert.equal([...firestore.documents.keys()].filter((path) =>
    path.startsWith(`draftPrivate/${draftId}/presence/`),
  ).length, 1);
  console.log("✓ Presence writes are server-authorized, private, and limited to the assigned participant");
}

{
  const draftId = "PAUSE-RESUME";
  const originalStartedAt = new Date(Date.now() - 37_000).toISOString();
  seedAutoPick(draftId, {
    turnDurationSeconds: 120,
    turnStartedAt: { __firestoreTimestamp: true, value: originalStartedAt },
  });

  await operation("owner", "draft.update", { draftId, updates: { status: "paused" } });
  const paused = firestore.read(`publicDrafts/${draftId}`);
  assert.equal(paused.status, "paused");
  assert.equal(paused.currentPickIndex, 0);
  assert.ok(paused.pausedTurnRemainingSeconds >= 82 && paused.pausedTurnRemainingSeconds <= 83);

  const immediateWhilePaused = await runImmediateDraftPick(
    env, { draftId, userId: "player-1", expectedPickIndex: 0 }, firestore.fetchMock,
  );
  const cronWhilePaused = await runExpiredDraftPicks(env, firestore.fetchMock);
  assert.equal(immediateWhilePaused.status, "changed");
  assert.equal(cronWhilePaused.candidates, 0);
  assert.equal(firestore.read(`publicDrafts/${draftId}`).currentPickIndex, 0);

  for (let cycle = 0; cycle < 2; cycle += 1) {
    const remainingBeforeResume = firestore.read(`publicDrafts/${draftId}`).pausedTurnRemainingSeconds;
    await operation("owner", "draft.update", { draftId, updates: { status: "drafting" } });
    const resumed = firestore.read(`publicDrafts/${draftId}`);
    const resumedStartedAt = resumed.turnStartedAt?.value ?? resumed.turnStartedAt;
    assert.equal(resumed.status, "drafting");
    assert.equal(resumed.currentPickIndex, 0);
    assert.equal(resumed.pausedTurnRemainingSeconds, undefined);
    assert.notEqual(resumedStartedAt, originalStartedAt);
    const resumedRemaining = Math.ceil(
      (Date.parse(resumedStartedAt) + 120_000 - Date.now()) / 1000,
    );
    assert.ok(resumedRemaining >= remainingBeforeResume - 1);
    assert.ok(resumedRemaining <= remainingBeforeResume);

    if (cycle === 0) {
      await operation("owner", "draft.update", { draftId, updates: { status: "paused" } });
      const pausedAgain = firestore.read(`publicDrafts/${draftId}`);
      assert.equal(pausedAgain.currentPickIndex, 0);
      assert.ok(pausedAgain.pausedTurnRemainingSeconds <= remainingBeforeResume);
    }
  }
  console.log("✓ Pause/resume preserves remaining time and current pick across repeated cycles; immediate and Cron autopicks stay idle while paused");
}

{
  const draftId = "LEGACY-PAUSED";
  seedAutoPick(draftId, {
    status: "paused",
    turnStartedAt: { __firestoreTimestamp: true, value: new Date(Date.now() - 60_000).toISOString() },
  });
  await operation("owner", "draft.update", { draftId, updates: { status: "drafting" } });

  const resumed = firestore.read(`publicDrafts/${draftId}`);
  const resumedStartedAt = resumed.turnStartedAt?.value ?? resumed.turnStartedAt;
  const remainingSeconds = Math.ceil((Date.parse(resumedStartedAt) + 15_000 - Date.now()) / 1000);
  assert.equal(resumed.status, "drafting");
  assert.equal(resumed.pausedTurnRemainingSeconds, undefined);
  assert.ok(remainingSeconds >= 14 && remainingSeconds <= 15);
  console.log("✓ Legacy paused drafts without saved time resume with a fresh turn duration");
}

const adminPickFixtureTimer = {
  turnDurationSeconds: 15,
  turnStartedAt: { __firestoreTimestamp: true, value: new Date().toISOString() },
};
seedAutoPick("ADMIN-NOT-PLAYER", adminPickFixtureTimer);
await assert.rejects(
  operation("global-admin", "draft.pick", {
    draftId: "ADMIN-NOT-PLAYER",
    itemId: "team-a",
    expectedPickIndex: 0,
  }),
  (error) => error.status === 403,
);
assert.equal(firestore.read("publicDrafts/ADMIN-NOT-PLAYER").history.length, 0);

seedAutoPick("ADMIN-AS-PLAYER", adminPickFixtureTimer, {
  participants: [{ userId: "global-admin" }, { userId: "player-2" }],
});
const adminPlayerPick = await operation("global-admin", "draft.pick", {
  draftId: "ADMIN-AS-PLAYER",
  itemId: "team-a",
  expectedPickIndex: 0,
});
assert.equal(adminPlayerPick.status, "picked");
assert.equal(firestore.read("publicDrafts/ADMIN-AS-PLAYER").history.length, 1);

seedAutoPick("ORGANIZER-AS-PLAYER", {
  ...adminPickFixtureTimer,
  participants: [{ id: "slot-1", name: "Owner", picks: [] }, { id: "slot-2", name: "Player Two", picks: [] }],
}, {
  participants: [
    { userId: "owner", email: "owner@example.test" },
    { userId: "player-2", email: "player2@example.test" },
  ],
});
await operation("owner", "draft.priorities", {
  draftId: "ORGANIZER-AS-PLAYER",
  priorities: ["team-b", "team-a"],
});
const organizerPlayerPick = await operation("owner", "draft.pick", {
  draftId: "ORGANIZER-AS-PLAYER",
  itemId: "team-b",
  expectedPickIndex: 0,
});
assert.equal(organizerPlayerPick.status, "picked");
assert.deepEqual(
  firestore.read("draftPrivate/ORGANIZER-AS-PLAYER").playerPriorities.owner,
  ["team-b", "team-a"],
);

seedAutoPick("SUPERADMIN-AS-PLAYER", {
  ...adminPickFixtureTimer,
  participants: [{ id: "slot-1", name: "Superadmin", picks: [] }, { id: "slot-2", name: "Player Two", picks: [] }],
}, {
  participants: [
    { userId: "superadmin", email: "superadmin@example.test" },
    { userId: "player-2", email: "player2@example.test" },
  ],
});
const superadminPlayerPick = await operation("superadmin", "draft.pick", {
  draftId: "SUPERADMIN-AS-PLAYER",
  itemId: "team-a",
  expectedPickIndex: 0,
});
assert.equal(superadminPlayerPick.status, "picked");

seedAutoPick("ADMIN-UPDATE-PICK", adminPickFixtureTimer);
const updatePickBefore = firestore.read("publicDrafts/ADMIN-UPDATE-PICK");
await assert.rejects(
  operation("global-admin", "draft.update", {
    draftId: "ADMIN-UPDATE-PICK",
    updates: {
      history: [{ type: "pick", participantIndex: 0, itemId: "team-a" }],
    },
  }),
  (error) => error.status === 400,
);
await assert.rejects(
  operation("global-admin", "draft.update", {
    draftId: "ADMIN-UPDATE-PICK",
    updates: {
      participants: updatePickBefore.participants.map((participant, index) =>
        index === 0 ? { ...participant, picks: ["team-a"] } : participant,
      ),
      availableItemIds: updatePickBefore.availableItemIds.filter((itemId) => itemId !== "team-a"),
    },
  }),
  (error) => error.status === 400,
);
assert.deepEqual(firestore.read("publicDrafts/ADMIN-UPDATE-PICK"), updatePickBefore);
console.log("✓ Admin picks are rejected through draft.pick and draft.update, while assigned admins keep their own turn");

for (const status of ["drafting", "paused", "completed"]) {
  const draftId = `NO-UNDO-${status}`;
  const originalPick = { type: "pick", participantIndex: 0, itemId: "team-a" };
  seedAutoPick(draftId, {
    status,
    turnDurationSeconds: null,
    currentPickIndex: 1,
    history: [originalPick],
    participants: [
      { id: "slot-1", name: "Player One", picks: ["team-a"] },
      { id: "slot-2", name: "Player Two", picks: [] },
    ],
    availableItemIds: ["team-b", "team-c", "team-d"],
  });
  const original = firestore.read(`publicDrafts/${draftId}`);
  const originalPrivate = firestore.read(`draftPrivate/${draftId}`);
  for (const actor of ["owner", "global-admin"]) {
    for (const updates of [
      { currentPickIndex: 0, history: [], availableItemIds: ["team-a", ...original.availableItemIds] },
      { currentPickIndex: 0 },
      { history: [] },
      { history: [{ ...originalPick, itemId: "team-b" }] },
      { participants: original.participants.map((participant) => ({ ...participant, picks: [] })) },
      { participants: [{ ...original.participants[0], id: "renamed-slot", picks: [] }, original.participants[1]] },
      { availableItemIds: ["team-a", ...original.availableItemIds] },
    ]) {
      await assert.rejects(
        operation(actor, "draft.update", { draftId, updates }),
        (error) => error.status === 400 || error.status === 409,
      );
      assert.deepEqual(firestore.read(`publicDrafts/${draftId}`), original);
      assert.deepEqual(firestore.read(`draftPrivate/${draftId}`), originalPrivate);
    }
    await assert.rejects(operation(actor, "draft.undo", { draftId }), (error) => error.status === 400);
  }
  await operation("owner", "draft.update", {
    draftId,
    updates: {
      participants: [{ ...original.participants[0], picks: ["team-b"] }, original.participants[1]],
      availableItemIds: ["team-a", "team-c", "team-d"],
      history: [...original.history, { type: "replace", participantIndex: 0, oldItemId: "team-a", newItemId: "team-b" }],
    },
  });
  const replaced = firestore.read(`publicDrafts/${draftId}`);
  assert.equal(replaced.currentPickIndex, 1);
  assert.deepEqual(replaced.history[0], originalPick);
  assert.equal(replaced.history[1].type, "replace");
  assert.deepEqual(replaced.participants[0].picks, ["team-b"]);
}
console.log("✓ Owner/admin cannot rewind active, paused or completed picks through the Worker; append-only history and team replacement remain functional");

async function triggerAutoPick(path, draftId, index = 0, actorId = "owner") {
  if (path === "cron") {
    const result = await runExpiredDraftPicks(env, firestore.fetchMock);
    assert.equal(result.picked, 1);
  } else {
    const result = await runImmediateDraftPick(
      env, { draftId, userId: actorId, expectedPickIndex: index }, firestore.fetchMock,
    );
    assert.equal(result.status, "picked");
  }
  return firestore.read(`publicDrafts/${draftId}`);
}
function assertPublicPickPrivacy(draftId, privateBefore) {
  const publicFields = firestore.read(`publicDrafts/${draftId}`);
  assert.equal(publicFields.playerPriorities, undefined);
  assert.equal(publicFields.ownerUserId, undefined);
  for (const participant of publicFields.participants) {
    for (const key of ["userId", "uid", "email", "participantPin", "joinedAt"]) {
      assert.equal(participant[key], undefined);
    }
    assert.deepEqual(participant.priorities, []);
  }
  assert.deepEqual(firestore.read(`draftPrivate/${draftId}`), privateBefore);
}

for (const path of ["immediate", "cron"]) {
  const draftId = `RANKS-${path}`;
  seedAutoPick(draftId);
  await operation("player-1", "draft.priorities", { draftId, priorities: ["team-b", "team-c", "team-a", "team-d"] });
  await operation("player-2", "draft.priorities", { draftId, priorities: ["team-b", "team-d", "team-c", "team-a"] });
  const privateBefore = firestore.read(`draftPrivate/${draftId}`);
  const callsBefore = firestore.calls.length;
  for (const [index, expected] of ["team-b", "team-d", "team-c", "team-a"].entries()) {
    expireAutoPick(draftId);
    const result = await triggerAutoPick(path, draftId, index, "player-2");
    assert.equal(result.history.at(-1).itemId, expected);
    assert.equal(result.history.at(-1).autoPickReason, "player-priorities");
    assert.equal(result.history.at(-1).participantIndex, [0, 1, 0, 1][index]);
    assertPublicPickPrivacy(draftId, privateBefore);
  }
  const completed = firestore.read(`publicDrafts/${draftId}`);
  assert.deepEqual(completed.participants.map((participant) => participant.picks), [["team-b", "team-c"], ["team-d", "team-a"]]);
  assert.equal(completed.status, "completed");
  assert.equal(completed.turnStartedAt, undefined);
  const repeated = await runImmediateDraftPick(
    env, { draftId, userId: "player-1", expectedPickIndex: 3 }, firestore.fetchMock,
  );
  assert.equal(repeated.status, "changed");
  assert.equal((await runExpiredDraftPicks(env, firestore.fetchMock)).picked, 0);
  assert.equal(firestore.read(`publicDrafts/${draftId}`).history.length, 4);
  const autoPickReads = firestore.calls.slice(callsBefore)
    .filter((call) => call.url.includes(`/${draftId}?transaction=`));
  for (const call of autoPickReads.filter((entry) => entry.url.includes("/publicDrafts/"))) {
    const transaction = new URL(call.url).searchParams.get("transaction");
    assert.ok(autoPickReads.some((entry) => entry.url.includes("/draftPrivate/") &&
      new URL(entry.url).searchParams.get("transaction") === transaction));
  }
  console.log(`✓ ${path}: separate player rankings, taken-team skipping, repeated turns and no private-data publication`);
}

for (const path of ["immediate", "cron"]) {
  for (const priorities of [undefined, [], ["team-a", "team-b"]]) {
    const draftId = `DEFAULT-${path}-${priorities?.length ?? "none"}`;
    seedAutoPick(draftId, {
      availableItemIds: ["team-c", "team-d"],
      teamRanking: ["team-d", "team-c", "team-b", "team-a"],
      participants: [
        { id: "slot-1", name: "Player One", picks: [], priorities: ["team-c"], userId: "forged-public-id" },
        { id: "slot-2", name: "Player Two", picks: [] },
      ],
      playerPriorities: { "forged-public-id": ["team-c"], "player-1": ["team-c"] },
    });
    if (priorities) await operation("player-1", "draft.priorities", { draftId, priorities });
    const result = await triggerAutoPick(path, draftId);
    assert.equal(result.history.at(-1).itemId, "team-d");
    assert.equal(result.history.at(-1).autoPickReason, "organizer-ranking");
  }
  console.log(`✓ ${path}: missing, empty and exhausted private priorities use draft ranking, not stale public priorities`);
}

for (const path of ["immediate", "cron"]) {
  const draftId = `LATEST-${path}`;
  seedAutoPick(draftId);
  await operation("player-1", "draft.priorities", { draftId, priorities: ["team-b", "team-a"] });
  await operation("player-1", "draft.priorities", { draftId, priorities: ["team-c", "team-b"] });
  assert.equal((await triggerAutoPick(path, draftId)).history.at(-1).itemId, "team-c");
  console.log(`✓ ${path}: a confirmed priority change immediately before autopick is used`);

  const raceId = `RACE-${path}`;
  seedAutoPick(raceId);
  await operation("player-1", "draft.priorities", { draftId: raceId, priorities: ["team-b", "team-a"] });
  const callsBefore = firestore.calls.length;
  firestore.beforeNextCommit(async () => {
    await operation("player-1", "draft.priorities", { draftId: raceId, priorities: ["team-d", "team-c"] });
  });
  const raced = await triggerAutoPick(path, raceId);
  assert.equal(raced.history.at(-1).itemId, "team-d");
  assert.equal(raced.history.length, 1);
  assert.equal(raced.currentPickIndex, 1);
  const commitCalls = firestore.calls.slice(callsBefore).filter((call) => call.url.endsWith(":commit"));
  assert.equal(commitCalls.length, 3);
  const pickTransactions = new Set(commitCalls.map((call) => JSON.parse(call.init.body))
    .filter((body) => body.writes.length === 1).map((body) => body.transaction));
  const privateReads = firestore.calls.slice(callsBefore)
    .filter((call) => call.url.includes(`/draftPrivate/${raceId}?transaction=`) &&
      pickTransactions.has(new URL(call.url).searchParams.get("transaction")));
  assert.equal(privateReads.length, 2);
  assert.notEqual(new URL(privateReads[0].url).searchParams.get("transaction"), new URL(privateReads[1].url).searchParams.get("transaction"));
  console.log(`✓ ${path}: priority changes during the transaction abort the stale pick and retry with latest private data`);
}

seedAutoPick("CONCURRENT-PICKS");
await operation("player-1", "draft.priorities", { draftId: "CONCURRENT-PICKS", priorities: ["team-c", "team-b"] });
const concurrentBefore = firestore.read("draftPrivate/CONCURRENT-PICKS");
const [cronPick, instantPick] = await Promise.all([
  runExpiredDraftPicks(env, firestore.fetchMock),
  runImmediateDraftPick(env, { draftId: "CONCURRENT-PICKS", userId: "player-2", expectedPickIndex: 0 }, firestore.fetchMock),
]);
assert.equal(cronPick.picked + Number(instantPick.status === "picked"), 1);
assert.equal(firestore.read("publicDrafts/CONCURRENT-PICKS").history.length, 1);
assert.equal(firestore.read("publicDrafts/CONCURRENT-PICKS").history[0].itemId, "team-c");
assertPublicPickPrivacy("CONCURRENT-PICKS", concurrentBefore);
console.log("✓ Cron and browser racing the same expired turn commit exactly one player-priority pick");

for (const actorId of ["superadmin", "global-admin"]) {
  const draftId = `SUPERADMIN-AUTOPICK-${actorId}`;
  seedAutoPick(draftId, {}, { ownerUserId: "organizer-2" });
  const result = await runImmediateDraftPick(
    env,
    { draftId, userId: actorId, expectedPickIndex: 0 },
    firestore.fetchMock,
  );
  assert.equal(result.status, "picked");
  assert.equal(firestore.read(`publicDrafts/${draftId}`).currentPickIndex, 1);
}
console.log("✓ Superadmin and legacy admin can immediately autopick any draft through transactional profile authorization");

seedAutoPick("DEMOTED-OWNER-AUTOPICK", {}, { ownerUserId: "demoted-owner" });
const demotedOwnerPick = await runImmediateDraftPick(
  env,
  { draftId: "DEMOTED-OWNER-AUTOPICK", userId: "demoted-owner", expectedPickIndex: 0 },
  firestore.fetchMock,
);
assert.equal(demotedOwnerPick.status, "forbidden");
assert.equal(firestore.read("publicDrafts/DEMOTED-OWNER-AUTOPICK").currentPickIndex, 0);
console.log("✓ A demoted owner cannot autopick as a manager unless separately assigned as a participant");

seedAutoPick("PLAYER-AUTOPICK-RACE");
await operation("player-1", "draft.priorities", {
  draftId: "PLAYER-AUTOPICK-RACE",
  priorities: ["team-b", "team-a"],
});
const manualAutoRace = await Promise.allSettled([
  operation("player-1", "draft.pick", {
    draftId: "PLAYER-AUTOPICK-RACE",
    itemId: "team-a",
    expectedPickIndex: 0,
  }),
  runImmediateDraftPick(
    env,
    { draftId: "PLAYER-AUTOPICK-RACE", userId: "owner", expectedPickIndex: 0 },
    firestore.fetchMock,
  ),
]);
const racedPlayerDraft = firestore.read("publicDrafts/PLAYER-AUTOPICK-RACE");
assert.equal(racedPlayerDraft.history.length, 1);
assert.equal(racedPlayerDraft.currentPickIndex, 1);
assert.equal(new Set(racedPlayerDraft.history.map((entry) => entry.itemId)).size, 1);
if (manualAutoRace[0].status === "rejected") {
  assert.equal(manualAutoRace[0].reason.status, 409);
}
assert.ok(
  manualAutoRace[1].status === "fulfilled" &&
    ["picked", "not-expired", "changed"].includes(manualAutoRace[1].value.status),
);
console.log("✓ A player pick racing autopick commits only one team and never advances the turn twice");

seedAutoPick("UNASSIGNED-PICK", {}, { participants: [{}, { userId: "player-2" }] });
const forbiddenPick = await runImmediateDraftPick(
  env, { draftId: "UNASSIGNED-PICK", userId: "player-1", expectedPickIndex: 0 }, firestore.fetchMock,
);
assert.equal(forbiddenPick.status, "forbidden");
const privateFailure = async (input, init) => {
  if (String(input).includes("/draftPrivate/UNASSIGNED-PICK")) {
    return Response.json({ error: { status: "UNAVAILABLE" } }, { status: 503 });
  }
  return firestore.fetchMock(input, init);
};
await assert.rejects(
  runImmediateDraftPick(env, { draftId: "UNASSIGNED-PICK", userId: "owner", expectedPickIndex: 0 }, privateFailure),
  (error) => error.status === 503,
);
assert.equal(firestore.read("publicDrafts/UNASSIGNED-PICK").history.length, 0);
firestore.seed("publicDrafts/UNASSIGNED-PICK", { ...firestore.read("publicDrafts/UNASSIGNED-PICK"), status: "paused" });
console.log("✓ Unassigned callers and private-read failures do not pick or fall back silently");

const playerAccess = await operation("player-1", "draft.access", { draftId: "ROOM1" });
const ownerAccess = await operation("owner", "draft.access", { draftId: "ROOM1" });
assert.equal(playerAccess.role, "participant");
assert.equal(playerAccess.participants[0].userId, "player-1");
// The forged address supplied at creation was never resolved to the profile email.
assert.equal(playerAccess.participants[0].email, "");
assert.equal(ownerAccess.participants[0].email, "");
// The owner keeps an address only when it was already supplied correctly.
assert.equal(ownerAccess.participants[1].email, "player2@example.test");
assert.equal(playerAccess.participants[1].userId, undefined);
const strangerAccess = await operation("stranger", "draft.access", { draftId: "ROOM1" });
assert.equal(strangerAccess.authorized, false);
assert.equal(strangerAccess.participants[0].email, undefined);
console.log("✓ Private participant data is returned only to the owner, admin or matching participant");

firestore.seed("publicDrafts/UID-ONLY", {
  title: "Legacy UID participant",
  status: "waiting",
  participants: [{ id: "p1", name: "Player One", picks: [], userId: "", uid: "player-1" }],
});
const uidAccess = await operation("player-1", "draft.access", { draftId: "UID-ONLY" });
assert.equal(uidAccess.authorized, true);
assert.equal(uidAccess.participantIndex, 0);
assert.equal(uidAccess.participants[0].userId, "player-1");
await operation("player-1", "draft.priorities", {
  draftId: "UID-ONLY",
  priorities: ["team-b", "team-a"],
});
assert.deepEqual(firestore.read("draftPrivate/UID-ONLY").playerPriorities["player-1"], ["team-b", "team-a"]);
console.log("✓ A legacy UID is recognized when the canonical userId is empty");

firestore.seed("publicDrafts/PRIVATE-UID", {
  title: "Private UID participant",
  status: "waiting",
  participants: [{ id: "p1", name: "Player One", picks: [], userId: "stranger" }],
});
firestore.seed("draftPrivate/PRIVATE-UID", {
  ownerUserId: "owner",
  participants: [{ userId: "", uid: "player-1" }],
  playerPriorities: {},
});
assert.equal((await operation("player-1", "draft.access", { draftId: "PRIVATE-UID" })).participantIndex, 0);
assert.equal((await operation("stranger", "draft.access", { draftId: "PRIVATE-UID" })).authorized, false);
await operation("player-1", "draft.priorities", { draftId: "PRIVATE-UID", priorities: ["team-a"] });
assert.equal(firestore.read("draftPrivate/PRIVATE-UID").participants[0].userId, "player-1");
console.log("✓ Private UID compatibility never grants access using public participant identifiers");

firestore.seed("draftPrivate/PRIVATE-UID", {
  ownerUserId: "owner",
  participants: [{ userId: "player-2", uid: "player-1" }],
  playerPriorities: {},
});
assert.equal((await operation("player-1", "draft.access", { draftId: "PRIVATE-UID" })).authorized, false);
await assert.rejects(
  operation("player-1", "draft.priorities", { draftId: "PRIVATE-UID", priorities: ["team-a"] }),
  (error) => error.status === 403,
);
assert.equal((await operation("player-2", "draft.access", { draftId: "PRIVATE-UID" })).participantIndex, 0);
console.log("✓ A nonempty canonical userId takes precedence over a conflicting legacy UID");

await operation("owner", "draft.create", {
  draftId: "CREATE-UID",
  data: { title: "UID creation", participants: [{ id: "p1", userId: "", uid: "player-1" }] },
});
assert.equal(firestore.read("draftPrivate/CREATE-UID").participants[0].userId, "player-1");
await operation("owner", "draft.update", {
  draftId: "CREATE-UID",
  updates: { participants: [{ id: "p1", userId: "", uid: "player-2" }] },
});
assert.equal((await operation("player-2", "draft.access", { draftId: "CREATE-UID" })).participantIndex, 0);
assert.equal((await operation("player-1", "draft.access", { draftId: "CREATE-UID" })).authorized, false);
await operation("owner", "draft.update", {
  draftId: "CREATE-UID",
  updates: { participants: [{ id: "p1", userId: "", uid: "" }] },
});
await assert.rejects(
  operation("player-2", "draft.priorities", { draftId: "CREATE-UID", priorities: ["team-a"] }),
  (error) => error.status === 403,
);
console.log("✓ UID assignments survive creation and updates; removing an assignment revokes access");

await assert.rejects(
  operation("stranger", "draft.update", {
    draftId: "ROOM1",
    updates: { title: "Unauthorized edit" },
  }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("player-1", "draft.update", {
    draftId: "ROOM1",
    updates: { title: "Participant edit" },
  }),
  (error) => error.status === 403,
);
console.log("✓ Draft edits reject unrelated users and participants");

await operation("owner", "draft.update", {
  draftId: "ROOM1",
  updates: {
    participants: [
      { ...playerAccess.participants[0], participantPin: "778899" },
      playerAccess.participants[1],
    ],
  },
  expected: {
    status: "waiting",
    participantOrderDrawn: false,
    participants: ownerAccess.participants,
  },
});
assert.equal(firestore.read("publicDrafts/ROOM1").participants[0].participantPin, undefined);
assert.equal(firestore.read("draftPrivate/ROOM1").participants[0].participantPin, "778899");
console.log("✓ Organizer participant updates keep PINs out of public draft data");

firestore.seed("publicDrafts/DRAW", {
  title: "Draw test",
  sport: "NHL",
  status: "waiting",
  participantCount: 3,
  participantOrderDrawn: false,
  pickOrder: Array.from({ length: 32 }, (_, index) => index % 3),
  draftItems: getTeamsForSport("NHL"),
  availableItemIds: getTeamsForSport("NHL").map((team) => team.id),
  teamRanking: getTeamsForSport("NHL").map((team) => team.id),
  participants: [
    { id: "p1", name: "Player One", picks: [] },
    { id: "p2", name: "Player Two", picks: [] },
    { id: "p3", name: "Player One second position", picks: [] },
  ],
});
firestore.seed("draftPrivate/DRAW", {
  ownerUserId: "owner",
  participants: [
    { userId: "player-1", participantId: "p1", email: "player1@example.test" },
    { userId: "player-2", participantId: "p2", email: "player2@example.test" },
    { userId: "player-1", participantId: "p3", email: "player1@example.test" },
  ],
  playerPriorities: {},
});
const drawPayload = {
  draftId: "DRAW",
  expectedParticipantIds: ["p1", "p2", "p3"],
};
const concurrentDraws = await Promise.allSettled([
  operation("owner", "draft.draw", drawPayload),
  operation("owner", "draft.draw", drawPayload),
]);
assert.equal(concurrentDraws.filter((result) => result.status === "fulfilled").length, 1);
const drawnPublicParticipants = firestore.read("publicDrafts/DRAW").participants;
const drawnPrivateParticipants = firestore.read("draftPrivate/DRAW").participants;
const drawnTimestamp = firestore.read("publicDrafts/DRAW").participantDrawStartedAt.value;
assert.equal(firestore.read("publicDrafts/DRAW").participantOrderDrawn, true);
assert.ok(Date.parse(drawnTimestamp) > 0);
assert.deepEqual(
  new Set(drawnPublicParticipants.map((participant) => participant.id)),
  new Set(["p1", "p2", "p3"]),
);
assert.deepEqual(
  drawnPublicParticipants.map((participant) => participant.id),
  drawnPrivateParticipants.map((participant) => participant.participantId),
);
assert.deepEqual(
  Object.fromEntries(drawnPrivateParticipants.map((participant) => [participant.participantId, participant.userId])),
  { p1: "player-1", p2: "player-2", p3: "player-1" },
);
assert.equal(Object.hasOwn(drawPayload, "participants"), false);
await assert.rejects(
  operation("owner", "draft.draw", drawPayload),
  (error) => error.status === 409,
);
await assert.rejects(
  operation("owner", "draft.update", {
    draftId: "DRAW",
    updates: { participants: [...drawnPublicParticipants].reverse() },
  }),
  (error) => error.status === 409,
);
const drawAccess = await operation("owner", "draft.access", { draftId: "DRAW" });
const drawStartPayload = {
  draftId: "DRAW",
  expectedParticipants: drawAccess.participants,
  expectedTeamRanking: getTeamsForSport("NHL").map((team) => team.id),
  teamRanking: getTeamsForSport("NHL").map((team) => team.id),
};
await assert.rejects(
  operation("owner", "draft.start", {
    ...drawStartPayload,
    participants: [...drawAccess.participants].reverse(),
  }),
  (error) => error.status === 409,
);
await operation("owner", "draft.start", {
  ...drawStartPayload,
  participants: drawAccess.participants,
});
assert.equal(firestore.read("publicDrafts/DRAW").status, "drafting");
assert.equal(firestore.read("publicDrafts/DRAW").participantOrderDrawn, true);
assert.equal(
  firestore.read("publicDrafts/DRAW").participantDrawStartedAt.value,
  drawnTimestamp,
);
assert.deepEqual(
  firestore.read("publicDrafts/DRAW").participants.map((participant) => participant.id),
  drawnPublicParticipants.map((participant) => participant.id),
);
console.log("✓ Concurrent server draws create one immutable permutation, preserve repeated-player assignments and cannot be reordered via update/start");

firestore.seed("publicDrafts/NO-RANKING", {
  title: "Draft without ranking",
  status: "waiting",
  participantCount: 1,
  participants: [{ id: "p1", name: "Player One", picks: [] }],
  pickOrder: [0],
  availableItemIds: ["team-a"],
});
firestore.seed("draftPrivate/NO-RANKING", {
  ownerUserId: "owner",
  participants: [{ userId: "player-1", email: "player1@example.test" }],
  playerPriorities: {},
});
await operation("owner", "draft.start", {
  draftId: "NO-RANKING",
  expectedTeamRanking: [],
  participants: [{ id: "p1", name: "Player One", userId: "player-1", picks: [] }],
  teamRanking: ["team-a"],
});
assert.equal(firestore.read("publicDrafts/NO-RANKING").status, "drafting");
console.log("✓ Starting a draft treats an absent ranking as an empty ranking");

firestore.seed("publicDrafts/ROOM1", {
  ...firestore.read("publicDrafts/ROOM1"),
  status: "drafting",
  currentPickIndex: 0,
  pickOrder: [0, 1],
  availableItemIds: ["team-a", "team-b"],
  draftItems: [{ id: "team-a", name: "Team A" }, { id: "team-b", name: "Team B" }],
  history: [],
});
firestore.seed("draftPrivate/ROOM1", {
  ...firestore.read("draftPrivate/ROOM1"),
  playerPriorities: {},
});
const racingPicks = await Promise.allSettled([
  operation("player-1", "draft.pick", {
    draftId: "ROOM1",
    itemId: "team-a",
    expectedPickIndex: 0,
  }),
  operation("player-1", "draft.pick", {
    draftId: "ROOM1",
    itemId: "team-a",
    expectedPickIndex: 0,
  }),
]);
assert.equal(racingPicks.filter((result) => result.status === "fulfilled").length, 1);
assert.equal(firestore.read("publicDrafts/ROOM1").currentPickIndex, 1);
assert.deepEqual(firestore.read("publicDrafts/ROOM1").participants[0].picks, ["team-a"]);
console.log("✓ Concurrent requests for one pick commit exactly once");

await operation("player-1", "draft.priorities", {
  draftId: "ROOM1",
  priorities: ["team-b", "team-a"],
});
assert.equal(firestore.read("publicDrafts/ROOM1").playerPriorities, undefined);
assert.deepEqual(firestore.read("draftPrivate/ROOM1").playerPriorities["player-1"], ["team-b", "team-a"]);
console.log("✓ Player priorities are written only to private draft data");

await operation("player-2", "draft.priorities", {
  draftId: "ROOM1", priorities: ["team-a", "team-b"],
});
const prioritiesBeforeForgery = firestore.read("draftPrivate/ROOM1");
for (const forgedTarget of [
  { userId: "player-2" },
  { uid: "player-2" },
  { participantIndex: 1 },
  { playerPriorities: { "player-2": ["forged"] } },
]) {
  await assert.rejects(
    operation("player-1", "draft.priorities", {
      draftId: "ROOM1", priorities: ["forged"], ...forgedTarget,
    }),
    (error) => error.status === 400,
  );
  assert.deepEqual(firestore.read("draftPrivate/ROOM1"), prioritiesBeforeForgery);
}
for (const actorId of ["stranger", "owner", "global-admin"]) {
  await assert.rejects(
    operation(actorId, "draft.priorities", { draftId: "ROOM1", priorities: ["forged"] }),
    (error) => error.status === 403,
  );
  assert.deepEqual(firestore.read("draftPrivate/ROOM1"), prioritiesBeforeForgery);
}
const ownAccess = await operation("player-1", "draft.access", { draftId: "ROOM1" });
assert.deepEqual(ownAccess.playerPriorities, ["team-b", "team-a"]);
assert.equal(ownAccess.participants[1].userId, undefined);
console.log("✓ Foreign targets and unassigned accounts are rejected without changing any player's priorities");

await operation("owner", "draft.create", {
  draftId: "MULTI-POSITION",
  data: {
    title: "Multiple positions",
    status: "waiting",
    turnDurationSeconds: 15,
    participantCount: 4,
    participants: [
      { id: "position-1", name: "Player One · pozice 1", picks: [] },
      { id: "position-2", name: "Player One · pozice 2", picks: [] },
      { id: "invited-position", name: "Player One · pozice 3", picks: [], status: "pending-registration" },
      { id: "join-position", name: "Pozice pro připojení", picks: [] },
    ],
    pickOrder: buildSnakeOrder(4, 5),
    draftItems: ["team-a", "team-b", "team-c", "team-d", "team-e"].map((id) => ({ id, name: id })),
    availableItemIds: ["team-a", "team-b", "team-c", "team-d", "team-e"],
    teamRanking: ["team-a", "team-b", "team-c", "team-d", "team-e"],
    history: [],
  },
});
const multiPositionOwnerView = await operation("owner", "draft.access", { draftId: "MULTI-POSITION" });
await operation("owner", "draft.update", {
  draftId: "MULTI-POSITION",
  updates: {
    participants: multiPositionOwnerView.participants.map((participant, index) => ({
      ...participant,
      ...(index < 2 ? { userId: "player-1", uid: "player-1", status: "ready" } : {}),
    })),
  },
});
const multiPositionInvitation = await operation("owner", "invite.create", {
  draftId: "MULTI-POSITION",
  participantIds: ["invited-position"],
});
assert.equal(
  (await operation("player-1", "invite.claim", { token: multiPositionInvitation.token })).status,
  "claimed",
);
assert.deepEqual(
  firestore.read("draftPrivate/MULTI-POSITION").participants.map((participant) => participant.userId),
  ["player-1", "player-1", "player-1", ""],
);
assert.equal((await operation("player-1", "draft.join", { draftId: "MULTI-POSITION" })).status, "joined");
assert.deepEqual(
  firestore.read("draftPrivate/MULTI-POSITION").participants.map((participant) => participant.userId),
  ["player-1", "player-1", "player-1", ""],
);
assert.equal((await operation("player-2", "draft.join", { draftId: "MULTI-POSITION" })).participantIndex, 3);
const multiPositionAccess = await operation("player-1", "draft.access", { draftId: "MULTI-POSITION" });
assert.deepEqual(
  multiPositionAccess.participants.map((participant) => participant.userId ?? ""),
  ["player-1", "player-1", "player-1", ""],
);
assert.equal(new Set(multiPositionAccess.participants.slice(0, 3).map((participant) => participant.id)).size, 3);
assert.deepEqual(multiPositionAccess.playerPriorities, []);
await operation("player-1", "draft.priorities", {
  draftId: "MULTI-POSITION",
  priorities: ["team-c", "team-b", "team-a", "team-d", "team-e"],
});
const multiPositionStartView = await operation("owner", "draft.access", { draftId: "MULTI-POSITION" });
await operation("owner", "draft.start", {
  draftId: "MULTI-POSITION",
  participants: multiPositionStartView.participants,
  teamRanking: ["team-a", "team-b", "team-c", "team-d", "team-e"],
});
await assert.rejects(
  operation("player-2", "draft.pick", {
    draftId: "MULTI-POSITION",
    itemId: "team-c",
    expectedPickIndex: 0,
  }),
  (error) => error.status === 403,
);
await operation("player-1", "draft.pick", {
  draftId: "MULTI-POSITION",
  itemId: "team-c",
  expectedPickIndex: 0,
});
async function expireMultiPositionTurn() {
  const currentDraft = firestore.read("publicDrafts/MULTI-POSITION");
  firestore.seed("publicDrafts/MULTI-POSITION", {
    ...currentDraft,
    turnStartedAt: {
      __firestoreTimestamp: true,
      value: new Date(Date.now() - 30_000).toISOString(),
    },
  });
}
for (const [userId, expectedPickIndex, expectedItemId, expectedParticipantIndex] of [
  ["player-1", 1, "team-b", 1],
  ["player-1", 2, "team-a", 2],
  ["player-2", 3, "team-d", 3],
  ["player-2", 4, "team-e", 3],
]) {
  await expireMultiPositionTurn();
  const outcome = await runImmediateDraftPick(
    env,
    { draftId: "MULTI-POSITION", userId, expectedPickIndex },
    firestore.fetchMock,
  );
  assert.equal(outcome.status, "picked");
  assert.equal(outcome.itemId, expectedItemId);
  assert.equal(
    firestore.read("publicDrafts/MULTI-POSITION").history.at(-1).participantIndex,
    expectedParticipantIndex,
  );
}
assert.deepEqual(
  firestore.read("publicDrafts/MULTI-POSITION").participants.map((participant) => participant.picks),
  [["team-c"], ["team-b"], ["team-a"], ["team-d", "team-e"]],
);
assert.equal(
  (await operation("player-1", "draft.access", { draftId: "MULTI-POSITION" })).playerPriorities[0],
  "team-c",
);
console.log("✓ Multiple assignments, personal invites, code joins, turn authorization, shared priorities and timed autopicks work by seat");

firestore.seed("drafts/LEGACY", {
  title: "Ownerless legacy draft",
  status: "waiting",
  participantCount: 1,
  participants: [{
    id: "p1",
    name: "Player One",
    userId: "",
    uid: "player-1",
    email: "player1@example.test",
    participantPin: "112233",
    picks: [],
  }],
});
firestore.seed("drafts/LEGACY/messages/message-1", {
  userId: "player-1",
  displayName: "Player One",
  role: "participant",
  text: "Legacy chat",
});
const migrationProgress = [];
const migrationResult = await runLegacyDraftPrivacyMigration(
  env,
  firestore.fetchMock,
  (completed, draftId) => migrationProgress.push({ completed, draftId }),
);
assert.deepEqual(migrationResult, { scanned: 1, migrated: 1 });
assert.deepEqual(migrationProgress, [{ completed: 1, draftId: "LEGACY" }]);
const migrationDeletes = firestore.calls
  .filter((call) => call.url.endsWith(":commit"))
  .flatMap((call) => JSON.parse(call.init.body).writes ?? [])
  .filter((write) => write.delete?.includes("/documents/drafts/LEGACY"));
assert.equal(migrationDeletes.length, 2);
assert.ok(migrationDeletes.every((write) => typeof write.currentDocument?.updateTime === "string"));
assert.equal(firestore.read("drafts/LEGACY"), null);
assert.equal(firestore.read("drafts/LEGACY/messages/message-1"), null);
assert.equal(firestore.read("publicDrafts/LEGACY").participants[0].email, undefined);
assert.equal(firestore.read("draftPrivate/LEGACY").ownerUserId, null);
assert.equal(firestore.read("draftPrivate/LEGACY").participants[0].participantPin, "112233");
assert.equal(firestore.read("publicDrafts/LEGACY/messages/message-1").text, "Legacy chat");
assert.equal((await operation("player-1", "draft.access", { draftId: "LEGACY" })).role, "participant");
assert.equal(firestore.read("draftPrivate/LEGACY").participants[0].userId, "player-1");
await operation("player-1", "draft.priorities", { draftId: "LEGACY", priorities: ["team-a"] });
await assert.rejects(
  operation("stranger", "draft.priorities", { draftId: "LEGACY", priorities: ["team-b"] }),
  (error) => error.status === 403,
);
await assert.rejects(
  operation("player-1", "draft.update", { draftId: "LEGACY", updates: { title: "Claimed" } }),
  (error) => error.status === 403,
);
await operation("global-admin", "draft.update", {
  draftId: "LEGACY",
  updates: { title: "Admin-managed" },
});
assert.equal(firestore.read("draftPrivate/LEGACY").ownerUserId, null);
assert.equal(firestore.read("publicDrafts/LEGACY").title, "Admin-managed");
console.log("✓ Migration preserves chat and private data; ownerless drafts remain playable but admin-managed");

firestore.seed("drafts/CONFLICT", {
  title: "Legacy source",
  status: "waiting",
  participants: [],
});
firestore.seed("publicDrafts/CONFLICT", {
  title: "Different existing draft",
  privacyVersion: 1,
  participants: [],
});
await assert.rejects(
  runLegacyDraftPrivacyMigration(env, firestore.fetchMock),
  /Refusing to delete legacy data because migrated public draft CONFLICT\.title does not match/,
);
assert.equal(firestore.read("drafts/CONFLICT").title, "Legacy source");
console.log("✓ Migration refuses conflicting destinations without deleting legacy source data");

for (const uid of ["invite-new", "invite-existing", "invite-race-a", "invite-race-b"]) {
  firestore.seed(`users/${uid}`, {
    uid,
    email: `${uid}@example.test`,
    displayName: "Unrelated account name",
    role: "participant",
  });
}

async function makeInvitationDraft(draftId, participantIds) {
  await operation("owner", "draft.create", {
    draftId,
    data: {
      title: "Invitation test",
      status: "waiting",
      participantCount: participantIds.length,
      participants: participantIds.map((id, index) => ({
        id,
        name: `Prepared alias ${index + 1}`,
        displayName: `Prepared alias ${index + 1}`,
        userId: "",
        status: "pending-registration",
        picks: [],
      })),
      pickOrder: Array.from({ length: participantIds.length }, (_, index) => index),
      draftItems: [{ id: "team-a", name: "Team A" }, { id: "team-b", name: "Team B" }],
      availableItemIds: ["team-a", "team-b"],
      history: [],
      teamRanking: ["team-a", "team-b"],
    },
  });
}

async function invitationHash(token) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return btoa(Array.from(digest, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

await makeInvitationDraft("INVITE1", ["guest-a", "guest-b"]);
const multipleSeatInvite = await operation("owner", "invite.create", {
  draftId: "INVITE1",
  participantIds: ["guest-a", "guest-b"],
});
assert.equal(multipleSeatInvite.status, "created");
assert.match(multipleSeatInvite.token, /^[A-Za-z0-9_-]{43}$/);
const multipleSeatInviteHash = await invitationHash(multipleSeatInvite.token);
assert.equal(firestore.read(`draftInvites/${multipleSeatInviteHash}`).status, "active");
assert.equal(firestore.read("publicDrafts/INVITE1").participants[0].inviteHash, undefined);
assert.equal(firestore.read("draftPrivate/INVITE1").participants[0].inviteHash, multipleSeatInviteHash);
assert.equal(
  JSON.stringify([...firestore.documents.keys(), ...[...firestore.documents.values()].map((document) => JSON.stringify(document.fields))])
    .includes(multipleSeatInvite.token),
  false,
);
const preview = await operation("invite-new", "invite.preview", { token: multipleSeatInvite.token });
assert.deepEqual(preview.participants.map((participant) => participant.id), ["guest-a", "guest-b"]);
assert.equal(preview.status, "active");
const claimedInvite = await operation("invite-new", "invite.claim", { token: multipleSeatInvite.token });
assert.equal(claimedInvite.status, "claimed");
assert.equal(firestore.read("draftPrivate/INVITE1").participants[0].userId, "invite-new");
assert.equal(firestore.read("draftPrivate/INVITE1").participants[1].userId, "invite-new");
assert.deepEqual(firestore.read("draftPrivate/INVITE1").playerPriorities, {});
assert.deepEqual(
  (await operation("owner", "draft.access", { draftId: "INVITE1" })).participants
    .map((participant) => participant.invitationStatus),
  ["consumed", "consumed"],
);
assert.equal((await operation("invite-existing", "invite.preview", { token: multipleSeatInvite.token })).status, "used");
assert.equal((await operation("invite-existing", "invite.claim", { token: multipleSeatInvite.token })).status, "used");
await operation("invite-new", "draft.priorities", { draftId: "INVITE1", priorities: ["team-b", "team-a"] });
const invitationDraftAccess = await operation("owner", "draft.access", { draftId: "INVITE1" });
await operation("owner", "draft.start", {
  draftId: "INVITE1",
  expectedParticipants: invitationDraftAccess.participants,
  expectedTeamRanking: ["team-a", "team-b"],
  participants: invitationDraftAccess.participants,
  teamRanking: ["team-a", "team-b"],
});
assert.equal(firestore.read("publicDrafts/INVITE1").status, "drafting");
await operation("invite-new", "draft.pick", {
  draftId: "INVITE1",
  itemId: "team-b",
  expectedPickIndex: 0,
});
assert.deepEqual(firestore.read("publicDrafts/INVITE1").participants[0].picks, ["team-b"]);
console.log("✓ A hashed one-time invitation links multiple positions by UID, supports existing accounts, and enables player picks");

assert.equal(
  (await operation("invite-new", "invite.preview", { token: "x".repeat(43) })).status,
  "invalid",
);
await makeInvitationDraft("INVREVOKE", ["guest-revoked"]);
const revokedInvite = await operation("owner", "invite.create", {
  draftId: "INVREVOKE",
  participantIds: ["guest-revoked"],
});
await operation("owner", "invite.revoke", { draftId: "INVREVOKE", participantId: "guest-revoked" });
assert.equal((await operation("invite-existing", "invite.preview", { token: revokedInvite.token })).status, "invalid");
assert.equal((await operation("invite-existing", "invite.claim", { token: revokedInvite.token })).status, "invalid");
const replacementInvite = await operation("owner", "invite.create", {
  draftId: "INVREVOKE",
  participantIds: ["guest-revoked"],
});
assert.notEqual(replacementInvite.token, revokedInvite.token);
assert.equal((await operation("invite-existing", "invite.claim", { token: replacementInvite.token })).status, "claimed");
console.log("✓ Invalid invitations fail clearly; administrators can revoke and replace a token");

await makeInvitationDraft("INVRACE", ["guest-race"]);
const raceInvite = await operation("owner", "invite.create", {
  draftId: "INVRACE",
  participantIds: ["guest-race"],
});
const raceClaims = await Promise.all([
  operation("invite-race-a", "invite.claim", { token: raceInvite.token }),
  operation("invite-race-b", "invite.claim", { token: raceInvite.token }),
]);
assert.equal(raceClaims.filter((result) => result.status === "claimed").length, 1);
assert.equal(raceClaims.filter((result) => result.status === "used").length, 1);
const raceOwnerId = firestore.read("draftPrivate/INVRACE").participants[0].userId;
assert.ok(["invite-race-a", "invite-race-b"].includes(raceOwnerId));
console.log("✓ Concurrent claims commit atomically for only one authenticated UID");

await operation("owner", "draft.create", {
  draftId: "ASSIGN-REGRESSION",
  data: {
    title: "Registered assignment and invitation",
    status: "waiting",
    participantCount: 2,
    participants: [
      { id: "registered-seat", name: "", picks: [] },
      { id: "invited-seat", name: "Guest", picks: [], status: "pending-registration" },
    ],
    pickOrder: [0, 1],
    availableItemIds: ["team-a", "team-b"],
    draftItems: [{ id: "team-a", name: "Team A" }, { id: "team-b", name: "Team B" }],
    history: [],
  },
});
const assignmentInvitation = await operation("owner", "invite.create", {
  draftId: "ASSIGN-REGRESSION",
  participantIds: ["invited-seat"],
});
const assignmentSnapshot = JSON.parse(JSON.stringify(
  (await operation("owner", "draft.access", { draftId: "ASSIGN-REGRESSION" })).participants,
));
assert.equal("invitationStatus" in assignmentSnapshot[0], false);
assert.equal("displayName" in assignmentSnapshot[0], false);
assert.equal("pickCount" in assignmentSnapshot[0], false);
const normalizedAssignmentParticipants = assignmentSnapshot.map((participant, index) => ({
  ...participant,
  name: participant.name || `Účastník ${index + 1}`,
  displayName: participant.name || `Účastník ${index + 1}`,
  pickCount: participant.picks.length,
  status: participant.status ?? "waiting",
}));
const assignmentExpected = {
  status: "waiting",
  participants: normalizedAssignmentParticipants,
  participantSnapshot: assignmentSnapshot,
};
const assignmentUpdates = {
  participants: normalizedAssignmentParticipants.map((participant, index) => index === 0
    ? { ...participant, name: "Player One", displayName: "Player One", userId: "player-1", uid: "player-1", status: "ready" }
    : participant),
};
firestore.beforeNextCommit(() => firestore.seed("publicDrafts/ASSIGN-REGRESSION", {
  ...firestore.read("publicDrafts/ASSIGN-REGRESSION"),
  title: "An unrelated realtime update",
}));
await commitParticipantUpdate(
  {}, {}, "ASSIGN-REGRESSION", assignmentExpected, assignmentUpdates,
  (participant) => participant, { waiting: true },
);
assert.equal(firestore.read("draftPrivate/ASSIGN-REGRESSION").participants[0].userId, "player-1");
assert.equal(firestore.read("publicDrafts/ASSIGN-REGRESSION").title, "An unrelated realtime update");
assert.equal((await operation("invite-new", "invite.preview", { token: assignmentInvitation.token })).status, "active");
console.log("✓ JSON client assignment compares the untouched access snapshot, not UI defaults; unrelated realtime updates safely retry");

const assignedSnapshot = JSON.parse(JSON.stringify(
  (await operation("owner", "draft.access", { draftId: "ASSIGN-REGRESSION" })).participants,
));
const assignedExpected = {
  status: "waiting",
  participants: assignedSnapshot,
  participantSnapshot: assignedSnapshot,
};
const beforeConflictPublic = firestore.read("publicDrafts/ASSIGN-REGRESSION");
const beforeConflictPrivate = firestore.read("draftPrivate/ASSIGN-REGRESSION");
for (const change of [
  { path: "publicDrafts/ASSIGN-REGRESSION", field: "status", value: "drafting" },
  { path: "publicDrafts/ASSIGN-REGRESSION", field: "participantOrderDrawn", value: true },
  { path: "publicDrafts/ASSIGN-REGRESSION", participant: { name: "Changed name" } },
  { path: "publicDrafts/ASSIGN-REGRESSION", participant: { picks: ["team-a"] } },
  { path: "draftPrivate/ASSIGN-REGRESSION", participant: { userId: "player-2" } },
  { path: "draftPrivate/ASSIGN-REGRESSION", participant: { participantPin: "112233" } },
]) {
  firestore.beforeNextCommit(() => {
    const document = firestore.read(change.path);
    firestore.seed(change.path, change.participant
      ? { ...document, participants: document.participants.map((participant, index) =>
          index === 0 ? { ...participant, ...change.participant } : participant) }
      : { ...document, [change.field]: change.value });
  });
  await assert.rejects(
    commitParticipantUpdate(
      {}, {}, "ASSIGN-REGRESSION", assignedExpected, { participants: assignedSnapshot },
      (participant) => participant, { waiting: true },
    ),
    (error) => error.status === 409,
  );
  firestore.seed("publicDrafts/ASSIGN-REGRESSION", beforeConflictPublic);
  firestore.seed("draftPrivate/ASSIGN-REGRESSION", beforeConflictPrivate);
}
console.log("✓ Transaction retries still reject concurrent status, order, name, pick, UID and PIN changes without overwriting them");

await operation("owner", "invite.revoke", { draftId: "ASSIGN-REGRESSION", participantId: "invited-seat" });
await assert.rejects(
  commitParticipantUpdate(
    {}, {}, "ASSIGN-REGRESSION", assignedExpected, { participants: assignedSnapshot },
    (participant) => participant, { waiting: true },
  ),
  (error) => error.status === 409,
);
const renewedAssignmentInvitation = await operation("owner", "invite.create", {
  draftId: "ASSIGN-REGRESSION", participantIds: ["invited-seat"],
});
const beforeClaimSnapshot = JSON.parse(JSON.stringify(
  (await operation("owner", "draft.access", { draftId: "ASSIGN-REGRESSION" })).participants,
));
assert.equal((await operation("invite-new", "invite.claim", { token: renewedAssignmentInvitation.token })).status, "claimed");
await assert.rejects(
  commitParticipantUpdate(
    {}, {}, "ASSIGN-REGRESSION",
    { status: "waiting", participants: beforeClaimSnapshot, participantSnapshot: beforeClaimSnapshot },
    { participants: beforeClaimSnapshot }, (participant) => participant, { waiting: true },
  ),
  (error) => error.status === 409,
);
assert.deepEqual(
  firestore.read("draftPrivate/ASSIGN-REGRESSION").participants.map((participant) => participant.userId),
  ["player-1", "invite-new"],
);
const startSnapshot = JSON.parse(JSON.stringify(
  (await operation("owner", "draft.access", { draftId: "ASSIGN-REGRESSION" })).participants,
));
await startDraft(
  {}, {}, "ASSIGN-REGRESSION", startSnapshot,
  startSnapshot.map((participant) => participant.name), ["team-a", "team-b"], [],
  (participant) => ({ ...participant, pickCount: participant.picks.length }),
  startSnapshot,
);
assert.equal(firestore.read("publicDrafts/ASSIGN-REGRESSION").status, "drafting");
console.log("✓ Registered assignments coexist with invitations; stale revocations and claims conflict, and starting uses the original snapshot");

{
  const migrationFirestore = createFirestoreMock({
    "users/legacy-admin": { email: "legacy-admin@example.test", displayName: "Legacy Admin", role: "admin" },
    "users/legacy-player": { email: "legacy-player@example.test", displayName: "Legacy Player", role: "participant" },
    "users/missing-role": { email: "missing@example.test", displayName: "Missing Role" },
    "users/player-owner": { email: "player-owner@example.test", displayName: "Player Owner", role: "participant" },
    "users/organizer": { email: "organizer@example.test", displayName: "Organizer", role: "organizer" },
    "users/unknown-role": { email: "unknown@example.test", displayName: "Unknown", role: "support" },
    "draftPrivate/owned-by-player": { ownerUserId: "player-owner" },
  });
  const dryRun = await runUserRoleMigration(env, migrationFirestore.fetchMock);
  assert.equal(dryRun.scanned, 6);
  assert.equal(dryRun.planned, 3);
  assert.equal(dryRun.applied, 0);
  assert.equal(dryRun.needsReview, 2);
  assert.equal(migrationFirestore.read("users/legacy-admin").role, "admin");
  assert.equal(migrationFirestore.read("users/legacy-player").role, "participant");
  assert.equal(migrationFirestore.read("users/missing-role").role, undefined);
  assert.equal(
    dryRun.accounts.find((account) => account.uid === "legacy-admin").plannedRole,
    "superadmin",
  );
  assert.equal(
    dryRun.accounts.find((account) => account.uid === "legacy-player").plannedRole,
    "player",
  );
  assert.equal(
    dryRun.accounts.find((account) => account.uid === "unknown-role").status,
    "review",
  );
  assert.equal(
    dryRun.accounts.find((account) => account.uid === "player-owner").ownedDraftCount,
    1,
  );
  assert.equal(
    dryRun.accounts.find((account) => account.uid === "player-owner").status,
    "review",
  );

  await assert.rejects(
    runUserRoleMigration(env, migrationFirestore.fetchMock, true),
    /manual-review account/,
  );
  assert.equal(migrationFirestore.read("users/legacy-admin").role, "admin");
  assert.equal(migrationFirestore.read("users/legacy-player").role, "participant");

  const migrationApplyFirestore = createFirestoreMock({
    "users/legacy-admin": { role: "admin" },
    "users/legacy-player": { role: "participant" },
    "users/missing-role": { displayName: "Missing Role" },
    "users/organizer": { role: "organizer" },
  });
  const applied = await runUserRoleMigration(env, migrationApplyFirestore.fetchMock, true);
  assert.equal(applied.applied, 3);
  assert.equal(migrationApplyFirestore.read("users/legacy-admin").role, "superadmin");
  assert.equal(migrationApplyFirestore.read("users/legacy-player").role, "player");
  assert.equal(migrationApplyFirestore.read("users/missing-role").role, "player");
  assert.equal(migrationApplyFirestore.read("users/organizer").role, "organizer");
  console.log("✓ Role migration dry-run is read-only, maps legacy roles safely and skips unknown roles");
}

{
  const ownershipDryRunFirestore = createFirestoreMock({
    [`users/${VERIFIED_PRODUCT_MIGRATION_OWNER_UID}`]: {
      displayName: "Verified Admin",
      role: "admin",
    },
    "products/legacy-box": { name: "Legacy box", active: true },
    "products/owned-box": { name: "Owned box", createdByUid: "organizer" },
    "products/invalid-owner-box": { name: "Invalid owner", createdByUid: 42 },
  });
  const dryRun = await runProductOwnershipMigration(env, ownershipDryRunFirestore.fetchMock);
  assert.equal(dryRun.scanned, 3);
  assert.equal(dryRun.planned, 1);
  assert.equal(dryRun.applied, 0);
  assert.equal(dryRun.needsReview, 1);
  assert.equal(ownershipDryRunFirestore.read("products/legacy-box").createdByUid, undefined);
  await assert.rejects(
    runProductOwnershipMigration(env, ownershipDryRunFirestore.fetchMock, true),
    /manual-review record/,
  );
  assert.equal(ownershipDryRunFirestore.read("products/legacy-box").createdByUid, undefined);

  const ownershipApplyFirestore = createFirestoreMock({
    [`users/${VERIFIED_PRODUCT_MIGRATION_OWNER_UID}`]: {
      displayName: "Verified Admin",
      role: "admin",
    },
    "products/legacy-box": { name: "Legacy box", active: true, sport: "NHL" },
    "products/owned-box": { name: "Owned box", createdByUid: "organizer", active: false },
  });
  const applied = await runProductOwnershipMigration(env, ownershipApplyFirestore.fetchMock, true);
  assert.equal(applied.applied, 1);
  assert.equal(
    ownershipApplyFirestore.read("products/legacy-box").createdByUid,
    VERIFIED_PRODUCT_MIGRATION_OWNER_UID,
  );
  assert.equal(ownershipApplyFirestore.read("products/legacy-box").active, true);
  assert.equal(ownershipApplyFirestore.read("products/legacy-box").sport, "NHL");
  assert.equal(ownershipApplyFirestore.read("products/owned-box").createdByUid, "organizer");
  console.log("✓ Box ownership migration is dry-run by default, verified-admin-only and updates only the owner field");
}
