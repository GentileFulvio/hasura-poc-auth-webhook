import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { GenericContainer, Network, Wait } from "testcontainers";
import { startHookServer } from "./hook.ts";

/**
 * End-to-end harness:
 *   1. starts the auth hook on a random host port,
 *   2. spins up Postgres (seeded) + Hasura via testcontainers,
 *   3. points Hasura's auth webhook at the hook,
 *   4. runs the same GraphQL query with different base64-JSON tokens and shows
 *      how the row set changes.
 *
 * Tweak the tokens in `main()` to play with the filtering.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");

const ADMIN_SECRET = "myadminsecret";
// Try `AUTH_HOOK_MODE=POST npm run harness` — the hook handles both modes.
const AUTH_HOOK_MODE = process.env.AUTH_HOOK_MODE === "POST" ? "POST" : "GET";
const PG = { user: "postgres", password: "postgres", db: "app" };
const HASURA_IMAGE = "hasura/graphql-engine:v2.44.0";
const POSTGRES_IMAGE = "postgres:16-alpine";

interface TokenInput {
  role?: string;
  userId?: string;
  allowedBookTypes?: string[];
  allowedLocations?: string[];
}

const encodeToken = (payload: TokenInput): string =>
  Buffer.from(JSON.stringify(payload)).toString("base64");

interface Book {
  id: number;
  title: string;
  type: string;
  selling_locations: string[];
}

const ALL_TYPES = ["fiction", "history", "science"];
const ALL_LOCATIONS = ["US", "EU", "ASIA"];

async function main(): Promise<void> {
  // 1) Auth hook on a random host port.
  const hook = await startHookServer(0);
  console.log(`[harness] auth hook listening on host port ${hook.port} (mode: ${AUTH_HOOK_MODE})`);

  // 2) Private network + Postgres, seeded from sql/init.sql.
  const network = await new Network().start();
  const postgres = await new GenericContainer(POSTGRES_IMAGE)
    .withEnvironment({
      POSTGRES_USER: PG.user,
      POSTGRES_PASSWORD: PG.password,
      POSTGRES_DB: PG.db,
    })
    .withNetwork(network)
    .withNetworkAliases("postgres")
    .withCopyFilesToContainer([
      { source: resolve(root, "sql/init.sql"), target: "/docker-entrypoint-initdb.d/init.sql" },
    ])
    .withWaitStrategy(Wait.forLogMessage("database system is ready to accept connections", 2))
    .start();
  console.log("[harness] postgres ready");

  // 3) Hasura, reaching the hook on the host via host.docker.internal.
  const databaseUrl = `postgres://${PG.user}:${PG.password}@postgres:5432/${PG.db}`;
  const hasura = await new GenericContainer(HASURA_IMAGE)
    .withEnvironment({
      HASURA_GRAPHQL_DATABASE_URL: databaseUrl,
      HASURA_GRAPHQL_METADATA_DATABASE_URL: databaseUrl,
      HASURA_GRAPHQL_ADMIN_SECRET: ADMIN_SECRET,
      HASURA_GRAPHQL_AUTH_HOOK: `http://host.docker.internal:${hook.port}/`,
      HASURA_GRAPHQL_AUTH_HOOK_MODE: AUTH_HOOK_MODE,
      HASURA_GRAPHQL_ENABLE_CONSOLE: "true",
    })
    .withNetwork(network)
    .withExposedPorts(8080)
    .withExtraHosts([{ host: "host.docker.internal", ipAddress: "host-gateway" }])
    .withWaitStrategy(Wait.forHttp("/healthz", 8080).forStatusCode(200))
    .start();
  const baseUrl = `http://${hasura.getHost()}:${hasura.getMappedPort(8080)}`;
  console.log(`[harness] hasura ready at ${baseUrl} (console at ${baseUrl}/console)`);

  // 4) Track the table + select permissions (type _in X-Hasura-Allowed-Book-Types).
  const metadata = await readFile(resolve(root, "hasura/metadata.json"), "utf8");
  const metaRes = await fetch(`${baseUrl}/v1/metadata`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Hasura-Admin-Secret": ADMIN_SECRET },
    body: metadata,
  });
  if (!metaRes.ok) {
    throw new Error(`metadata apply failed: ${metaRes.status} ${await metaRes.text()}`);
  }
  console.log("[harness] metadata applied");

  // 5) Same query, different tokens -> different rows. The permission ANDs two
  //    filters: `type _in allowedBookTypes` and `selling_locations` overlaps
  //    `allowedLocations` (via _has_keys_any). A book is visible only if its
  //    type is allowed AND it sells in at least one allowed location.
  const query =
    "query { books(order_by: { id: asc }) { id title type selling_locations } }";

  const queryBooks = async (token: string | null): Promise<Book[]> => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    // No admin secret here on purpose: that is what makes Hasura call the webhook.
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}/v1/graphql`, {
      method: "POST",
      headers,
      body: JSON.stringify({ query }),
    });
    const json = (await res.json()) as { data?: { books: Book[] }; errors?: unknown };
    if (json.errors) throw new Error(`graphql errors: ${JSON.stringify(json.errors)}`);
    return json.data?.books ?? [];
  };

  const show = (label: string, books: Book[]): void => {
    console.log(`\n=== ${label} ===`);
    console.log(`  rows: ${books.length}`);
    for (const b of books) {
      console.log(`   - ${b.title} (${b.type}) sells in ${JSON.stringify(b.selling_locations)}`);
    }
  };
  const titles = (books: Book[]): string => books.map((b) => b.title).sort().join(", ");

  // --- Scalar `_in` filter: vary types, allow all locations. ---
  const fiction = await queryBooks(
    encodeToken({ role: "user", userId: "1", allowedBookTypes: ["fiction"], allowedLocations: ALL_LOCATIONS }),
  );
  show("type _in [fiction] (all locations)", fiction); // Dune, Neuromancer

  // --- Array-overlap filter: vary locations, allow all types. ---
  const asia = await queryBooks(
    encodeToken({ role: "user", userId: "1", allowedBookTypes: ALL_TYPES, allowedLocations: ["ASIA"] }),
  );
  show("locations overlap [ASIA] (all types)", asia); // Sapiens, Guns…, Selfish Gene

  // --- Both filters together (AND). ---
  const fictionEu = await queryBooks(
    encodeToken({ role: "user", userId: "1", allowedBookTypes: ["fiction"], allowedLocations: ["EU"] }),
  );
  show("type [fiction] AND location [EU]", fictionEu); // Dune only (Neuromancer = US only)

  const scienceEu = await queryBooks(
    encodeToken({ role: "user", userId: "1", allowedBookTypes: ["science"], allowedLocations: ["EU"] }),
  );
  show("type [science] AND location [EU]", scienceEu); // A Brief History…, Selfish Gene

  const anonymous = await queryBooks(null);
  show("no token (public, empty allow-lists)", anonymous); // none

  // 6) Discriminating checks across BOTH filters. The empty-set cases catch the
  //    silent failure where a mis-parsed session var filters everything away.
  const pass =
    titles(fiction) === "Dune, Neuromancer" &&
    titles(asia) === "Guns, Germs, and Steel, Sapiens, The Selfish Gene" &&
    titles(fictionEu) === "Dune" &&
    titles(scienceEu) === "A Brief History of Time, The Selfish Gene" &&
    anonymous.length === 0;
  console.log(`\n[harness] filter assertion: ${pass ? "PASS ✅" : "FAIL ❌"}`);

  // 7) Teardown.
  await hasura.stop();
  await postgres.stop();
  await network.stop();
  await new Promise<void>((res) => hook.server.close(() => res()));
  console.log("[harness] done");

  if (!pass) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
