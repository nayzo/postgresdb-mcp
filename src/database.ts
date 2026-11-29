import pg from "pg";
import Cursor from "pg-cursor";
import { quoteIdentifier, type Environment, type Environments } from "./config.js";
import { ToolError } from "./errors.js";
import type { QueryPlan, Scalar } from "./sql-policy.js";

const MAX_RESULT_BYTES = 768 * 1024;
const BATCH_SIZE = 32;
type Row = Record<string, unknown>;
type Parameter = Scalar | readonly string[];
interface Result {
  queryType: string;
  rowCount: number | null;
  rows: Row[];
  fields: { name: string; dataTypeID: number }[];
  truncated: boolean;
}

export class Databases {
  #pools = new Map<string, pg.Pool>();
  #closed = false;

  constructor(private readonly environments: Environments) {}

  async close(): Promise<void> {
    this.#closed = true;
    const pools = [...this.#pools.values()];
    this.#pools.clear();
    await Promise.all(pools.map((pool) => pool.end()));
  }

  #pool(name: string, config: Environment): pg.Pool {
    if (this.#closed) throw new ToolError("The server is shutting down.");
    const existing = this.#pools.get(name);
    if (existing) return existing;

    const pool = new pg.Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      ssl: config.ssl ? { rejectUnauthorized: config.sslRejectUnauthorized } : false,
      max: 5,
      maxLifetimeSeconds: 300,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
      client_encoding: "utf8",
      application_name: "postgresdb-mcp",
      options: `-c statement_timeout=${config.statementTimeoutMs} -c idle_in_transaction_session_timeout=${config.statementTimeoutMs + 2_000} -c standard_conforming_strings=on -c client_encoding=UTF8`,
    });
    // pg-pool evicts the failing idle client itself. Never log the driver error.
    pool.on("error", () => console.error("[postgresdb-mcp] Idle database connection closed unexpectedly."));
    this.#pools.set(name, pool);
    return pool;
  }

  async run(name: string, sql: string, params: Parameter[], plan?: QueryPlan) {
    const config = this.environments.get(name);
    if (!config) throw new ToolError("Unknown environment. Use list-environments.");
    const client = await this.#pool(name, config).connect();
    let connectionFailed = false;
    const onError = () => { connectionFailed = true; };
    client.on("error", onError);

    let timer: NodeJS.Timeout | undefined;
    let reusable = false;
    let committed: Result | undefined;
    try {
      return await Promise.race([
        this.#runTransaction(client, config, sql, params, plan).then(async (result) => {
          committed = result;
          try {
            await client.query("DISCARD ALL");
            reusable = true;
          } catch {
            // The operation committed. Evict the client without reporting a failed write.
          }
          return committed;
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ToolError("The database operation exceeded its time limit.")), config.statementTimeoutMs + 1_000);
        }),
      ]).catch((error: unknown) => {
        if (committed) return committed;
        throw error;
      });
    } finally {
      clearTimeout(timer);
      client.off("error", onError);
      client.release(!reusable || connectionFailed);
    }
  }

  async #runTransaction(client: pg.PoolClient, config: Environment, sql: string, params: Parameter[], plan?: QueryPlan) {
    // A confirmed write must still respect the database's default transaction mode.
    await client.query(plan?.writeAuthorized ? "BEGIN" : "BEGIN READ ONLY");
    if (config.schemas.length || !plan) {
      // Explicitly put pg_temp last so it cannot implicitly precede pg_catalog.
      const path = [...new Set(["pg_catalog", ...(plan ? config.schemas : []), "pg_temp"])].map(quoteIdentifier).join(", ");
      await client.query("SELECT pg_catalog.set_config('search_path', $1, true)", [path]);
    }
    if (plan?.calls.length) {
      const { rows } = await client.query<{ found: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          WHERE p.proname::text = ANY($1::text[]) AND n.nspname <> 'pg_catalog'
            AND n.nspname = ANY(pg_catalog.current_schemas(false))
        ) AS found`, [plan.calls]);
      if (rows[0]?.found) throw new ToolError("An unqualified function name is ambiguous in this search path. Qualify the built-in with pg_catalog.");
    }

    const result = await this.#readResult(client, config, sql, params, plan?.writeAuthorized ?? false);
    const commit = await client.query("COMMIT");
    if (commit.command !== "COMMIT") throw new ToolError("PostgreSQL did not commit the operation.");
    return result;
  }

  async #readResult(client: pg.PoolClient, config: Environment, sql: string, params: Parameter[], write: boolean): Promise<Result> {
    // The extended protocol accepts only one statement, independently of the parser.
    const cursor = client.query(new Cursor<unknown[]>(sql, params, { rowMode: "array" }));
    const rows: Row[] = [];
    let bytes = 0;
    let truncated = false;
    let fields: Result["fields"] = [];
    let queryType = "UNKNOWN";
    let affected: number | null = null;

    while (true) {
      const { batch, result } = await new Promise<{ batch: unknown[][]; result: pg.QueryResult | undefined }>((resolve, reject) => {
        const size = write ? BATCH_SIZE : Math.min(BATCH_SIZE, config.maxRows - rows.length + 1);
        cursor.read(size, (error, batch, result) => {
          if (error) reject(error);
          else resolve({ batch, result });
        });
      });
      if (result) {
        fields = result.fields.map(({ name, dataTypeID }) => ({ name, dataTypeID }));
        if (result.command) {
          queryType = result.command;
          affected = result.rowCount;
        }
      }
      for (const values of batch) {
        if (truncated) break;
        const row: Row = Object.fromEntries(fields.map(({ name }, i) => [name, values[i]]));
        bytes += Buffer.byteLength(JSON.stringify(row));
        if (rows.length >= config.maxRows || bytes > MAX_RESULT_BYTES) truncated = true;
        else rows.push(row);
      }
      // Finish executing confirmed DML even when its RETURNING output is capped.
      if (!batch.length || queryType !== "UNKNOWN" || (truncated && !write)) break;
    }
    await cursor.close();
    return { queryType: queryType !== "UNKNOWN" ? queryType : "SELECT", rowCount: write ? affected : rows.length, rows, fields, truncated };
  }
}
