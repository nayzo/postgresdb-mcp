import { parse, type Node } from "libpg-query";
import { ToolError } from "./errors.js";

export type Scalar = string | number | boolean | null;
export const MAX_SQL_LENGTH = 32_768;
export const MAX_PARAMS = 100;
export const MAX_PARAM_LENGTH = 8_192;

const dml = new Set(["InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"]);
// Runtime privileges remain the boundary for implicit calls (views, operators, casts, etc.).
const builtinFunctions = new Set([
  "abs", "array_agg", "array_length", "avg", "btrim", "cardinality", "ceil", "ceiling",
  "char_length", "concat", "concat_ws", "count", "date_part", "date_trunc", "dense_rank", "extract",
  "floor", "generate_series", "greatest", "json_agg", "json_build_array", "json_build_object",
  "jsonb_agg", "jsonb_build_array", "jsonb_build_object", "lag", "lead", "left", "length", "lower",
  "ltrim", "max", "min", "now", "nullif", "percent_rank", "rank", "regexp_replace", "replace", "right",
  "round", "row_number", "rtrim", "split_part", "string_agg", "substr", "substring", "sum", "to_char",
  "to_json", "to_jsonb", "trim", "trunc", "unnest", "upper",
]);
const showSettings = new Set([
  "server_version", "server_version_num", "server_encoding", "client_encoding", "timezone",
  "transaction_read_only", "statement_timeout", "search_path", "datestyle",
]);

function identifierParts(nodes: Node[] | undefined): string[] {
  return (nodes ?? []).map((node) => "String" in node ? node.String.sval ?? "" : "");
}

export interface QueryPlan {
  writeAuthorized: boolean;
  // Check that unqualified calls cannot resolve to overloads in the active search path.
  calls: readonly string[];
}

export async function inspectQuery(
  sql: string,
  schemas: readonly string[],
  allowWrites: boolean,
  confirmWrite: "WRITE" | undefined,
): Promise<QueryPlan> {
  const { stmts: statements } = await parse(sql).catch(() => {
    throw new ToolError("SQL could not be parsed. Check the syntax and send one statement.");
  });
  const root = statements?.[0]?.stmt;
  if (statements?.length !== 1 || !root) throw new ToolError("Send exactly one SQL statement per call.");

  const rootType = Object.keys(root)[0] ?? "";
  if (!("SelectStmt" in root || "VariableShowStmt" in root || "ExplainStmt" in root || dml.has(rootType))) {
    throw new ToolError("Statement type is not supported. Use SELECT or supported data manipulation statements.");
  }
  if ("VariableShowStmt" in root && !showSettings.has(root.VariableShowStmt.name ?? "")) {
    throw new ToolError("This setting is not available through SHOW.");
  }
  if ("ExplainStmt" in root && (
    !root.ExplainStmt.query || !("SelectStmt" in root.ExplainStmt.query) ||
    root.ExplainStmt.options?.some((option) => !("DefElem" in option) || !["verbose", "costs", "format"].includes(option.DefElem.defname ?? ""))
  )) {
    throw new ToolError("EXPLAIN only supports SELECT without execution options.");
  }

  const scoped = new Set(["pg_catalog", "information_schema", ...schemas]);
  function checkSchema(schema: string | undefined): void {
    if (schema === undefined) return;
    if (schema === "pg_temp" || schema.startsWith("pg_temp_") || schema.startsWith("pg_toast_temp_") ||
        (schemas.length && !scoped.has(schema))) {
      throw new ToolError("A referenced schema is outside the configured scope.");
    }
  }

  function checkQualified(parts: readonly string[], maxParts = 2): void {
    if (parts.length > maxParts) throw new ToolError("Database-qualified names are not supported.");
    if (parts.length === maxParts) checkSchema(parts[0]);
  }

  let needsWrite = false;
  const calls = new Set<string>();
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== "object") continue;
    // libpg-query emits both tagged nodes and untagged child structs (e.g. DML targets).
    if ("catalogname" in node && node.catalogname) throw new ToolError("Database-qualified names are not supported.");
    if ("schemaname" in node && typeof node.schemaname === "string") checkSchema(node.schemaname);
    if ("intoClause" in node) throw new ToolError("SELECT INTO is not supported.");
    if ("lockingClause" in node || Object.keys(node).some((key) => dml.has(key))) needsWrite = true;

    if ("funcname" in node) {
      const names = identifierParts(node.funcname as Node[] | undefined);
      checkQualified(names);
      const name = names.at(-1) ?? "";
      if ((names.length > 1 && names[0] !== "pg_catalog") || !builtinFunctions.has(name)) {
        throw new ToolError("Only supported PostgreSQL built-in functions may be called directly.");
      }
      if (names.length === 1) calls.add(name);
    }
    if ("fields" in node && "location" in node) checkQualified(identifierParts(node.fields as Node[]), 3);
    if ("names" in node) checkQualified(identifierParts(node.names as Node[] | undefined));
    if ("collname" in node) checkQualified(identifierParts(node.collname as Node[]));
    if ("collation" in node && Array.isArray(node.collation)) checkQualified(identifierParts(node.collation));
    if ("opclass" in node && Array.isArray(node.opclass)) checkQualified(identifierParts(node.opclass));
    if ("useOp" in node) checkQualified(identifierParts(node.useOp as Node[]));
    if ("kind" in node && "name" in node && Array.isArray(node.name)) checkQualified(identifierParts(node.name));
    for (const value of Object.values(node) as unknown[]) pending.push(value);
  }

  if (needsWrite && "ExplainStmt" in root) throw new ToolError("EXPLAIN requires a read-only SELECT.");
  if (needsWrite && !allowWrites) throw new ToolError("Writes are disabled for this environment.");
  if (needsWrite && confirmWrite !== "WRITE") throw new ToolError('This operation requires confirm_write="WRITE".');
  return { writeAuthorized: needsWrite, calls: [...calls] };
}
