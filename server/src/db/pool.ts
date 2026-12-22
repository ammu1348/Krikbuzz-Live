import pg from "pg";

export type QueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: any[]; rowCount: number | null }>;

export interface DbClient {
  query: QueryFn;
  release: () => void;
}

export interface DbPool {
  query: QueryFn;
  connect: () => Promise<DbClient>;
  end: () => Promise<void>;
}

export function sslOptionsFor(
  databaseUrl: string,
  nodeEnv: string
): { rejectUnauthorized: boolean } | undefined {
  let host = "";
  try {
    host = new URL(databaseUrl).hostname;
  } catch {
    host = "";
  }
  if (host === "localhost" || host === "127.0.0.1") return undefined;
  // Production always verifies the database server certificate.
  // Development against a hosted database verifies too; only a local
  // database skips TLS.
  void nodeEnv;
  return { rejectUnauthorized: true };
}

/**
 * A hosted database (Neon) can drop an idle pooled connection at any
 * time. pg reports that by emitting 'error' on the pool; with no
 * listener Node treats it as an unhandled 'error' event and crashes
 * the whole process (observed live on 2026-12-22: ECONNRESET on an
 * idle client killed the server mid-match). The pool discards the
 * dead client and opens a fresh one on the next query, so the right
 * response is only to log it — never to throw. Exported separately
 * so the no-crash behaviour is unit-testable with a fake emitter.
 */
export function attachPoolErrorHandler(
  poolLike: { on: (event: "error", handler: (err: Error) => void) => unknown },
  log: (message: string) => void = console.error
): void {
  poolLike.on("error", (err) => {
    log(
      `Database pool idle-client error (connection dropped; ` +
        `pool will replace it): ${err.message}`
    );
  });
}

/**
 * A checked-out client can also emit 'error' when the hosted
 * database drops its socket mid-query (observed live 2026-12-22:
 * ECONNRESET on a Client instance crashed the server even with the
 * pool handler above, because that handler only covers idle
 * clients). The in-flight query promise still rejects for the
 * caller to handle; this listener only stops Node treating the
 * event as unhandled and killing the process.
 */
export function attachClientErrorHandler(
  clientLike: { on: (event: "error", handler: (err: Error) => void) => unknown },
  log: (message: string) => void = console.error
): void {
  clientLike.on("error", (err) => {
    log(
      `Database client connection error (query will fail, ` +
        `server stays up): ${err.message}`
    );
  });
}

/**
 * Neon connection strings ship sslmode=require. Current pg treats
 * prefer/require/verify-ca as aliases for verify-full but warns they
 * will weaken in pg v9. Rewrite those modes to explicit verify-full
 * (same verification today, no warning, no silent weakening later).
 */
export function normalizeDatabaseUrl(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    const mode = url.searchParams.get("sslmode");
    if (mode === "prefer" || mode === "require" || mode === "verify-ca") {
      url.searchParams.set("sslmode", "verify-full");
    }
    return url.toString();
  } catch {
    return databaseUrl;
  }
}

export function createPool(databaseUrl: string, nodeEnv = "development"): DbPool {
  const pool = new pg.Pool({
    connectionString: normalizeDatabaseUrl(databaseUrl),
    ssl: sslOptionsFor(databaseUrl, nodeEnv),
    // Single instance on Neon free tier: simulator tick + commentary
    // worker + API share 5 connections; more only burns compute.
    max: 5,
    idleTimeoutMillis: 30_000,
    // TCP keep-alive so dead idle sockets are noticed sooner, and a
    // bounded connect wait so a stalled database fails a query in
    // 10s instead of hanging the request/tick indefinitely.
    keepAlive: true,
    connectionTimeoutMillis: 10_000
  });
  attachPoolErrorHandler(pool);
  pool.on("connect", (client) => attachClientErrorHandler(client));

  const wrapQuery =
    (runner: { query: (text: string, params?: any[]) => Promise<any> }): QueryFn =>
    async (text, params = []) => {
      const result = await runner.query(text, params as any[]);
      return { rows: result.rows, rowCount: result.rowCount };
    };

  return {
    query: wrapQuery(pool),
    async connect() {
      const client = await pool.connect();
      return { query: wrapQuery(client), release: () => client.release() };
    },
    end: () => pool.end()
  };
}

export function poolQuery(pool: DbPool): QueryFn {
  return pool.query;
}
