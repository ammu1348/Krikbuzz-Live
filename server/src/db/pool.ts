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

export function createPool(databaseUrl: string, nodeEnv = "development"): DbPool {
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    ssl: sslOptionsFor(databaseUrl, nodeEnv),
    max: 10
  });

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
