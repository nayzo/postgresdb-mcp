import assert from "node:assert/strict";
import { test } from "node:test";
import { buildConfig, loadConfig, parseIdentifier } from "../dist/config.js";

const vars = {
  POSTGRES_SAMPLE_HOST: "db.example.invalid",
  POSTGRES_SAMPLE_DATABASE: "example",
  POSTGRES_SAMPLE_USER: "example_reader",
  POSTGRES_SAMPLE_PASSWORD: "placeholder",
};

test("connection settings and writes have conservative defaults", () => {
  const config = buildConfig(vars).get("sample");
  assert.equal(config.allowWrites, false);
  assert.equal(config.sslRejectUnauthorized, true);
  assert.equal(config.port, 5432);
  assert.equal(config.maxRows, 200);
  assert.equal(config.statementTimeoutMs, 5000);
});

test("invalid config fails closed and reports only the variable name", () => {
  for (const key of ["ALLOW_WRITES", "SSL", "PORT", "MAX_ROWS", "STATEMENT_TIMEOUT_MS", "SCHEMA"]) {
    const value = "invalid-example-value";
    assert.throws(() => buildConfig({ ...vars, [`POSTGRES_SAMPLE_${key}`]: value }), (error) => {
      assert.ok(error.message.includes(`POSTGRES_SAMPLE_${key}`));
      assert.ok(!error.message.includes(value));
      return true;
    });
  }
  assert.throws(() => buildConfig({ ...vars, POSTGRES_SAMPLE_SCHEMA: "" }), /Invalid schema list/);
  assert.throws(() => loadConfig(["--env"], vars), /Usage:/);
});

test("schema identifiers follow PostgreSQL case and byte length rules", () => {
  const config = buildConfig({ ...vars, POSTGRES_SAMPLE_SCHEMA: 'EXAMPLE,"Example","two,parts",example' }).get("sample");
  assert.deepEqual(config.schemas, ["example", "Example", "two,parts"]);
  assert.equal(parseIdentifier('"a""b"'), 'a"b');
  assert.equal(parseIdentifier(`"${"é".repeat(32)}"`), undefined);
  assert.equal(parseIdentifier("example.table"), undefined);
});
