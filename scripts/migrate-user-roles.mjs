import { readFile } from "node:fs/promises";
import { runUserRoleMigration } from "../workers/firestore.ts";

const apply = process.argv.includes("--apply");
const projectId = process.env.FIREBASE_PROJECT_ID ?? process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON ??
  (process.env.FIREBASE_SERVICE_ACCOUNT_FILE
    ? await readFile(process.env.FIREBASE_SERVICE_ACCOUNT_FILE, "utf8")
    : undefined);

if (!projectId || !serviceAccountJson) {
  throw new Error(
    "Set FIREBASE_PROJECT_ID and either FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_FILE.",
  );
}

if (!apply) {
  console.info("Dry run only. No user profiles will be changed. Add --apply after reviewing the report.");
}

const result = await runUserRoleMigration({
  FIREBASE_PROJECT_ID: projectId,
  FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
}, fetch, apply);

console.table(result.accounts
  .filter((account) => account.currentRole === "admin" || account.status === "review")
  .map((account) => ({
  uid: account.uid,
  email: account.email,
  displayName: account.displayName,
  currentRole: account.currentRole ?? "(missing)",
  plannedRole: account.plannedRole ?? "(manual review)",
  ownedDraftCount: account.ownedDraftCount,
  status: account.status,
  })));
console.info(
  `Scanned ${result.scanned}; ${result.planned} planned; ${result.applied} applied; ${result.needsReview} need manual review.`,
);
