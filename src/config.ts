import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export interface Environment {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  schemas: readonly string[];
  ssl: boolean;
  sslRejectUnauthorized: boolean;
  allowWrites: boolean;
  statementTimeoutMs: number;
  maxRows: number;
}

export type Environments = ReadonlyMap<string, Environment>;
type Variables = Record<string, string | undefined>;

export const MAX_IDENTIFIER_BYTES = 63;

export class ConfigError extends Error {}

// Match PostgreSQL's ASCII case folding and preserve quoted identifier case.
export function parseIdentifier(input: string): string | undefined {
  const value = input.trim();
  const quoted = /^"((?:[^"\0]|"")+)"$/u.exec(value)?.[1];
  const identifier = quoted !== undefined
    ? quoted.replaceAll('""', '"')
    : /^[a-z_][a-z0-9_$]*$/i.test(value) ? value.toLowerCase() : undefined;
  return identifier !== undefined && Buffer.byteLength(identifier) <= MAX_IDENTIFIER_BYTES
    ? identifier
    : undefined;
}

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function parseSchemas(raw: string | undefined, key: string): readonly string[] {
  if (raw === undefined) return [];
  // Commas inside quoted identifiers are part of the name, not separators.
  const items = raw.match(/(?:"(?:[^"]|"")*"|[^",])+/gu) ?? [];
  if (items.join(",") !== raw) throw new ConfigError(`Invalid schema list: ${key}.`);
  const schemas = items.map(parseIdentifier);
  if (schemas.length === 0 || schemas.length > 32 || schemas.some((name) =>
    name === undefined || name === "pg_temp" || name.startsWith("pg_temp_") || name.startsWith("pg_toast_temp_"))) {
    throw new ConfigError(`Invalid schema list: ${key}.`);
  }
  return [...new Set(schemas.filter((name) => name !== undefined))];
}

export function buildConfig(vars: Variables): Environments {
  const environments = new Map<string, Environment>();
  for (const key of Object.keys(vars)) {
    const name = /^POSTGRES_([A-Z0-9]{1,32})_HOST$/.exec(key)?.[1];
    if (!name) continue;
    const prefix = `POSTGRES_${name}_`;
    const required = (suffix: string): string => {
      const value = vars[prefix + suffix];
      if (!value?.trim() || value.includes("\0")) throw new ConfigError(`Missing or invalid variable: ${prefix + suffix}.`);
      return value;
    };
    const boolean = (suffix: string, fallback: boolean): boolean => {
      const value = vars[prefix + suffix];
      if (value === undefined) return fallback;
      if (value === "true" || value === "false") return value === "true";
      throw new ConfigError(`Expected true or false: ${prefix + suffix}.`);
    };
    const integer = (suffix: string, fallback: number, max: number): number => {
      const value = vars[prefix + suffix];
      if (value === undefined) return fallback;
      const parsed = Number(value);
      if (/^[0-9]+$/.test(value) && parsed >= 1 && parsed <= max) return parsed;
      throw new ConfigError(`Expected an integer between 1 and ${max}: ${prefix + suffix}.`);
    };

    environments.set(name.toLowerCase(), {
      host: required("HOST"),
      port: integer("PORT", 5432, 65535),
      database: required("DATABASE"),
      user: required("USER"),
      password: required("PASSWORD"),
      schemas: parseSchemas(vars[prefix + "SCHEMA"], prefix + "SCHEMA"),
      ssl: boolean("SSL", false),
      sslRejectUnauthorized: boolean("SSL_REJECT_UNAUTHORIZED", true),
      allowWrites: boolean("ALLOW_WRITES", false),
      statementTimeoutMs: integer("STATEMENT_TIMEOUT_MS", 5_000, 60_000),
      maxRows: integer("MAX_ROWS", 200, 1_000),
    });
  }
  if (!environments.size) throw new ConfigError("Define at least one POSTGRES_<ENV>_HOST variable.");
  return environments;
}

export function loadConfig(args: readonly string[], vars: Variables): Environments {
  if (args.length !== 0 && !(args.length === 2 && args[0] === "--env" && args[1])) {
    throw new ConfigError("Usage: postgresdb-mcp [--env /path/to/config-file]");
  }
  let text: string;
  try {
    text = readFileSync(args[1] ?? ".env", "utf8");
  } catch (error) {
    if (args.length === 0 && (error as NodeJS.ErrnoException).code === "ENOENT") return buildConfig(vars);
    throw new ConfigError("Could not read the environment configuration file.");
  }
  return buildConfig(parseEnv(text));
}
