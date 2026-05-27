import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Applies hasura/metadata.json to a running Hasura (the docker-compose path).
//   HASURA_URL          default http://localhost:8080
//   HASURA_ADMIN_SECRET default myadminsecret
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const hasuraUrl = process.env.HASURA_URL ?? "http://localhost:8080";
const adminSecret = process.env.HASURA_ADMIN_SECRET ?? "myadminsecret";

const metadata = await readFile(resolve(root, "hasura/metadata.json"), "utf8");
const res = await fetch(`${hasuraUrl}/v1/metadata`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Hasura-Admin-Secret": adminSecret },
  body: metadata,
});
console.log(`${res.status} ${await res.text()}`);
if (!res.ok) process.exit(1);
