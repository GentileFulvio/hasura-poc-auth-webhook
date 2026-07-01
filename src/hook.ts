import http from "node:http";

/**
 * The auth webhook.
 *
 * We read the client's `Authorization` header (a base64-encoded JSON token) and
 * translate it into Hasura session variables. The crux of the POC is
 * `X-Hasura-Allowed-Book-Types`: a *Postgres array literal* that Hasura's `_in`
 * operator uses to filter the `books` table.
 *
 * Works in BOTH auth-hook modes:
 *   - GET  — Hasura forwards client headers as real HTTP headers.
 *   - POST — Hasura sends `{ headers, request }` as the JSON body; the client
 *            headers live in `body.headers`, not on the request itself.
 *
 * Zero runtime dependencies on purpose — only Node built-ins.
 */

/** Shape of the base64-encoded JSON bearer token the client sends. */
export interface AuthToken {
  role?: string;
  userId?: string;
  tenantId?: string; // tenant the user belongs to (tenant_id _eq ...), always enforced
  allowedBookTypes?: string[]; // scalar filter (type _in ...)
  allowedLocations?: string[]; // array-overlap filter (selling_locations _has_keys_any ...)
  allowedBillingEntityIds?: string[]; // OPTIONAL scalar filter; empty/absent -> see all in tenant
}

/** Hasura session variables. Every value must be a string. */
export type SessionVariables = Record<string, string> & {
  "X-Hasura-Role": string;
};

/**
 * Render a string array as a Postgres array literal: `{"fiction","history"}`.
 * Hasura casts the session variable straight to `text[]`, so it must be in
 * Postgres syntax — NOT a JSON array. `JSON.stringify` per element gives valid
 * double-quoted, backslash-escaped elements. Empty -> `{}` -> zero rows.
 */
const toPgArrayLiteral = (values: string[]): string =>
  `{${values.map((v) => JSON.stringify(v)).join(",")}}`;

/** Fallback for missing/invalid tokens: a public role that can see nothing. */
const publicSession = (): SessionVariables => ({
  "X-Hasura-Role": "public",
  // Hasura ERRORS on a referenced-but-absent session var, so emit every one the
  // permission reads. Empty tenant + empty allow-lists -> zero rows ("deny by default").
  "X-Hasura-Tenant-Id": "", // no row's tenant_id is "" -> tenant_id _eq "" matches nothing
  "X-Hasura-Allowed-Book-Types": toPgArrayLiteral([]),
  "X-Hasura-Allowed-Locations": toPgArrayLiteral([]),
  "X-Hasura-Allowed-Billing-Entities": toPgArrayLiteral([]),
});

/**
 * Decode an `Authorization: Bearer <base64(JSON)>` header into session variables.
 * The allow-list is emitted as a Postgres array literal because that is the
 * exact format Hasura expects from a session variable used with `_in`.
 */
export function tokenToSessionVars(authHeader: string | undefined): SessionVariables {
  if (!authHeader) return publicSession();

  const raw = authHeader.replace(/^Bearer\s+/i, "").trim();
  let token: AuthToken;
  try {
    token = JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as AuthToken;
  } catch {
    return publicSession();
  }

  const allowedTypes = Array.isArray(token.allowedBookTypes) ? token.allowedBookTypes : [];
  const allowedLocations = Array.isArray(token.allowedLocations) ? token.allowedLocations : [];
  const tenantId = token.tenantId ?? "";

  // The billing filter is OPTIONAL: an empty/absent list means "see all billing
  // entities in your tenant", not "see none". We express that with ONE reused
  // session var and an `_or` in the permission (see hasura/metadata.json):
  //   restricted  -> emit the real billing ids   -> `billing_entity_id _in {be_1}`
  //   unrestricted -> emit [tenantId] instead     -> `tenant_id _in {tenant_1}` lights up
  // This works only because billing-entity ids never equal tenant ids.
  const allowedBillingEntities = Array.isArray(token.allowedBillingEntityIds)
    ? token.allowedBillingEntityIds
    : [];
  const billingFilterValue =
    allowedBillingEntities.length > 0 ? allowedBillingEntities : tenantId ? [tenantId] : [];

  const session: SessionVariables = {
    "X-Hasura-Role": token.role ?? "user",
    "X-Hasura-Tenant-Id": tenantId,
    "X-Hasura-Allowed-Book-Types": toPgArrayLiteral(allowedTypes),
    "X-Hasura-Allowed-Locations": toPgArrayLiteral(allowedLocations),
    "X-Hasura-Allowed-Billing-Entities": toPgArrayLiteral(billingFilterValue),
  };
  if (token.userId) session["X-Hasura-User-Id"] = token.userId;
  return session;
}

/** Case-insensitive header lookup over a header bag (real or body-forwarded). */
function findHeader(headers: Record<string, unknown>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target) continue;
    return Array.isArray(value) ? String(value[0]) : value == null ? undefined : String(value);
  }
  return undefined;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/** Resolve the Authorization header from real headers (GET) or the body (POST). */
async function resolveAuthHeader(req: http.IncomingMessage): Promise<string | undefined> {
  const fromHeaders = findHeader(req.headers, "authorization");
  if (fromHeaders) return fromHeaders;

  if (req.method === "POST") {
    try {
      const raw = await readBody(req);
      if (raw) {
        const body = JSON.parse(raw) as { headers?: Record<string, unknown> };
        if (body.headers) return findHeader(body.headers, "authorization");
      }
    } catch {
      // fall through to undefined
    }
  }
  return undefined;
}

export function createHookServer(): http.Server {
  return http.createServer((req, res) => {
    void resolveAuthHeader(req).then((authHeader) => {
      const session = tokenToSessionVars(authHeader);

      const preview = authHeader ? `${authHeader.slice(0, 24)}…` : "(none)";
      console.log(`[hook] ${req.method} ${req.url} auth=${preview} -> ${JSON.stringify(session)}`);

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(session));
    });
  });
}

export interface RunningHook {
  server: http.Server;
  port: number;
  url: string;
}

/** Start the webhook. Pass `0` (default) to bind a random free port. */
export function startHookServer(port = 0): Promise<RunningHook> {
  const server = createHookServer();
  return new Promise((resolve) => {
    server.listen(port, "0.0.0.0", () => {
      const address = server.address();
      const boundPort = typeof address === "object" && address !== null ? address.port : port;
      resolve({ server, port: boundPort, url: `http://0.0.0.0:${boundPort}/` });
    });
  });
}
