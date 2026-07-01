# Hasura auth-hook row filtering — POC

**Goal:** a Hasura **v2** auth webhook returns *arrays of allowed values* in session variables, and Hasura permissions filter a table by them. The `books` table shows **three** filtering patterns at once, plus always-on tenant scoping:

- **`tenant_id`** (scalar) → `_eq` — *always enforced*; every user is pinned to one tenant.
- **`type`** (scalar) → `_in` — *the value is in the allowed list* (deny-by-default: empty → zero rows).
- **`selling_locations`** (array) → `_has_keys_any` — *the row's array overlaps the allowed list* ("any of").
- **`billing_entity_id`** (scalar) → **OPTIONAL** `_in` — *scoped to a list, OR unscoped → all rows in the tenant*. This is the realistic one.

## How it works

1. Client sends `Authorization: Bearer <base64(JSON)>`. The JSON is `{ role, userId, tenantId, allowedBookTypes, allowedLocations, allowedBillingEntityIds }`.
2. Hasura forwards the request to the hook (`src/hook.ts`), which handles both webhook modes.
3. The hook decodes the token and returns session variables as **Postgres array literals** (`{"fiction","history"}`) — Hasura casts the session var straight to `text[]`, so it needs Postgres syntax, not JSON.
4. The `books` select permission ANDs the filters:
   ```json
   { "_and": [
     { "tenant_id":         { "_eq":           "X-Hasura-Tenant-Id"          } },
     { "type":              { "_in":           "X-Hasura-Allowed-Book-Types" } },
     { "selling_locations": { "_has_keys_any": "X-Hasura-Allowed-Locations"  } },
     { "_or": [
       { "billing_entity_id": { "_in": "X-Hasura-Allowed-Billing-Entities" } },
       { "tenant_id":         { "_in": "X-Hasura-Allowed-Billing-Entities" } }
     ] }
   ] }
   ```

### Why `_has_keys_any` for the array column

`_in` is *scalar ∈ list* — it can't ask "do two arrays overlap". Hasura has **no native array-overlap (`&&`) operator** for `text[]` columns. The trick: store the field as **`jsonb`** (a JSON array) and use **`_has_keys_any`**, which maps to Postgres `?|` — "the jsonb array shares any element with the given `text[]`". That's exactly "any of", and it takes the same array session variable the hook already produces. (Use `_has_keys_all` / `?&` for "all of".)

### The OPTIONAL billing filter — empty means *all*, not *none*

`_in` filters are deny-by-default: an empty list → zero rows. But a billing scope should be the opposite — a user *without* a scope sees **every** billing entity in their tenant. Hasura row-filters are always rooted on a column, so there's no bare "if unscoped, match everything" node.

The trick: **reuse the tenant column as a gated escape hatch.** One session variable (`X-Hasura-Allowed-Billing-Entities`), two `_or` branches:

- **Scoped user** → hook emits the real billing ids, e.g. `{"be_1"}`. Branch 1 (`billing_entity_id _in`) filters; branch 2 (`tenant_id _in {"be_1"}`) is false — no tenant id equals a billing id.
- **Unscoped user** → hook emits `{tenantId}` instead, e.g. `{"tenant_1"}`. Branch 1 is false (no billing id equals a tenant id); branch 2 (`tenant_id _in {"tenant_1"}`) lights up every row in the tenant.

The whole `_or` is AND-ed under the outer `tenant_id _eq`, so a scoped user can never reach another tenant's rows even if billing ids collided. **Load-bearing assumption:** billing-entity ids and tenant ids never share a value (`be_*` vs `tenant_*`), guaranteed here by convention.

> The token is plain base64 JSON (no signature) so you can craft tokens by hand and play. Not for production.

## Run it (testcontainers, zero setup)

Spins up Postgres + Hasura, points Hasura at the in-process hook, runs the same query with tokens that vary `allowedBookTypes` and `allowedLocations`, and asserts each filter (and their AND) returns exactly the expected rows.

```bash
npm install
npm run harness
```

### GET vs POST webhook mode

Set `HASURA_GRAPHQL_AUTH_HOOK_MODE` on Hasura (default `GET`):

- **GET** — Hasura forwards client headers as real HTTP headers.
- **POST** — Hasura sends `{ headers, request }` as the JSON body; the client headers live in `body.headers`, not on the request.

The hook reads the `Authorization` header from either place, so both modes work. Try it: `AUTH_HOOK_MODE=POST npm run harness`. For compose, change `HASURA_GRAPHQL_AUTH_HOOK_MODE` in `docker-compose.yml`.

## Run it (docker-compose, for the console)

```bash
docker compose up -d --build
npm run apply:metadata          # tracks the table + permissions
# open http://localhost:8085/console  (admin secret: myadminsecret)
```

Query without the admin secret so the webhook fires. Example with curl:

```bash
# Scoped to tenant_1, billing entity be_1 -> Dune only
TOKEN=$(printf '{"role":"user","userId":"1","tenantId":"tenant_1","allowedBookTypes":["fiction","history","science"],"allowedLocations":["US","EU","ASIA"],"allowedBillingEntityIds":["be_1"]}' | base64)
curl -s http://localhost:8085/v1/graphql \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"query":"{ books { title type tenant_id billing_entity_id selling_locations } }"}'
```

Drop `allowedBillingEntityIds` → the user sees **all** of `tenant_1`'s rows (unscoped). Change `tenantId` and watch the tenant boundary hold. Omit the header → role `public`, empty allow-lists → zero rows.

## Layout

| Path | What |
|------|------|
| `src/hook.ts` | The auth webhook (Node built-ins only, no runtime deps). |
| `src/index.ts` | Standalone entry for Docker (`node src/index.ts`). |
| `src/run.ts` | Testcontainers harness — the thing to run and tweak. |
| `src/apply-metadata.ts` | POSTs `hasura/metadata.json` to a running Hasura. |
| `sql/init.sql` | `books` table (`tenant_id`, `type`, `billing_entity_id`, `selling_locations` jsonb + GIN index) + seed data. |
| `hasura/metadata.json` | Tracks `books` + the tenant `_eq` AND `_in` AND `_has_keys_any` AND optional-billing `_or` select permission (`user`, `public`). |
| `Dockerfile`, `docker-compose.yml` | The compose stack: Postgres + hook + Hasura. |

## Requirements

Node ≥ 23.6 (native TypeScript execution) and Docker.
