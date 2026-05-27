# Hasura auth-hook row filtering — POC

**Goal:** a Hasura **v2** auth webhook returns an *array of allowed values* in a session variable, and Hasura's `_in` permission operator filters a table by it. Here: which `book.type`s a caller may read.

## How it works

1. Client sends `Authorization: Bearer <base64(JSON)>`. The JSON is `{ role, userId, allowedBookTypes }`.
2. Hasura forwards the request to the hook (`src/hook.ts`), which handles both webhook modes.
3. The hook decodes the token and returns session variables, notably
   `X-Hasura-Allowed-Book-Types` as a **Postgres array literal** (`{"fiction","history"}`) — Hasura casts the session var straight to `text[]`, so `_in` needs Postgres syntax, not JSON.
4. The `books` select permission filters with `{ "type": { "_in": "X-Hasura-Allowed-Book-Types" } }`.

> The token is plain base64 JSON (no signature) so you can craft tokens by hand and play. Not for production.

## Run it (testcontainers, zero setup)

Spins up Postgres + Hasura, points Hasura at the in-process hook, runs the same query with four different tokens, and asserts the fiction token returns only fiction rows.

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
TOKEN=$(printf '{"role":"user","userId":"1","allowedBookTypes":["fiction"]}' | base64)
curl -s http://localhost:8085/v1/graphql \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"query":"{ books { id title type } }"}'
```

Change `allowedBookTypes` and watch the rows change. Omit the header → role `public`, empty allow-list → zero rows.

## Layout

| Path | What |
|------|------|
| `src/hook.ts` | The auth webhook (Node built-ins only, no runtime deps). |
| `src/index.ts` | Standalone entry for Docker (`node src/index.ts`). |
| `src/run.ts` | Testcontainers harness — the thing to run and tweak. |
| `src/apply-metadata.ts` | POSTs `hasura/metadata.json` to a running Hasura. |
| `sql/init.sql` | `books` table + seed data. |
| `hasura/metadata.json` | Tracks `books` + the `_in` select permission (`user`, `public`). |
| `Dockerfile`, `docker-compose.yml` | The compose stack: Postgres + hook + Hasura. |

## Requirements

Node ≥ 23.6 (native TypeScript execution) and Docker.
