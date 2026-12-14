import assert from "node:assert/strict";
import { test } from "node:test";
import { parseByteRange } from "./byte-range.ts";

test("one bytes range is read within the file; anything else sends the whole file", () => {
  assert.deepEqual(parseByteRange("bytes=0-1", 10), { start: 0, end: 1 });
  assert.deepEqual(parseByteRange("bytes=4-", 10), { start: 4, end: 9 });
  assert.deepEqual(parseByteRange("bytes=2-99", 10), { start: 2, end: 9 }, "an end past the file stops at its last byte");
  assert.deepEqual(parseByteRange("bytes=-3", 10), { start: 7, end: 9 }, "a suffix is the last bytes");
  assert.deepEqual(parseByteRange("bytes=-30", 10), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange(" bytes=0-0 ", 1), { start: 0, end: 0 });
  for (const header of [undefined, null, "", "bytes=", "bytes=-", "bytes=0-1,4-5", "items=0-1", "bytes=5-3", "bytes=a-b"]) {
    assert.equal(parseByteRange(header, 10), null, String(header));
  }
});

test("a range that starts at or past the end is unsatisfiable", () => {
  for (const [header, size] of [["bytes=10-", 10], ["bytes=10-12", 10], ["bytes=-0", 10],
    ["bytes=99999999999999999999-", 10]] as const) {
    assert.equal(parseByteRange(header, size), "unsatisfiable", `${header} of ${size}`);
  }
});

test("an empty file is always sent whole, never a 416", () => {
  for (const header of ["bytes=0-", "bytes=0-1048575", "bytes=-5"]) assert.equal(parseByteRange(header, 0), null, header);
});
