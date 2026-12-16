import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createApp } from "../src/server/app.ts";
import { Hive } from "../src/server/hive.ts";
import { deleteRows, markInboxRead } from "../src/server/test-fixtures.ts";
import type { AskHumanInput, QuestionChoice } from "../src/shared/questions.ts";
import type { Message } from "../src/shared/types.ts";
import { Msg } from "./Msg.tsx";
import { QuestionAnswerCard, QuestionCard, draftChoice, draftReady } from "./QuestionCard.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());

/** Takes an agent out of a channel's members, as a task thread moved to a channel it is not in does for the thread. */
const dropMember = (hive: Hive, channelId: string, agentId: string) => deleteRows(hive, "channel_members", { channel_id: channelId, agent_id: agentId });

const database = { question: "Which database should the service use?", header: "Database", options: [
  { label: "PostgreSQL", description: "Relational, already used by the team" },
  { label: "SQLite", description: "Embedded, nothing to operate" }] };
const scope = { question: "Which parts ship in the first release?", header: "Scope", multiSelect: true, options: [
  { label: "Sign-in", description: "Accounts and sessions" },
  { label: "Search", description: "Full-text search" },
  { label: "Export", description: "CSV export" }] };

/** A hive with a brain that asked, and the set's message as Human reads it, mounted in a real message row. */
async function fixture(t: TestContext, input: AskHumanInput = { questions: [database, scope] }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "question-card-"));
  const hive = new Hive(path.join(dir, "hive.db"));
  const app = createApp(hive);
  const human = hive.identity.getAgent("human"), brain = hive.identity.join({ role: "brain" });
  markInboxRead(hive);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/ui/session") return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
    requests.push(`${init?.method ?? "GET"} ${url}`);
    return app.request(url, init);
  });
  const asked = hive.questions.ask(brain.agent, input);
  const read = () => hive.messageQueries.loadMessagesByIds([asked.id], human.id)[0]!;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const render = (m: Message) => act(async () => root.render(<Msg m={m} replies={0} status={null} />));
  await render(read());
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const groups = () => Array.from(host.querySelectorAll("fieldset.question"));
  const group = (header: string) => {
    const found = groups().find(item => item.querySelector(".question-header")?.textContent === header);
    assert.ok(found, header);
    return found;
  };
  /** The control of an option, by the text of the label that wraps it. */
  const control = (header: string, label: string) => {
    const row = Array.from(group(header).querySelectorAll("label")).find(item => item.querySelector("strong")?.textContent === label);
    assert.ok(row, `${header}: ${label}`);
    return row.querySelector("input") as unknown as HTMLInputElement;
  };
  const tick = async (header: string, label: string) => { await act(async () => control(header, label).click()); };
  const text = (header: string) => group(header).querySelector("input[type=text]") as unknown as HTMLInputElement;
  const write = async (header: string, value: string) => {
    const field = text(header);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const submitButton = () => host.querySelector("button[type=submit]") as unknown as HTMLButtonElement | null;
  const submit = async () => {
    await act(async () => { host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
  };
  const checked = (header: string) => Array.from(group(header).querySelectorAll("label"))
    .filter(row => (row.querySelector("input") as unknown as HTMLInputElement).checked).map(row => row.querySelector("strong")!.textContent);
  const session = hive.delivery.openInboxSession(brain.agent, crypto.randomUUID());
  const wait = () => hive.delivery.wait(brain.agent, 1, undefined, { sessionId: session, compact: true });
  return { hive, human, brain, asked, read, host, render, settle, group, control, tick, text, write, submit, submitButton, checked, wait, requests };
}

test("a draft is an answer once it has an option or a written answer", () => {
  assert.equal(draftReady({ selected: [], other: false, text: "" }), false);
  assert.equal(draftReady({ selected: ["A"], other: false, text: "left over" }), true);
  assert.equal(draftReady({ selected: ["A"], other: true, text: "  " }), false, "an empty Other is not an answer, even beside an option");
  assert.equal(draftReady({ selected: [], other: true, text: " mine " }), true);
  assert.deepEqual(draftChoice({ selected: ["A", "B"], other: false, text: "left over" }), { selected: ["A", "B"] });
  assert.deepEqual(draftChoice({ selected: ["A"], other: true, text: " mine " }), { selected: ["A"], other: "mine" });
});

test("Human answers a question set from its card: radio buttons, checkboxes and Other, then the choices stay on the card", async t => {
  const f = await fixture(t);
  const card = f.host.querySelector("section.question-card")!;
  assert.equal(card.getAttribute("aria-label"), `Questions from ${f.brain.agent.name}`);
  assert.match(card.querySelector(".tone-chip")!.textContent!, /Needs your answer/);
  assert.equal(f.host.querySelector(".msg-b"), null, "the card stands in for the plain-text body");

  // Native controls: one radio group per single selection (the arrow keys move within a shared name), checkboxes for
  // a multiple one, every control named by its label, and a text field for a written answer.
  const radios = Array.from(f.group("Database").querySelectorAll("input[type=radio]")) as unknown as HTMLInputElement[];
  assert.equal(radios.length, 3, "two options and Other");
  assert.equal(new Set(radios.map(radio => radio.name)).size, 1);
  assert.equal(f.group("Scope").querySelectorAll("input[type=checkbox]").length, 4, "three options and Other");
  assert.notEqual(radios[0]!.name, (f.group("Scope").querySelector("input") as unknown as HTMLInputElement).name);
  assert.equal(f.group("Database").querySelector("legend")!.textContent, "DatabaseWhich database should the service use?Choose one");
  assert.match(f.group("Scope").querySelector("legend")!.textContent!, /Choose any$/);
  assert.match(f.group("Database").textContent!, /PostgreSQLRelational, already used by the team/);
  assert.equal(f.text("Database").getAttribute("aria-label"), "Other: your own answer for Database");
  assert.equal(f.submitButton()!.textContent, "Submit answers");
  assert.equal(f.submitButton()!.disabled, true);
  assert.match(f.host.textContent!, /Answer every question to submit\./);

  // A single selection holds one answer: a second option replaces the first, and writing an answer replaces both.
  await f.tick("Database", "PostgreSQL");
  await f.tick("Database", "SQLite");
  assert.deepEqual(f.checked("Database"), ["SQLite"]);
  assert.equal(f.submitButton()!.disabled, true, "the second question has no answer yet");
  await f.write("Database", "Whatever staging runs");
  assert.deepEqual(f.checked("Database"), ["Other"], "writing an answer chooses Other");
  await f.write("Database", "");
  assert.deepEqual(f.checked("Database"), ["Other"], "an emptied field leaves a single selection without an answer");
  await f.write("Database", "Whatever staging runs");
  await f.tick("Database", "PostgreSQL");
  assert.deepEqual(f.checked("Database"), ["PostgreSQL"]);

  // A multiple selection keeps its options beside a written answer; an Other left empty is not an answer.
  await f.tick("Scope", "Export");
  await f.tick("Scope", "Sign-in");
  await f.tick("Scope", "Search");
  await f.tick("Scope", "Search");
  assert.deepEqual(f.checked("Scope"), ["Sign-in", "Export"]);
  assert.equal(f.submitButton()!.disabled, false);
  await f.tick("Scope", "Other");
  assert.equal(f.submitButton()!.disabled, true);
  await f.submit();
  assert.deepEqual(f.requests, [], "an incomplete card sends nothing");
  await f.write("Scope", "Search can wait");
  assert.equal(f.submitButton()!.disabled, false);
  assert.equal(f.host.textContent!.includes("Answer every question"), false);
  // Emptying the field gives the written answer up: the ticked options alone are the answer again.
  await f.write("Scope", "");
  assert.deepEqual(f.checked("Scope"), ["Sign-in", "Export"]);
  assert.equal(f.submitButton()!.disabled, false);
  await f.write("Scope", "Search can wait");
  assert.deepEqual(f.checked("Scope"), ["Sign-in", "Export", "Other"]);

  await f.submit();
  assert.deepEqual(f.requests, [`POST /api/ui/questions/${f.asked.id}/answer`]);
  const stored = f.read().questionSet!;
  assert.equal(stored.status, "answered");
  assert.deepEqual(stored.answers, [{ selected: ["PostgreSQL"] }, { selected: ["Sign-in", "Export"], other: "Search can wait" }]);

  // The card now shows the choices, read-only, without waiting for the stream to deliver the message again.
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Answered/);
  assert.equal(f.submitButton(), null);
  assert.ok((Array.from(f.host.querySelectorAll("fieldset")) as unknown as HTMLFieldSetElement[]).every(item => item.disabled));
  assert.deepEqual(f.checked("Database"), ["PostgreSQL"]);
  assert.deepEqual(f.checked("Scope"), ["Sign-in", "Export", "Other"]);
  assert.equal(f.group("Scope").querySelector("span.question-other-text")!.textContent, "Search can wait");
  assert.equal(f.group("Database").querySelector(".question-other"), null, "Other shows only where it was the answer");
  assert.equal(f.host.querySelector("input[type=text]"), null);
  assert.deepEqual(Array.from(f.host.querySelectorAll(".question-option.chosen strong")).map(item => item.textContent),
    ["PostgreSQL", "Sign-in", "Export", "Other"]);

  // The same state arrives with the message (a reload, another window, the live event).
  await f.render(f.read());
  assert.deepEqual(f.checked("Scope"), ["Sign-in", "Export", "Other"]);
  assert.equal(f.host.querySelector(".card-note")!.textContent, "just now", "when it was answered");

  // The asking agent's wait has the answer.
  const mail = await f.wait();
  assert.deepEqual(mail.mail![0]!.questionAnswer!.answers, [
    { header: "Database", selected: ["PostgreSQL"] }, { header: "Scope", selected: ["Sign-in", "Export"], other: "Search can wait" }]);
});

test("a set answered elsewhere shows the server's reason with the answer that was given, at once", async t => {
  const f = await fixture(t, { questions: [database] });
  assert.equal(f.submitButton()!.textContent, "Submit answer");
  assert.match(f.host.textContent!, /Choose an option or write an answer\./);
  await f.tick("Database", "SQLite");
  // Another window answers first.
  f.hive.questions.answer(f.human, f.asked.id, { answers: [{ selected: ["PostgreSQL"] }] });
  await f.submit();
  assert.equal(f.host.querySelector("[role=alert]")!.textContent, "This question set was already answered");
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: ["PostgreSQL"] }], "the first answer stands");
  // The refusal carried the set as it stands: the card shows it without waiting for any event, and takes no answer.
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Answered/);
  assert.deepEqual(f.checked("Database"), ["PostgreSQL"]);
  assert.equal(f.submitButton(), null);
  assert.ok((Array.from(f.host.querySelectorAll("fieldset")) as unknown as HTMLFieldSetElement[]).every(item => item.disabled));
  // The live `question` event then replaces the message, and the card follows it.
  await f.render(f.read());
  assert.deepEqual(f.checked("Database"), ["PostgreSQL"]);
  assert.equal(f.submitButton(), null);
  assert.equal(f.host.querySelector("[role=alert]"), null, "the refusal leaves with the form");
});

test("a set whose agent left is closed: nothing to choose, and the card says why", async t => {
  const f = await fixture(t, { questions: [database] });
  f.hive.identity.removeAgent(f.human, f.brain.agent.name);
  await f.render(f.read());
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Closed/);
  assert.equal(f.host.querySelector("[role=status]")!.textContent,
    `${f.brain.agent.name} (removed) can no longer receive an answer here: it left the hive or this conversation.`);
  assert.equal(f.submitButton(), null);
  assert.ok((Array.from(f.host.querySelectorAll("fieldset")) as unknown as HTMLFieldSetElement[]).every(item => item.disabled));
  assert.deepEqual(f.checked("Database"), []);
});

test("a card still open when its set closes takes the closed state from the refusal", async t => {
  const f = await fixture(t, { questions: [database] });
  await f.tick("Database", "SQLite");
  // While the card is open, the brain stops being able to read the conversation where it asked.
  dropMember(f.hive, f.asked.channelId, f.brain.agent.id);
  await f.submit();
  assert.match(f.host.querySelector("[role=alert]")!.textContent!, /can no longer read this conversation: this question set is closed$/);
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Closed/);
  assert.equal(f.submitButton(), null);
  assert.equal(f.read().questionSet!.status, "closed");
});

test("the card sends what was chosen and keeps the form while the request fails", async t => {
  const sent: Array<[string, QuestionChoice[]]> = [];
  const set: Message = { id: "q1", seq: 7, channelId: "c", threadId: null, authorId: "atlas", authorName: "Atlas", authorRole: "brain",
    body: "Question for Human", kind: "chat", control: null, mentions: [], createdAt: 1,
    questionSet: { askerId: "atlas", status: "open", questions: [{ ...database, multiSelect: false }] } };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<QuestionCard m={set} submit={async (id, answers) => { sent.push([id, answers]); throw new Error("Server is shutting down"); }} />));
  await act(async () => (host.querySelector("input[type=radio]") as unknown as HTMLInputElement).click());
  await act(async () => { host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.deepEqual(sent, [["q1", [{ selected: ["PostgreSQL"] }]]]);
  assert.equal(host.querySelector("[role=alert]")!.textContent, "Server is shutting down");
  const button = host.querySelector("button[type=submit]") as unknown as HTMLButtonElement;
  assert.equal(button.disabled, false, "the choice is kept and can be sent again");
  assert.equal((host.querySelector("input[type=radio]") as unknown as HTMLInputElement).checked, true);
});

test("the answer in the thread lists each header with its choices, and agent text is never markup", () => {
  const html = renderToStaticMarkup(<QuestionAnswerCard answer={{ questionId: "q1", questionSeq: 12, answers: [
    { header: "Database", selected: ["PostgreSQL"] }, { header: "<b>Scope</b>", selected: ["Sign-in", "Export"], other: "<script>later</script>" }] }} />);
  assert.match(html, /aria-label="Answer to a question set"/);
  assert.match(html, /to #12/);
  assert.match(html, /<dt>Database<\/dt><dd><span class="answer-chip">PostgreSQL<\/span><\/dd>/);
  assert.match(html, /Other: &lt;script&gt;later&lt;\/script&gt;/);
  assert.ok(!html.includes("<script>") && !html.includes("<b>Scope</b>"));
  const card = renderToStaticMarkup(<QuestionCard m={{ id: "q2", seq: 1, channelId: "c", threadId: null, authorId: "a", authorName: "Atlas",
    authorRole: "brain", body: "", kind: "chat", control: null, mentions: [], createdAt: 1, questionSet: { askerId: "a", status: "open",
      questions: [{ question: "<img src=x onerror=alert(1)>", header: "<i>x</i>", multiSelect: false,
        options: [{ label: "<u>A</u>", description: "<a href=x>d</a>" }, { label: "B", description: "second" }] }] } }} />);
  assert.ok(!/<img|<i>|<u>|<a /.test(card));
  assert.match(card, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("an authorization request reads as one on its card: Approve, Deny or words, and then the decision", async t => {
  const f = await fixture(t, { authorization: { action: "deploy_non_production", request: "Deploy the importer to staging" } });
  const card = f.host.querySelector("section.question-card")!;
  assert.equal(card.getAttribute("aria-label"), `Authorization request from ${f.brain.agent.name}`);
  assert.match(card.querySelector(".tone-chip")!.textContent!, /Needs your decision/);
  assert.match(card.querySelector(".card-note")!.textContent!, /Authorization request/);
  assert.equal(f.group("Authorize").querySelector("legend")!.textContent,
    "AuthorizeDeploy to a non-production environment: Deploy the importer to stagingChoose one");
  // The agent's words are isolated from Hivemind's label, so right-to-left text in them cannot reorder it.
  assert.equal(f.group("Authorize").querySelector("legend bdi")!.textContent, "Deploy the importer to staging");
  assert.equal(f.submitButton()!.textContent, "Submit decision");
  assert.match(f.host.textContent!, /Approve, deny, or write an answer\./);
  await f.tick("Authorize", "Deny");
  await f.submit();
  assert.equal(f.requests.at(-1), `POST /api/ui/questions/${f.asked.id}/answer`);
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Denied/);
  await f.render(f.read());
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Denied/);
  const answer = f.hive.messageQueries.getMessageById(f.read().questionSet!.answerMessageId!);
  assert.deepEqual(answer.questionAnswer!.authorization, { action: "deploy_non_production", request: "Deploy the importer to staging", decision: "denied" });

  const html = renderToStaticMarkup(<QuestionAnswerCard answer={answer.questionAnswer!} />);
  assert.match(html, /aria-label="Decision on an authorization request"/);
  assert.match(html, /tone-chip bad">Denied</);
  assert.match(html, /Deploy to a non-production environment: <bdi>Deploy the importer to staging<\/bdi>/);
  const approved = renderToStaticMarkup(<QuestionAnswerCard answer={{ ...answer.questionAnswer!, answers: [{ header: "Authorize", selected: ["Approve"] }],
    authorization: { action: "merge_pull_request", request: "<b>Merge</b> 12", decision: "approved" } }} />);
  assert.match(approved, /tone-chip ok">Approved</);
  assert.ok(!approved.includes("<b>Merge</b>"), "the agent's words are never markup");
  // Words are neither an approval nor a denial: the chip stays neutral and the words are shown.
  const worded = renderToStaticMarkup(<QuestionAnswerCard answer={{ ...answer.questionAnswer!, answers: [{ header: "Authorize", selected: [], other: "Yes, after the release tag" }],
    authorization: { action: "merge_pull_request", request: "Merge 12", decision: "other" } }} />);
  assert.match(worded, /tone-chip accent">Answered in words</);
  assert.match(worded, /Other: Yes, after the release tag/);
});

test("a closed authorization request says its task may have moved on", () => {
  const closed = (authorization?: { action: "push_branch"; request: string }) => renderToStaticMarkup(<QuestionCard m={{ id: "q", seq: 1, channelId: "c",
    threadId: null, authorId: "a", authorName: "Forge", authorRole: "worker", body: "", kind: "chat", control: null, mentions: [], createdAt: 1,
    questionSet: { askerId: "a", status: "closed", ...(authorization ? { authorization } : {}), questions: [{ question: "Push to a branch other than the default branch: Push it",
      header: "Authorize", multiSelect: false, options: [{ label: "Approve", description: "Allow" }, { label: "Deny", description: "Do not" }] }] } }} />);
  assert.match(closed({ action: "push_branch", request: "Push it" }),
    /Forge can no longer receive an answer here: it left the hive or this conversation, or its task went to another agent or was cancelled\./);
  assert.match(closed(), /it left the hive or this conversation\.</);
});

test("a request the rules leave to the brain says who decides it, when it came to Human and why, and the brain's decision", () => {
  const set = (questionSet: Partial<Message["questionSet"]> & { status: "open" | "answered" | "closed" }) =>
    renderToStaticMarkup(<QuestionCard m={{ id: "q", seq: 1, channelId: "c", threadId: null, authorId: "w", authorName: "Forge", authorRole: "worker",
      body: "", kind: "chat", control: null, mentions: [], createdAt: 1, questionSet: { askerId: "w",
        authorization: { action: "push_branch", request: "Push the importer branch" }, questions: [{ question: "Push to a branch other than the default branch: Push the importer branch",
          header: "Authorize", multiSelect: false, options: [{ label: "Approve", description: "Allow" }, { label: "Deny", description: "Do not" }] }],
        ...questionSet } }} />);
  // Waiting for the brain: Human sees who decides, and may still decide first.
  const waiting = set({ status: "open", approver: { id: "b", name: "Atlas" } });
  assert.match(waiting, /tone-chip accent">Waiting for Atlas</);
  assert.match(waiting, /The rules leave this to <bdi>Atlas<\/bdi>, the brain that assigned this task\. It comes to you if that brain does\s+not answer within 10 minutes or goes offline; you can also decide it now\./);
  assert.match(waiting, /Submit decision/);
  // Escalated: the decision is Human's, with the reason it came.
  const late = set({ status: "open", approver: { id: "b", name: "Atlas", escalated: { at: 2, reason: "timeout" } } });
  assert.match(late, /tone-chip warn">Needs your decision</);
  assert.match(late, /but it did not answer within 10 minutes: the decision is yours\./);
  const away = set({ status: "open", approver: { id: "b", name: "Atlas", escalated: { at: 2, reason: "offline" } } });
  assert.match(away, /but it was offline: the decision is yours\./);
  // Decided by the brain: the decision, who gave it and its reason, never as markup.
  const denied = set({ status: "answered", answers: [{ selected: ["Deny"] }], answeredAt: 3, answerMessageId: "d",
    approver: { id: "b", name: "Atlas", decided: { reason: "<b>CI</b> is red" } } });
  assert.match(denied, /tone-chip bad">Denied</);
  assert.match(denied, /Decided by <bdi>Atlas<\/bdi>, the brain that assigned this task\. Reason: <bdi>&lt;b&gt;CI&lt;\/b&gt; is red<\/bdi>/);
  assert.doesNotMatch(denied, /Submit decision/);
  // A request under a custom rule shows that rule, Human's words isolated like the request.
  const ruled = renderToStaticMarkup(<QuestionCard m={{ id: "q", seq: 1, channelId: "c", threadId: null, authorId: "w", authorName: "Forge",
    authorRole: "worker", body: "", kind: "chat", control: null, mentions: [], createdAt: 1, questionSet: { askerId: "w", status: "open",
      authorization: { action: "other", request: "Rerun the importer's CI job", rule: "Rerun a <i>flaky</i> CI job" },
      questions: [{ question: "Another action: Rerun the importer's CI job", header: "Authorize", multiSelect: false,
        options: [{ label: "Approve", description: "Allow" }, { label: "Deny", description: "Do not" }] }], approver: { id: "b", name: "Atlas" } } }} />);
  assert.match(ruled, /Under the custom rule set to Brain approves: <bdi>Rerun a &lt;i&gt;flaky&lt;\/i&gt; CI job<\/bdi>/);
  assert.doesNotMatch(waiting, /Under the custom rule/);
  // Human decided it before the brain did: nothing about the brain's decision.
  const byHuman = set({ status: "answered", answers: [{ selected: ["Approve"] }], answeredAt: 3, answerMessageId: "d", approver: { id: "b", name: "Atlas" } });
  assert.match(byHuman, /tone-chip ok">Approved</);
  assert.doesNotMatch(byHuman, /Decided by|The rules leave this/);
  // The brain's decision in the thread carries its reason.
  const answer = renderToStaticMarkup(<QuestionAnswerCard answer={{ questionId: "q", questionSeq: 1, answers: [{ header: "Authorize", selected: ["Deny"] }],
    authorization: { action: "push_branch", request: "Push the importer branch", decision: "denied", reason: "CI is red" } }} />);
  assert.match(answer, /tone-chip bad">Denied</);
  assert.match(answer, /Reason: <bdi>CI is red<\/bdi>/);
});
