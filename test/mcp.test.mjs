import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import pg from "pg";
import { buildConfig } from "../dist/config.js";
import { createServer } from "../dist/server.js";

const call = (client, name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 10_000 });
function data(result) {
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return JSON.parse(result.content[0].text);
}
function failed(result, expected) {
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, expected);
  return result.content[0].text;
}

test("MCP advertises the five tools and validates arguments strictly", async (t) => {
  const server = createServer(buildConfig({
    POSTGRES_SAMPLE_HOST: "host.example.invalid",
    POSTGRES_SAMPLE_DATABASE: "example_database",
    POSTGRES_SAMPLE_USER: "example_reader",
    POSTGRES_SAMPLE_PASSWORD: "example_placeholder",
  }), "3.0.0");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), ["describe-table", "list-environments", "list-schemas", "list-tables", "query"]);
  assert.ok(tools.every(({ inputSchema }) => inputSchema.additionalProperties === false));
  assert.deepEqual(data(await call(client, "list-environments", {})), [
    { name: "sample", schema: "*", schemaScope: ["*"], ssl: false, allowWrites: "disabled" },
  ]);
  failed(await call(client, "query", { env: "constructor", sql: "SELECT 1" }), /Unknown environment/);
  failed(await call(client, "query", { env: "sample", sql: "SELECT $1", params: [{}] }), /validation error/i);
  failed(await call(client, "query", { env: "sample", sql: "SELECT 1", confirm_write: "write" }), /validation error/i);
  const invalid = failed(await call(client, "list-environments", { example_placeholder: "extra" }), /Unknown argument/);
  assert.doesNotMatch(invalid, /example_placeholder/);
});

const pgKeys = ["PGHOST", "PGPORT", "PGUSER", "PGPASSWORD", "PGDATABASE"];
const url = process.env.TEST_DATABASE_URL ? new URL(process.env.TEST_DATABASE_URL) : undefined;
const connection = pgKeys.every((key) => process.env[key]) ? {
  host: process.env.PGHOST,
  port: process.env.PGPORT,
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE,
} : url ? {
  host: url.hostname,
  port: url.port || "5432",
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  database: decodeURIComponent(url.pathname.slice(1)),
} : undefined;

test("stdio server against PostgreSQL", { skip: !connection && "Set TEST_DATABASE_URL or all five PG* variables", timeout: 30_000 }, async (t) => {
  const fixture = `example_${randomUUID().replaceAll("-", "")}`;
  const outside = `${fixture}_other`;
  const sandbox = new pg.Client({ ...connection, port: Number(connection.port), connectionTimeoutMillis: 5000 });
  const results = [];
  const transport = new StdioClientTransport({
    command: fileURLToPath(new URL("../dist/index.js", import.meta.url)),
    env: Object.fromEntries(["READ", "EDIT"].flatMap((name) => Object.entries({
      ...connection, schema: fixture, max_rows: "2", statement_timeout_ms: "750", allow_writes: String(name === "EDIT"),
    }).map(([key, value]) => [`POSTGRES_${name}_${key.toUpperCase()}`, value]))),
    cwd: fileURLToPath(new URL("../test", import.meta.url)),
    stderr: "pipe",
  });
  transport.stderr.on("data", (chunk) => results.push(String(chunk)));
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await sandbox.connect();
  t.after(async () => {
    try {
      await client.close();
      await sandbox.query(`DROP SCHEMA IF EXISTS ${fixture} CASCADE; DROP SCHEMA IF EXISTS ${outside} CASCADE`);
    } finally {
      await sandbox.end();
    }
  });
  await sandbox.query(`CREATE SCHEMA ${fixture}; CREATE SCHEMA ${outside};
    CREATE TABLE ${fixture}.items (id integer PRIMARY KEY, label text NOT NULL);
    INSERT INTO ${fixture}.items VALUES (1, 'first'), (2, 'second'), (3, 'third');
    CREATE TABLE ${outside}.items (id integer);`);
  await client.connect(transport);
  const query = (sql, args = {}) => call(client, "query", { env: "read", sql, ...args });

  await t.test("metadata shows the scope without connection details", async () => {
    const envs = data(await call(client, "list-environments", {}));
    assert.deepEqual(envs.map(({ name, allowWrites }) => [name, allowWrites]), [["read", "disabled"], ["edit", "confirm"]]);
    assert.ok(envs.every((env) => !("host" in env || "database" in env || "user" in env)));
    const schemas = data(await call(client, "list-schemas", { env: "read" }));
    assert.deepEqual(schemas.schemas.map(({ schema_name }) => schema_name), [fixture]);
    const tables = data(await call(client, "list-tables", { env: "read" }));
    assert.deepEqual(tables.tables.map(({ table_name }) => table_name), ["items"]);
    const table = data(await call(client, "describe-table", { env: "read", table: "items" }));
    assert.deepEqual(table.columns.map(({ column_name }) => column_name), ["id", "label"]);
    failed(await call(client, "list-tables", { env: "read", schema: outside }), /outside the configured scope/);
    failed(await query(`SELECT * FROM ${outside}.items`), /outside the configured scope/);
  });

  await t.test("reads are parameterized, capped and read-only even with confirmation", async () => {
    const result = data(await query("SELECT id, label FROM items WHERE id >= $1 ORDER BY id", { params: [1] }));
    assert.deepEqual(result.rows, [{ id: 1, label: "first" }, { id: 2, label: "second" }]);
    assert.equal(result.truncated, true);
    assert.equal(result.rowCount, 2);
    assert.equal(data(await query("SELECT id FROM items WHERE id >= $1 ORDER BY id", { params: [2] })).truncated, false);
    for (const args of [{}, { env: "edit", confirm_write: "WRITE" }]) {
      assert.deepEqual(data(await query("SHOW transaction_read_only", args)).rows, [{ transaction_read_only: "on" }]);
    }
  });

  await t.test("oversized row data is omitted and connection values are redacted", async () => {
    const large = data(await query("SELECT string_agg($1::text, '') FROM generate_series(1, 101)", { params: ["x".repeat(8192)] }));
    assert.deepEqual(large.rows, []);
    assert.equal(large.truncated, true);
    const result = data(await query("SELECT $1::text AS host, $2::text AS role, $3::text AS db, $4::text AS secret", {
      params: [connection.host, connection.user, connection.database, `prefix:${connection.password}`],
    }));
    const row = result.rows[0];
    assert.ok(row.host === "[redacted]" && row.role === "[redacted]" && row.db === "[redacted]" && row.secret === "prefix:[redacted]",
      "Connection values must not appear in successful tool data");
  });

  await t.test("disabled writes and missing confirmation do not change data; confirmed DML completes", async () => {
    const sql = "UPDATE items SET label = 'updated' RETURNING id";
    failed(await query(sql, { confirm_write: "WRITE" }), /Writes are disabled/);
    failed(await query(sql, { env: "edit" }), /requires confirm_write/);
    assert.deepEqual(data(await query("SELECT label FROM items WHERE id = 1")).rows, [{ label: "first" }]);
    const result = data(await query(sql, { env: "edit", confirm_write: "WRITE" }));
    assert.equal(result.queryType, "UPDATE");
    assert.equal(result.rowCount, 3);
    assert.equal(result.rows.length, 2);
    assert.equal(result.truncated, true);
    assert.deepEqual(data(await query("SELECT count(*) AS total FROM items WHERE label = 'updated'")).rows, [{ total: "3" }]);
    const inserted = data(await query("INSERT INTO items VALUES (4, 'fourth')", { env: "edit", confirm_write: "WRITE" }));
    assert.equal(inserted.rowCount, 1);
    assert.deepEqual(inserted.rows, []);
  });

  await t.test("PostgreSQL cancels a lock wait and the pool recovers", async () => {
    await sandbox.query(`BEGIN; LOCK TABLE ${fixture}.items IN ACCESS EXCLUSIVE MODE`);
    try {
      failed(await query("SELECT id FROM items"), /timeout expired/);
    } finally {
      await sandbox.query("ROLLBACK");
    }
    assert.equal(data(await query("SELECT id FROM items LIMIT 1")).rowCount, 1);
  });

  await t.test("driver and parser errors are sanitized", async () => {
    const marker = "example-private-input";
    const sqlError = failed(await query("SELECT $1::integer", { params: [marker] }), /could not be converted/);
    const parseError = failed(await query(`SELECT 1 ${marker} ?`), /could not be parsed/);
    assert.ok(!sqlError.includes(marker) && !parseError.includes(marker));
    assert.ok(!results.join("").includes(marker));
  });
});
