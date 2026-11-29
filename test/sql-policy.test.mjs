import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectQuery } from "../dist/sql-policy.js";

test("ordinary reads and confirmation on a read stay read-only", async () => {
  const result = await inspectQuery(`WITH sample AS (SELECT $$a;b$$ AS name) SELECT count(name) FROM sample;`, [], true, "WRITE");
  assert.deepEqual(result, { writeAuthorized: false, calls: ["count"] });
  assert.equal((await inspectQuery("EXPLAIN SELECT name FROM examples", [], false)).writeAuthorized, false);
});

test("data manipulation and row locks require both write gates", async () => {
  for (const sql of [
    "UPDATE example SET value = 1",
    "WITH changed AS (UPDATE example SET value = 1 RETURNING value) SELECT value FROM changed",
    "SELECT value FROM example FOR UPDATE",
  ]) {
    await assert.rejects(inspectQuery(sql, [], false, "WRITE"), /Writes are disabled/);
    await assert.rejects(inspectQuery(sql, [], true), /requires confirm_write/);
    assert.equal((await inspectQuery(sql, [], true, "WRITE")).writeAuthorized, true);
  }
});

test("statement boundaries and unsupported commands are rejected even on writable environments", async () => {
  for (const [sql, message] of [
    ["SELECT 1; SELECT 2", /exactly one/],
    ["/* comment only */", /exactly one/],
    ["SET statement_timeout = 5", /not supported/],
    ["BEGIN", /not supported/],
    ["COPY example TO STDOUT", /not supported/],
    ["DO $$BEGIN NULL; END$$", /not supported/],
    ["SELECT 1 INTO example", /not supported/],
    ["EXPLAIN ANALYZE SELECT 1", /without execution options/],
    ["SELECT random()", /built-in functions/],
  ]) await assert.rejects(inspectQuery(sql, [], true, "WRITE"), message);
});

test("scope is checked on relation identifiers, including DML targets", async () => {
  const scopes = ["Example"];
  await inspectQuery('SELECT 1 FROM "Example".items', scopes, false);
  await assert.rejects(inspectQuery("SELECT 1 FROM example.items", scopes, false), /outside the configured scope/);
  await assert.rejects(inspectQuery("UPDATE other.items SET value = 1", scopes, true, "WRITE"), /outside the configured scope/);
});
