import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const source = readFileSync(new URL("../src/app/api/firestore/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

let environment = "development";
let failure = new Error("private token, UID, email, and draft contents");
const logs = [];
const testModule = { exports: {} };
runInNewContext(compiled, {
  module: testModule,
  exports: testModule.exports,
  Response,
  Error,
  TypeError,
  RangeError,
  process: { env: { get NODE_ENV() { return environment; } } },
  console: { error: (...args) => logs.push(args) },
  require(name) {
    if (name === "@opennextjs/cloudflare") {
      return { getCloudflareContext: async () => ({ env: {
        FIREBASE_PROJECT_ID: "test-project",
        FIREBASE_SERVICE_ACCOUNT_JSON: "not-used-by-mock",
      } }) };
    }
    if (name.endsWith("/firebaseAuth")) {
      return {
        FirebaseAuthError: class FirebaseAuthError extends Error {},
        verifyFirebaseIdToken: async () => ({ uid: "private-user-id" }),
      };
    }
    if (name.endsWith("/firestore")) {
      return {
        executeFirestoreSecurityOperation: async () => { throw failure; },
        FirestoreHttpError: class FirestoreHttpError extends Error {},
        FirestoreSecurityError: class FirestoreSecurityError extends Error {},
      };
    }
    if (name.endsWith("/rateLimit")) return { consumeRateLimit: () => true };
    throw new Error(`Unexpected dependency: ${name}`);
  },
});

const post = () => testModule.exports.POST(new Request("https://example.test/api/firestore", {
  method: "POST",
  headers: { authorization: "Bearer test-token", "content-type": "application/json" },
  body: JSON.stringify({ operation: "draft.access", draftId: "private-draft-id" }),
}));

const developmentResponse = await post();
assert.equal(developmentResponse.status, 502);
assert.deepEqual(await developmentResponse.json(), {
  status: "failed",
  diagnostic: {
    source: "operation",
    operation: "draft.access",
    errorType: "Error",
  },
});
assert.doesNotMatch(JSON.stringify(logs), /private token|private-user-id|private-draft-id/);

environment = "production";
failure = new TypeError("private response body");
const productionResponse = await post();
assert.equal(productionResponse.status, 502);
assert.deepEqual(await productionResponse.json(), { status: "failed" });
assert.equal(JSON.stringify(logs.at(-1)), JSON.stringify([
  "The Firestore Worker operation failed.",
  { source: "operation", operation: "draft.access", errorType: "TypeError" },
]));
assert.doesNotMatch(JSON.stringify(logs), /private response body|private-user-id|private-draft-id/);

console.log("✓ 502 diagnostics identify draft.access and error type without logging sensitive values");
