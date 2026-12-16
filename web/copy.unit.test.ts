import assert from "node:assert/strict";
import { test } from "node:test";
import { reasonOf } from "./error-text.ts";
import { seniorityLabel } from "./labels.ts";
import { elapsed } from "./RelativeTime.tsx";

// One vocabulary across the screens (#454): durations without "since", errors that go on to say what to do next, and
// seniority written the same way everywhere.
test("a duration reads as \"52m\" for \"Blocked for 52m\", floored to its largest whole unit", () => {
  const now = 10 * 86_400_000;
  assert.equal(elapsed(now - 30_000, now), "under a minute");
  assert.equal(elapsed(now - 52 * 60_000 - 59_000, now), "52m");
  assert.equal(elapsed(now - 2 * 3_600_000 - 1, now), "2h");
  assert.equal(elapsed(now - 3 * 86_400_000, now), "3d");
  assert.equal(elapsed(now + 60_000, now), "under a minute", "a clock a little ahead never reads negative");
});

test("a failure's reason drops its full stop, so the sentence around it can go on", () => {
  assert.equal(reasonOf(new Error("Project not found.")), "Project not found");
  assert.equal(reasonOf(new Error("connection refused ")), "connection refused");
  assert.equal(reasonOf("plain text"), "plain text");
});

test("seniority is capitalised the same everywhere", () => {
  assert.deepEqual((["senior", "mid", "junior"] as const).map(seniorityLabel), ["Senior", "Mid", "Junior"]);
});
