# Changelog

## [3.0.0] (unreleased)

### Breaking changes
- Use the scoped package `@nayzo/postgresdb-mcp` with Node.js 22.12 or later. The executable name is unchanged.
- `query` accepts one statement per call. Confirmed writes are limited to data manipulation and row locks. Session commands, DDL, and arbitrary direct function calls are no longer supported.
- Removed connection host and database names from tool responses. Reads report returned rows in `rowCount`; query and metadata results can be truncated.
- Tool arguments and configuration values are strictly validated. Quote case-sensitive identifiers and omit `SCHEMA` if no scope is needed.

### Security
- Replaced keyword matching with PostgreSQL syntax-tree inspection and extended-protocol single-statement execution. Reads stay in PostgreSQL read-only transactions regardless of the confirmation argument.
- Added transaction-local schema scope, bounded results, timeouts, isolated connection pools, and sanitized errors.

### Added
- Migrated to the official SDK's `McpServer` tool API with Zod schemas.
- Added Node.js unit tests and real MCP integration tests with PostgreSQL, CI on Node.js 22 and 24, and npm Trusted Publishing.

## [2.1.0] - 2026-03-20

### Breaking changes
- Config now loaded from a `.env` file instead of `config.json`
  - Before: `postgresdb-mcp --config /path/to/config.json`
  - After: `postgresdb-mcp --env /path/to/.env` (or `.env` in CWD by default)
- `config.json` and `config.example.json` removed. Use `.env.dist` as the template.
- Write protection reworked: `protected` flag replaced by `ALLOW_WRITES`
  - Before: `protected=true` + `confirm_write=true` (boolean)
  - After: `ALLOW_WRITES=false` (default, writes blocked) or `ALLOW_WRITES=true` (writes allowed with `confirm_write="WRITE"`)
- `confirm_write` changed from boolean to string. It must equal `"WRITE"` (exact, case-sensitive).

### Added
- `.env`-based configuration: environments auto-discovered from `POSTGRES_{ENV}_HOST` variables, order preserved
- `POSTGRES_{ENV}_ALLOW_WRITES` flag (default: `false`):
  - `false`: writes immediately rejected, no confirmation shown
  - `true`: writes allowed, require `confirm_write="WRITE"` to execute
- `POSTGRES_{ENV}_SSL_REJECT_UNAUTHORIZED` (default: `true`): certificate verification, set to `false` only for self-signed certs
- Runtime config validation at startup with clear error messages for missing fields
- Runtime parameter type validation: rejects non-scalar values before reaching the database driver
- Pool auto-recovery: on fatal pool error, pool is removed from cache and recreated on next request
- Per-request colored terminal logs: env in bold yellow, tool in cyan, query type in green, rows in blue, duration dimmed, errors in red
- All tool responses now include `environment` and `database` context
- `query` response includes `queryType` and `duration`
- `list-tables` response key renamed to `tables`
- `describe-table` response key renamed to `columns`
- `list-schemas` response key renamed to `schemas`
- `list-environments` exposes `allowWrites` status (`"confirm"` or `"disabled"`) per environment

### Changed
- `isDangerousQuery()` now strips SQL comments (`--`, `/* */`) before checking for write keywords
- `isDangerousQuery()` splits on `;` to detect multi-statement attacks (e.g. `SELECT 1; DELETE FROM users`)
- `isDangerousQuery()` detects write keywords inside CTEs (`WITH x AS (UPDATE ...) SELECT * FROM x`)
- `isDangerousQuery()` result cached per request to avoid double computation
- Color/logging helpers moved before pool initialization in source for clarity

### Fixed
- SSL previously used `rejectUnauthorized: false` unconditionally; it now defaults to `true`.
- Removed the dead `write:blocked` log entry (blocked writes return early before reaching the log).

## [2.0.0] - 2026-02-25

### Breaking changes
- Config now loaded from a JSON file via `--config /path/to/config.json`
- Credentials no longer hardcoded

### Added
- File-based configuration: any number of environments in a single JSON file
- Per-environment `ssl` and `protected` flags
- `confirm_write` replaces `confirm_prod_write`

### Changed
- Tool descriptions dynamically built from loaded config
- Default schema changed from `users` to `public`
- Error responses no longer include stack traces

## [1.0.0] - 2026-02-02

### Added
- Initial release
- Multi-environment PostgreSQL access (local, stg, tst, prod)
- 5 MCP tools: query, list-tables, describe-table, list-schemas, list-environments
- Connection pooling (max 5 per environment)
- SSL support for remote databases
- Write protection for production environment
