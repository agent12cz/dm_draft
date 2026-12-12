import { readFile } from "node:fs/promises";
import {
  runProductOwnershipMigration,
  VERIFIED_PRODUCT_MIGRATION_OWNER_UID,
} from "../workers/firestore.ts";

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
  console.info("Dry run only. No products will be changed. Add --apply after reviewing the report.");
}

const result = await runProductOwnershipMigration({
  FIREBASE_PROJECT_ID: projectId,
  FIREBASE_SERVICE_ACCOUNT_JSON: serviceAccountJson,
}, fetch, apply);

console.table(result.products
  .filter((product) => product.status !== "unchanged")
  .map((product) => ({
    productId: product.productId,
    name: product.name,
    currentOwnerUid: product.currentOwnerUid ?? "(missing)",
    assignedOwnerUid: product.status === "assign" ? VERIFIED_PRODUCT_MIGRATION_OWNER_UID : "(manual review)",
    status: product.status,
  })));
console.info(
  `Scanned ${result.scanned}; ${result.planned} planned; ${result.applied} applied; ${result.needsReview} need manual review.`,
);
