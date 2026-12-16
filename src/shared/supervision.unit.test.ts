import assert from "node:assert/strict";
import { test } from "node:test";
import { STATUS_CHECK_MAX_CHARS, isStatusCheck, percentile, wakeUpRecordSchema } from "./supervision.ts";

test("a status check is a short message asking where the work stands, in English or Italian", () => {
  for (const body of ["status?", "Status", "What's the status?", "status update?", "any update?", "Any news on the importer?",
    "@Atlas any progress?", "ETA?", "update?", "ping", "How is it going?", "how's the migration coming along?",
    "Where are you with the release?", "are you still there?", "still working on it?", "done yet?", "Done?",
    "what are you working on?", "what's going on?", "a che punto sei?", "A che punto siamo con la migrazione?", "come va?",
    "come procede il lavoro?", "come stai andando?", "aggiornamenti?", "ci sono aggiornamenti?", "novità?", "ci sono novità sul deploy?",
    "ci sei?", "hai finito?", "quanto manca?", "cosa stai facendo?", "sei bloccato?", "stato?", "tutto ok?", "fatto?"]) {
    assert.equal(isStatusCheck(body), true, body);
  }
});

test("an instruction, an answer or a long message is not a status check, whatever words it has", () => {
  for (const body of ["Please update the README", "Fix the status bar colour", "update the docs and push", "Merge it when CI is green",
    "Come va fatto il deploy in staging?", "Fai un aggiornamento del README", "È stato aggiornato il file di configurazione",
    "How are you going to handle the rollback?", "Yes, use SQLite", "ok", "", "   ", "@Atlas",
    `status? ${"x".repeat(STATUS_CHECK_MAX_CHARS)}`]) {
    assert.equal(isStatusCheck(body), false, body);
  }
  assert.equal(isStatusCheck(`@${"Atlas".repeat(30)} status?`), true, "mentions do not count toward the length");
});

test("the 90th percentile is the nearest rank; none without values", () => {
  assert.equal(percentile([], 0.9), null);
  assert.equal(percentile([5], 0.9), 5);
  assert.equal(percentile([1, 2], 0.9), 2);
  assert.equal(percentile([10, 1, 9, 2, 8, 3, 7, 4, 6, 5], 0.9), 9);
  assert.equal(percentile(Array.from({ length: 11 }, (_, i) => i + 1), 0.9), 10);
});

test("a wake-up record names a not-listening item, one of the outcomes and when Human clicked", () => {
  assert.equal(wakeUpRecordSchema.safeParse({ itemId: "stalled:agent-1:1765900000000", outcome: "sent", at: 1765900060000 }).success, true);
  for (const input of [{ itemId: "blocked:task:3", outcome: "sent", at: 1 }, { itemId: "stalled:agent-1:soon", outcome: "sent", at: 1 },
    { itemId: "stalled:agent-1:1", outcome: "maybe", at: 1 }, { itemId: "stalled:agent-1:1", outcome: "sent", at: 1, extra: true },
    { itemId: "stalled:agent-1:1", outcome: "sent" }, { itemId: "stalled:agent-1:1", outcome: "sent", at: 1.5 },
    { itemId: "stalled:agent-1:1", outcome: "sent", at: -1 }]) {
    assert.equal(wakeUpRecordSchema.safeParse(input).success, false, JSON.stringify(input));
  }
});
