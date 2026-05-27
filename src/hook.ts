import http from "node:http";

/**
 * The auth webhook.
 *
 * Hasura (in GET mode) forwards the client's request headers to this endpoint.
 * We read the `Authorization` header, which carries a base64-encoded JSON token,
 * and translate it into Hasura session variables. The crux of the POC is
 * `X-Hasura-Allowed-Book-Types`: a *Postgres array literal* that Hasura's `_in`
 * operator uses to filter the `books` table.
 *
 * Zero runtime dependencies on purpose — only Node built-ins.
 */

/** Shape of the base64-encoded JSON bearer token the client sends. */
export interface AuthToken {
  role?: string;
  userId?: string;
  allowedBookTypes?: string[];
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
  // Empty allow-list -> `_in {}` -> zero rows. "Deny by default".
  "X-Hasura-Allowed-Book-Types": toPgArrayLiteral([]),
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

  const allowed = Array.isArray(token.allowedBookTypes) ? token.allowedBookTypes : [];
  const session: SessionVariables = {
    "X-Hasura-Role": token.role ?? "user",
    "X-Hasura-Allowed-Book-Types": toPgArrayLiteral(allowed),
  };
  if (token.userId) session["X-Hasura-User-Id"] = token.userId;
  return session;
}

export function createHookServer(): http.Server {
  return http.createServer((req, res) => {
    const rawAuth = req.headers["authorization"];
    const authHeader = Array.isArray(rawAuth) ? rawAuth[0] : rawAuth;
    const session = tokenToSessionVars(authHeader);

    const preview = authHeader ? `${authHeader.slice(0, 24)}…` : "(none)";
    console.log(`[hook] ${req.method} ${req.url} auth=${preview} -> ${JSON.stringify(session)}`);

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(session));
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
