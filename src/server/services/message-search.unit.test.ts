import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ftsMatchExpression, ftsString, isIndexedTerm, SEARCH_TRIGRAMS_PER_TERM, termTrigrams } from "./message-search.ts";

test("terms of three characters or more are indexed; shorter ones, counted in characters, are not", () => {
  assert.equal(isIndexedTerm("ab"), false);
  assert.equal(isIndexedTerm("abc"), true);
  assert.equal(isIndexedTerm("✅✅"), false);
  assert.equal(isIndexedTerm("日本語"), true);
  assert.equal(isIndexedTerm("🚀ok"), true);
});

test("trigrams are distinct, case-folded for ASCII, and capped evenly over a long term", () => {
  assert.deepEqual(termTrigrams("abc"), ["abc"]);
  assert.deepEqual(termTrigrams("Deploy"), ["Dep", "epl", "plo", "loy"]);
  assert.deepEqual(termTrigrams("aaaaa"), ["aaa"]);
  assert.deepEqual(termTrigrams("ABCabc"), ["ABC", "BCa", "Cab"]);
  assert.deepEqual(termTrigrams("🚀ok"), ["🚀ok"]);
  const long = termTrigrams("x".repeat(10) + "abcdefghijklmnopqrstuvwxyz0123456789");
  assert.equal(long.length, SEARCH_TRIGRAMS_PER_TERM);
  assert.equal(long[0], "xxx");
  assert.equal(long.at(-1), "789");
});

test("FTS strings quote everything, so query syntax in a term stays literal", () => {
  assert.equal(ftsString(`a"b`), `"a""b"`);
  assert.equal(ftsMatchExpression(["ok", "x"]), null);
  assert.equal(ftsMatchExpression(["Deploy", "ok"]), `"Dep" AND "epl" AND "plo" AND "loy"`);
  assert.equal(ftsMatchExpression([`"*"`]), `"""*"""`);
  assert.equal(ftsMatchExpression(["abc", "abcd"]), `"abc" AND "bcd"`);
});

test("hostile terms never break or widen an FTS5 query", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE VIRTUAL TABLE t USING fts5(body, content='', contentless_delete=1, tokenize='trigram', detail=none)`);
  db.exec(`INSERT INTO t(rowid, body) VALUES (1, 'plain text'), (2, 'body:names NEAR(a b) "quoted" x*y AND OR NOT ^caret -minus (paren)')`);
  const hits = (term: string) => (db.prepare("SELECT rowid FROM t WHERE t MATCH ? ORDER BY rowid").all(ftsMatchExpression([term])) as { rowid: number }[])
    .map(row => row.rowid);
  for (const term of [`body:names`, `NEAR(a b)`, `"quoted"`, `x*y`, `AND OR NOT`, `^caret`, `-minus`, `(paren)`, `"quo`, `""""`])
    assert.deepEqual(hits(term), term === `""""` ? [] : [2], term);
  for (const term of [`*`.repeat(3), `OR text`, `NOT plain`, `t:plain`]) assert.deepEqual(hits(term), [], term);
  assert.deepEqual(hits("PLAIN"), [1]);
  db.close();
});
