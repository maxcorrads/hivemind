import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { attachmentIdsSchema } from "./api-contract.ts";
import { FILES_PER_MESSAGE } from "./types.ts";

test("a send's files are bounded by the one limit an ordinary message has", () => {
  const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
  assert.equal(attachmentIdsSchema.safeParse(ids(FILES_PER_MESSAGE)).success, true);
  assert.equal(attachmentIdsSchema.safeParse(ids(FILES_PER_MESSAGE + 1)).success, false);
});
