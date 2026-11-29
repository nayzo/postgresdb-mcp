import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { MAX_IDENTIFIER_BYTES, parseIdentifier, type Environment, type Environments } from "./config.js";
import { Databases } from "./database.js";
import { safeToolMessage, ToolError } from "./errors.js";
import { inspectQuery, MAX_PARAM_LENGTH, MAX_PARAMS, MAX_SQL_LENGTH } from "./sql-policy.js";

const readOnly = { readOnlyHint: true, openWorldHint: false };
const identifier = z.string().max(2 * MAX_IDENTIFIER_BYTES + 2)
  .refine((value) => parseIdentifier(value) !== undefined, "Expected a PostgreSQL identifier (quote mixed-case names).");
const strict = <Shape extends z.ZodRawShape>(shape: Shape) => z.strictObject(shape, {
  error: (issue) => issue.code === "unrecognized_keys" ? "Unknown argument(s)." : undefined,
});

function response(data: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], ...(isError ? { isError } : {}) };
}

async function tool(run: () => unknown): Promise<CallToolResult> {
  try {
    return response(await run());
  } catch (error) {
    return response({ error: safeToolMessage(error) }, true);
  }
}

function resolveSchema(config: Environment, schema: string | undefined): string {
  const name = schema === undefined ? config.schemas[0] ?? "public" : parseIdentifier(schema);
  if (!name || (config.schemas.length && !config.schemas.includes(name))) {
    throw new ToolError("The requested schema is outside the configured scope.");
  }
  return name;
}

// Do not include connection details, even when a result contains them verbatim.
// This does not replace DB grants or prevent arbitrary SQL from transforming visible data.
function createRedactor(environments: Environments) {
  const identifiers = new Set<string>();
  const passwords = new Set<string>();
  for (const { host, database, user, password } of environments.values()) {
    identifiers.add(host);
    identifiers.add(database);
    identifiers.add(user);
    passwords.add(password);
  }
  const pattern = passwords.size > 0 ? new RegExp([...passwords].sort((a, b) => b.length - a.length)
    .map((password) => password.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : undefined;
  const clean = (value: string) => identifiers.has(value) ? "[redacted]" : pattern ? value.replace(pattern, "[redacted]") : value;
  const rows = (data: unknown): unknown => JSON.parse(JSON.stringify(data, (_, value: unknown) => {
    if (typeof value === "string") return clean(value);
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [clean(key), field]));
  }));
  return { clean, rows };
}

export function createServer(environments: Environments, version: string) {
  const db = new Databases(environments);
  const redact = createRedactor(environments);
  const names = [...environments.keys()];
  const env = z.enum(names, { error: "Unknown environment. Use list-environments." });
  const schema = identifier.optional().describe("Defaults to the first allowed schema, or public.");
  const server = new McpServer({ name: "postgresdb-mcp", version }, { maxToolInputElements: 256 });
  const configFor = (name: string): Environment => {
    const config = environments.get(name);
    if (!config) throw new ToolError("Unknown environment. Use list-environments.");
    return config;
  };

  server.registerTool("list-environments", {
    description: "List configured environment names, schema scopes, and write policies.",
    inputSchema: strict({}),
    annotations: readOnly,
  }, () => tool(() => {
    return [...environments.entries()].map(([name, config]) => {
      const schemas = config.schemas.map(redact.clean);
      return {
        name,
        schema: schemas.join(",") || "*",
        schemaScope: schemas.length ? schemas : ["*"],
        ssl: config.ssl,
        allowWrites: config.allowWrites ? "confirm" : "disabled",
      };
    });
  }));

  server.registerTool("query", {
    description: "Run one PostgreSQL statement. Use $1, $2, etc. for arguments. Reads run in a read-only transaction. Supported writes require an enabled environment and exact WRITE confirmation.",
    inputSchema: strict({
      env,
      sql: z.string().min(1).max(MAX_SQL_LENGTH).refine((sql) => sql.trim().length > 0 && !sql.includes("\0"), "Provide one non-empty SQL statement."),
      params: z.array(z.union([
        z.string().max(MAX_PARAM_LENGTH).refine((value) => !value.includes("\0"), "Strings cannot contain NUL."),
        z.number().finite(), z.boolean(), z.null(),
      ])).max(MAX_PARAMS).optional(),
      confirm_write: z.literal("WRITE").optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  }, ({ env, sql, params, confirm_write }) => tool(async () => {
    const config = configFor(env);
    const plan = await inspectQuery(sql, config.schemas, config.allowWrites, confirm_write);
    const started = Date.now();
    const result = await db.run(env, sql, params ?? [], plan);
    return {
      environment: env,
      duration: `${Date.now() - started}ms`,
      ...result,
      rows: redact.rows(result.rows),
      fields: result.fields.map(({ name, dataTypeID }) => ({ name: redact.clean(name), dataTypeID })),
    };
  }));

  server.registerTool("list-tables", {
    description: "List visible tables and views in a schema with their column counts.",
    inputSchema: strict({ env, schema }),
    annotations: readOnly,
  }, ({ env, schema }) => tool(async () => {
    const config = configFor(env);
    const name = resolveSchema(config, schema);
    const result = await db.run(env, `
      SELECT table_name, (SELECT count(*) FROM information_schema.columns c
        WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name) AS column_count
      FROM information_schema.tables t WHERE table_schema = $1 ORDER BY table_name`, [name]);
    return { environment: env, schema: redact.clean(name), tables: redact.rows(result.rows), truncated: result.truncated };
  }));

  server.registerTool("describe-table", {
    description: "Get visible columns, data types, nullability, and defaults for a table.",
    inputSchema: strict({ env, schema, table: identifier }),
    annotations: readOnly,
  }, ({ env, schema, table }) => tool(async () => {
    const config = configFor(env);
    const name = resolveSchema(config, schema);
    const relation = parseIdentifier(table);
    if (!relation) throw new ToolError("Expected a PostgreSQL table identifier.");
    const result = await db.run(env, `
      SELECT column_name, data_type, character_maximum_length, numeric_precision, numeric_scale, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`, [name, relation]);
    return { environment: env, schema: redact.clean(name), table: redact.clean(relation), columns: redact.rows(result.rows), truncated: result.truncated };
  }));

  server.registerTool("list-schemas", {
    description: "List visible user schemas within the configured scope.",
    inputSchema: strict({ env }),
    annotations: readOnly,
  }, ({ env }) => tool(async () => {
    const config = configFor(env);
    const result = await db.run(env, `
      SELECT schema_name, (SELECT count(*) FROM information_schema.tables t WHERE t.table_schema = s.schema_name) AS table_count
      FROM information_schema.schemata s
      WHERE schema_name <> 'information_schema' AND left(schema_name, 3) <> 'pg_'
        AND ($1::text[] IS NULL OR schema_name = ANY($1::text[])) ORDER BY schema_name`,
    [config.schemas.length ? config.schemas : null]);
    return { environment: env, schemas: redact.rows(result.rows), truncated: result.truncated };
  }));

  server.server.onclose = () => { void db.close().catch(() => {}); };
  server.server.onerror = () => console.error("[postgresdb-mcp] MCP protocol or transport error.");
  return server;
}
