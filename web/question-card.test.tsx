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
import { deleteRows, listRows, markInboxRead } from "../src/server/test-fixtures.ts";
import type { AskHumanInput, QuestionChoice } from "../src/shared/questions.ts";
import type { Agent, AttachmentMeta, Message } from "../src/shared/types.ts";
import { mediaLength } from "./AttachmentStrip.tsx";
import { Msg } from "./Msg.tsx";
import { ApiError } from "./api.ts";
import { QuestionAnswerCard, QuestionCard, UPLOAD_REUSE_MS, draftChoice, draftReady, questionSetFiles, submitLabel, type AnswerOptions } from "./QuestionCard.tsx";
import { SupervisionContext, type RulePrefill, type Supervision } from "./RuleShortcuts.tsx";
import { StickyScope } from "./sticky-state.tsx";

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
async function fixture(t: TestContext,
  input: AskHumanInput | ((hive: Hive, brain: Agent) => Promise<AskHumanInput>) = { questions: [database, scope] },
  opened: Array<[string, RulePrefill | undefined]> | null = null) {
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
  const asked = hive.questions.ask(brain.agent, typeof input === "function" ? await input(hive, brain.agent) : input);
  const read = () => hive.messageQueries.loadMessagesByIds([asked.id])[0]!;
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); hive.db.close(); rmSync(dir, { recursive: true, force: true }); });
  // With `opened`, the card is inside the app's supervision: it knows the channel's project and opens its rules sheet.
  const supervision: Supervision = { projectOf: () => { const project = hive.projects.listProjects()[0]!; return { id: project.id, name: project.name }; },
    openRules: (project, prefill) => { opened?.push([project.id, prefill]); } };
  const render = (m: Message) => act(async () => root.render(opened ? <SupervisionContext.Provider value={supervision}>
    <Msg m={m} replies={0} /></SupervisionContext.Provider> : <Msg m={m} replies={0} />));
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
  const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === label) as unknown as HTMLButtonElement | undefined;
  const press = async (label: string) => {
    const found = button(label);
    assert.ok(found, label);
    await act(async () => found.click());
    await settle();
  };
  const submit = async () => {
    await act(async () => { host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
  };
  const checked = (header: string) => Array.from(group(header).querySelectorAll("label"))
    .filter(row => (row.querySelector("input") as unknown as HTMLInputElement).checked).map(row => row.querySelector("strong")!.textContent);
  /** An answered or closed set's rows: the labels marked chosen (a check, no controls). */
  const chosen = (header: string) => Array.from(group(header).querySelectorAll(".question-option.chosen strong")).map(item => item.textContent);
  /** The compact summary's grid: each header with its chosen labels and written answer. */
  const summary = () => Array.from(host.querySelectorAll(".question-summary .answer-grid > div"))
    .map(row => `${row.querySelector("dt")!.textContent}: ${Array.from(row.querySelector("dd")!.children).map(item => item.textContent).join(" | ")}`);
  const showOptions = async () => { const found = button("Show options"); assert.ok(found, "Show options"); await act(async () => found.click()); };
  const session = hive.delivery.openInboxSession(brain.agent, crypto.randomUUID());
  const wait = () => hive.delivery.wait(brain.agent, 1, undefined, { sessionId: session, compact: true });
  return { hive, human, brain, asked, read, host, root, render, settle, group, groups, control, tick, text, write, submit, submitButton, checked,
    chosen, summary, button, press, showOptions, wait, requests };
}

test("with one question, Submit names the choice it sends; with several it says Submit answers", () => {
  const one = [{ ...database, multiSelect: false }], many = [{ ...scope, multiSelect: true }];
  assert.equal(submitLabel(one, [{ selected: [], other: false, text: "" }]), "Submit answer");
  assert.equal(submitLabel(one, [{ selected: ["SQLite"], other: false, text: "" }]), "Submit: SQLite");
  assert.equal(submitLabel(one, [{ selected: [], other: true, text: "Staging's" }]), "Submit: your answer");
  assert.equal(submitLabel(many, [{ selected: ["Sign-in", "Export"], other: true, text: "Audit" }]), "Submit: Sign-in, Export and your answer");
  assert.equal(submitLabel(one, [{ selected: ["x".repeat(80)], other: false, text: "" }]), `Submit: ${"x".repeat(47)}…`, "a long label is cut");
  assert.equal(submitLabel([...one, ...many], [{ selected: ["SQLite"], other: false, text: "" }, { selected: ["Export"], other: false, text: "" }]),
    "Submit answers");
});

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

  // The card now shows a compact summary of the choices, without waiting for the stream to deliver the message again:
  // each header beside what was chosen, every chosen label with a check.
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Answered/);
  assert.equal(f.submitButton(), null);
  assert.equal(f.groups().length, 0, "the options wait behind Show options");
  assert.deepEqual(f.summary(), ["Database: PostgreSQL", "Scope: Sign-in | Export | Other: Search can wait"]);
  assert.equal(f.host.querySelectorAll(".answer-pick svg").length, 3, "a check on each chosen label");
  assert.equal(f.host.querySelector("input"), null, "nothing to choose any more");

  // Show options opens every question, read-only: no controls, the chosen rows checked and heavier.
  await f.showOptions();
  assert.equal(f.button("Show options"), undefined);
  assert.equal(f.button("Hide options")!.getAttribute("aria-expanded"), "true");
  assert.ok((Array.from(f.host.querySelectorAll("fieldset")) as unknown as HTMLFieldSetElement[]).every(item => item.disabled));
  assert.deepEqual(f.chosen("Database"), ["PostgreSQL"]);
  assert.deepEqual(f.chosen("Scope"), ["Sign-in", "Export", "Other"]);
  assert.equal(f.group("Scope").querySelector("span.question-other-text")!.textContent, "Search can wait");
  assert.equal(f.group("Database").querySelector(".question-other"), null, "Other shows only where it was the answer");
  assert.equal(f.host.querySelector("input"), null);
  assert.deepEqual(Array.from(f.host.querySelectorAll(".question-option.chosen")).map(row => [row.querySelector("svg") !== null,
    row.querySelector(".sr-only")?.textContent]), [[true, "Chosen: "], [true, "Chosen: "], [true, "Chosen: "], [true, "Chosen: "]]);
  assert.equal(f.group("Database").querySelectorAll(".question-option:not(.chosen) svg").length, 0);

  // The same state arrives with the message (a reload, another window, the live event).
  await f.render(f.read());
  assert.deepEqual(f.chosen("Scope"), ["Sign-in", "Export", "Other"]);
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
  assert.equal(f.submitButton()!.textContent, "Submit: SQLite", "once an option is picked, Submit names it");
  // Another window answers first.
  f.hive.questions.answer(f.human, f.asked.id, { answers: [{ selected: ["PostgreSQL"] }] });
  await f.submit();
  assert.equal(f.host.querySelector("[role=alert]")!.textContent, "This question set was already answered");
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: ["PostgreSQL"] }], "the first answer stands");
  // The refusal carried the set as it stands: the card shows it without waiting for any event, and takes no answer.
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Answered/);
  assert.deepEqual(f.summary(), ["Database: PostgreSQL"]);
  assert.equal(f.submitButton(), null);
  assert.equal(f.host.querySelector("input"), null);
  // The live `question` event then replaces the message, and the card follows it.
  await f.render(f.read());
  assert.deepEqual(f.summary(), ["Database: PostgreSQL"]);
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
  // No answer: the summary names each question, and Show options lists its options, none chosen.
  assert.deepEqual(f.summary(), [`Database: `]);
  assert.match(f.host.querySelector(".question-summary dd")!.textContent!, /Which database should the service use\?/);
  await f.showOptions();
  assert.ok((Array.from(f.host.querySelectorAll("fieldset")) as unknown as HTMLFieldSetElement[]).every(item => item.disabled));
  assert.deepEqual(f.chosen("Database"), []);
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
  assert.equal(host.querySelector("[role=alert]")!.textContent,
    "Server is shutting down. Your choices are kept: submit again once Hivemind Server is reachable.", "the error says what to do next");
  const button = host.querySelector("button[type=submit]") as unknown as HTMLButtonElement;
  assert.equal(button.disabled, false, "the choice is kept and can be sent again");
  assert.equal((host.querySelector("input[type=radio]") as unknown as HTMLInputElement).checked, true);
});

test("the answer in the thread lists each header beside its choices, and agent text is never markup", () => {
  const html = renderToStaticMarkup(<QuestionAnswerCard answer={{ questionId: "q1", questionSeq: 12, answers: [
    { header: "Database", selected: ["PostgreSQL"] }, { header: "<b>Scope</b>", selected: ["Sign-in", "Export"], other: "<script>later</script>" }] }} />);
  assert.match(html, /aria-label="Answer to a question set"/);
  assert.ok(!html.includes("#12"), "no internal number");
  assert.match(html, /<dl class="answer-grid"><div><dt>Database<\/dt><dd><span class="answer-pick"><svg[^>]*>.*?<\/svg>PostgreSQL<\/span><\/dd><\/div>/);
  assert.match(html, /<strong>Other:<\/strong> &lt;script&gt;later&lt;\/script&gt;/);
  assert.ok(!html.includes("<script>") && !html.includes("<b>Scope</b>"));
  const card = renderToStaticMarkup(<QuestionCard m={{ id: "q2", seq: 1, channelId: "c", threadId: null, authorId: "a", authorName: "Atlas",
    authorRole: "brain", body: "", kind: "chat", control: null, mentions: [], createdAt: 1, questionSet: { askerId: "a", status: "open",
      questions: [{ question: "<img src=x onerror=alert(1)>", header: "<i>x</i>", multiSelect: false,
        options: [{ label: "<u>A</u>", description: "<a href=x>d</a>" }, { label: "B", description: "second" }] }] } }} />);
  assert.ok(!/<img|<i>|<u>|<a /.test(card));
  assert.match(card, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("an authorization request takes one click: Approve or Deny send at once, and the card shows the decision", async t => {
  const f = await fixture(t, { authorization: { action: "deploy_non_production", request: "Deploy the importer to staging" } });
  const card = f.host.querySelector("section.question-card")!;
  assert.equal(card.getAttribute("aria-label"), `Authorization request from ${f.brain.agent.name}`);
  assert.match(card.querySelector(".tone-chip")!.textContent!, /Needs your decision/);
  assert.equal(card.querySelector(".card-note"), null, "no second label: the chip and the caption say what it is");
  // A small caption with the action, then the request as body text: no header chip and no "Choose one".
  const request = card.querySelector(".question-request-block")!;
  assert.equal(request.querySelector(".question-header"), null);
  assert.equal(request.querySelector(".question-caption")!.textContent, "Deploy to a non-production environment");
  // The agent's words are isolated from Hivemind's label, so right-to-left text in them cannot reorder it.
  assert.equal(request.querySelector("bdi.question-request")!.textContent, "Deploy the importer to staging");
  // Why it came: the project had no rule for deploys when it arrived.
  assert.equal(card.querySelector(".authorization-why")!.textContent, "No rule for deploys");
  assert.equal(card.querySelectorAll("input").length, 0, "no radio to tick: each decision is one button");
  assert.deepEqual(Array.from(card.querySelectorAll(".card-actions button")).map(item => item.textContent), ["Approve", "Deny", "Reply in words…"],
    "outside the app there is no project to add a rule to");
  assert.match(f.button("Approve")!.className, /btn-primary/);
  await f.press("Deny");
  assert.deepEqual(f.requests, [`POST /api/ui/questions/${f.asked.id}/answer`]);
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: ["Deny"] }]);
  // The decision chip carries a cross.
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Denied/);
  assert.ok(f.host.querySelector(".tone-chip.has-icon svg"));
  assert.equal(f.button("Approve"), undefined, "decided, the card shows the decision only");
  assert.equal(document.activeElement, f.host.querySelector("section.question-card"), "the focus stays on the card, not the page");
  await f.render(f.read());
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Denied/);
  assert.equal(f.host.querySelector(".question-summary bdi")!.textContent, "Deploy the importer to staging");
  await f.showOptions();
  assert.deepEqual(Array.from(f.host.querySelectorAll(".question-option.chosen strong")).map(item => item.textContent), ["Deny"]);
  const answer = f.hive.messageQueries.getMessageById(f.read().questionSet!.answerMessageId!);
  assert.deepEqual(answer.questionAnswer!.authorization, { action: "deploy_non_production", request: "Deploy the importer to staging", decision: "denied" });

  const html = renderToStaticMarkup(<QuestionAnswerCard answer={answer.questionAnswer!} />);
  assert.match(html, /aria-label="Decision on an authorization request"/);
  assert.match(html, /tone-chip bad has-icon"><svg[^>]*>.*?<\/svg>Denied</);
  assert.match(html, /<span class="question-caption">Deploy to a non-production environment<\/span><bdi class="question-request">Deploy the importer to staging<\/bdi>/);
  assert.ok(!html.includes("answer-grid"), "a decision needs no grid of its one answer");
  const approved = renderToStaticMarkup(<QuestionAnswerCard answer={{ ...answer.questionAnswer!, answers: [{ header: "Authorize", selected: ["Approve"] }],
    authorization: { action: "merge_pull_request", request: "<b>Merge</b> 12", decision: "approved" } }} />);
  assert.match(approved, /tone-chip ok has-icon"><svg[^>]*>.*?<\/svg>Approved</);
  assert.ok(!approved.includes("<b>Merge</b>"), "the agent's words are never markup");
  // Words are neither an approval nor a denial: the chip stays neutral and the words are shown.
  const worded = renderToStaticMarkup(<QuestionAnswerCard answer={{ ...answer.questionAnswer!, answers: [{ header: "Authorize", selected: [], other: "Yes, after the release tag" }],
    authorization: { action: "merge_pull_request", request: "Merge 12", decision: "other" } }} />);
  assert.match(worded, /tone-chip accent">Answered in words</);
  assert.match(worded, /<strong>Other:<\/strong> Yes, after the release tag/);
});

test("Reply in words opens a field with its own Send: the words go as the answer", async t => {
  const f = await fixture(t, { authorization: { action: "merge_pull_request", request: "Merge pull request 12 into main" } });
  await f.press("Reply in words…");
  const field = f.host.querySelector(".authorization-words input") as unknown as HTMLInputElement;
  assert.equal(field.getAttribute("aria-label"), `Your answer in words to ${f.brain.agent.name}`);
  assert.equal(f.button("Send")!.disabled, true, "nothing written, nothing to send");
  assert.equal(f.button("Reply in words…"), undefined);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(field, "Yes, after the release tag");
    field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
  await f.press("Send");
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: [], other: "Yes, after the release tag" }]);
  assert.match(f.host.querySelector(".tone-chip")!.textContent!, /Answered in words/);
});

test("why a request came: the rule for its action when it arrived, kept after the rules change", async t => {
  const f = await fixture(t, { questions: [database] });
  const project = f.hive.projects.listProjects()[0]!;
  const ask = (action: "merge_pull_request" | "push_branch" | "open_pull_request", request: string) => {
    const asked = f.hive.questions.ask(f.brain.agent, { authorization: { action, request } });
    return f.hive.messageQueries.loadMessagesByIds([asked.id])[0]!;
  };
  const why = async (m: Message) => { await f.render(m); return f.host.querySelector(".authorization-why")?.textContent ?? null; };
  const none = ask("open_pull_request", "Open the importer pull request");
  f.hive.authorization.update(f.human, project.id, { expectedRevision: 0, rules: [
    { action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: false },
    { action: "push_branch", decision: "ask" }] });
  const allowed = ask("merge_pull_request", "Merge pull request 12"), asked = ask("push_branch", "Push the importer branch");
  f.hive.authorization.update(f.human, project.id, { expectedRevision: 1, rules: [] });
  assert.equal(await why(none), "No rule for pull requests");
  assert.equal(await why(allowed), `A rule allows this when CI is green; ${f.brain.agent.name} asked anyway`);
  assert.equal(await why(asked), "Rule: Ask first");
  assert.deepEqual(allowed.questionSet!.ruleState, { revision: 1, decision: "allow", requireCiGreen: true });
  // Inside the app the card names the project.
  const opened: Array<[string, RulePrefill | undefined]> = [];
  const g = await fixture(t, { authorization: { action: "merge_pull_request", request: "Merge 12" } }, opened);
  assert.equal(g.host.querySelector(".authorization-why")!.textContent, `No rule for merges in ${g.hive.projects.listProjects()[0]!.name}`);
});

test("a request under a Brain approves rule that Human decides says so, and offers Approve and always allow", async t => {
  const f = await fixture(t, async hive => {
    const project = hive.projects.listProjects()[0]!;
    hive.authorization.update(hive.identity.getAgent("human"), project.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "brain" }] });
    return { authorization: { action: "push_branch", request: "Push the importer branch" } };
  }, []);
  assert.deepEqual(f.read().questionSet!.ruleState, { revision: 1, decision: "brain" }, "recorded as the rule it is, not as allowing it");
  assert.equal(f.host.querySelector(".authorization-why")!.textContent, "Rule: Brain approves");
  await f.press("Approve and always allow in acme");
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: ["Approve"] }]);
  assert.deepEqual(f.hive.authorization.get(f.hive.projects.listProjects()[0]!.id).rules, [{ action: "push_branch", decision: "allow" }],
    "the Brain approves rule became Allowed");
});

test("Approve and always allow approves, then saves the rule; Undo puts the rules back, and running agents can be asked to reread", async t => {
  const opened: Array<[string, RulePrefill | undefined]> = [];
  const f = await fixture(t, { authorization: { action: "merge_pull_request", request: "Merge pull request 12 into main" } }, opened);
  const project = f.hive.projects.listProjects()[0]!;
  f.hive.authorization.update(f.human, project.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "allow" }] });
  await f.press(`Approve and always allow in ${project.name}`);
  assert.deepEqual(f.requests, [`POST /api/ui/questions/${f.asked.id}/answer`, `GET /api/ui/projects/${project.id}/authorization-rules`,
    `PUT /api/ui/projects/${project.id}/authorization-rules`], "the approval first, then the rule, by the project's id");
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: ["Approve"] }]);
  const saved = f.hive.authorization.get(project.id);
  assert.equal(saved.revision, 2, "saved against the revision it read");
  assert.deepEqual(saved.rules, [{ action: "merge_pull_request", decision: "allow", requireCiGreen: true, requireBrainAccepted: true },
    { action: "push_branch", decision: "allow" }], "a merge is allowed only when CI is green and the brain accepted; other rules stay");
  const notice = () => f.host.querySelector(".rule-notice")!;
  assert.match(notice().textContent!, new RegExp(`^Rule added in ${project.name}: merges allowed when CI is green and the brain accepted the result · Undo · Edit rules`));
  // The brain that asked runs on orders read before the change.
  assert.match(notice().querySelector(".reread-prompt")!.textContent!, /^1 running agent holds an older revision · Ask them to reread/);
  await f.press("Ask them to reread");
  assert.ok(notice().textContent!.includes(`Asked ${f.brain.agent.name} in #general to reread their orders.`));
  const reread = f.hive.messageQueries.getMessageById(String(listRows(f.hive, "messages", { where: { event_type: "action_required" } }).at(-1)!.id));
  assert.deepEqual(reread.recipientIds, [f.brain.agent.id]);
  assert.match(reread.body, /authorization rules of acme: they are now at revision 2\. Reread your standing orders/);

  await f.press("Edit rules");
  assert.deepEqual(opened, [[project.id, undefined]]);
  // The brain rereads: it now follows the rule that allows merges.
  f.hive.authorization.recordRead(f.hive.identity.getAgent(f.brain.agent.id), 2);
  await f.press("Undo");
  assert.deepEqual(f.hive.authorization.get(project.id).rules, [{ action: "push_branch", decision: "allow" }], "back as they were");
  assert.match(notice().textContent!, /^Rule removed: the rules in acme are back as they were/);
  // Undo is a change too: the brain still holds the rule Undo took back, so the offer comes again, for the new revision.
  assert.match(notice().querySelector(".reread-prompt")!.textContent!, /^1 running agent holds revision 2 · Ask them to reread/);
  await f.press("Ask them to reread");
  const again = f.hive.messageQueries.getMessageById(String(listRows(f.hive, "messages", { where: { event_type: "action_required" } }).at(-1)!.id));
  assert.notEqual(again.id, reread.id);
  assert.match(again.body, /they are now at revision 3\. Reread your standing orders/);
});

/** Routes the card's requests through `around`, which may change the hive before or after the server answers. */
function intercept(t: TestContext, around: (url: string, init: RequestInit | undefined, go: () => Promise<Response>) => Promise<Response>) {
  const routed = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => around(url, init, () => routed(url, init)));
}
const isRulesSave = (url: string, init?: RequestInit) => init?.method === "PUT" && url.endsWith("/authorization-rules");

test("a save that crossed another is retried only while the rule for its action is unchanged: a newer Ask first stands", async t => {
  const f = await fixture(t, { authorization: { action: "push_branch", request: "Push the importer branch" } }, []);
  const project = f.hive.projects.listProjects()[0]!;
  let crossed = false;
  intercept(t, (url, init, go) => {
    // Human sets pushes to Ask first in another window, between the shortcut's read and its save.
    if (isRulesSave(url, init) && !crossed) {
      crossed = true;
      f.hive.authorization.update(f.human, project.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "ask" }] });
    }
    return go();
  });
  await f.press("Approve and always allow in acme");
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: ["Approve"] }], "the approval went through");
  const rules = f.hive.authorization.get(project.id);
  assert.deepEqual([rules.revision, rules.rules], [1, [{ action: "push_branch", decision: "ask" }]], "the newer decision is not replaced");
  assert.match(f.host.querySelector(".rule-notice")!.textContent!, /^Approved, but no rule was added: the rule for pushes in acme changed while this one was saved, and the\s+newer decision stands \(pushes ask first\)/);
  assert.equal(f.button("Undo"), undefined, "nothing to undo");

  // A crossing change to another action is no reason to give up: the retry saves the rule beside it.
  const g = await fixture(t, { authorization: { action: "deploy_non_production", request: "Deploy to staging" } }, []);
  const other = g.hive.projects.listProjects()[0]!;
  let once = false;
  intercept(t, (url, init, go) => {
    if (isRulesSave(url, init) && !once) {
      once = true;
      g.hive.authorization.update(g.human, other.id, { expectedRevision: 0, rules: [{ action: "merge_pull_request", decision: "ask" }] });
    }
    return go();
  });
  await g.press("Approve and always allow in acme");
  assert.deepEqual(g.hive.authorization.get(other.id).rules, [{ action: "merge_pull_request", decision: "ask" },
    { action: "deploy_non_production", decision: "allow" }]);
  assert.match(g.host.querySelector(".rule-notice")!.textContent!, /^Rule added in acme: deploys allowed · Undo/);
});

test("a save whose answer was lost is checked against the rules: saved, not saved, or not known", async t => {
  // Committed, then the answer was lost: the rules say it was saved, so it is, with Undo.
  const f = await fixture(t, { authorization: { action: "merge_pull_request", request: "Merge pull request 12" } }, []);
  const project = f.hive.projects.listProjects()[0]!;
  intercept(t, async (url, init, go) => {
    const response = await go();
    if (isRulesSave(url, init)) throw new TypeError("Load failed");
    return response;
  });
  await f.press("Approve and always allow in acme");
  assert.equal(f.hive.authorization.get(project.id).revision, 1);
  assert.match(f.host.querySelector(".rule-notice")!.textContent!, /^Rule added in acme: merges allowed when CI is green and the brain accepted the result · Undo/);

  // A server error before anything was saved: the rules are still at the revision read, so it says it was not saved.
  const g = await fixture(t, { authorization: { action: "push_branch", request: "Push it" } }, []);
  intercept(t, (url, init, go) => isRulesSave(url, init) ? Promise.resolve(Response.json({ error: "Database is locked" }, { status: 500 })) : go());
  await g.press("Approve and always allow in acme");
  assert.equal(g.hive.authorization.get(g.hive.projects.listProjects()[0]!.id).revision, 0);
  assert.match(g.host.querySelector(".rule-notice")!.textContent!, /^Approved, but the rule was not saved · Database is locked/);

  // Lost, and another change came right after it: Hivemind cannot tell, and says so instead of claiming either.
  const h = await fixture(t, { authorization: { action: "open_pull_request", request: "Open the PR" } }, []);
  const third = h.hive.projects.listProjects()[0]!;
  intercept(t, async (url, init, go) => {
    const response = await go();
    if (!isRulesSave(url, init)) return response;
    h.hive.authorization.update(h.human, third.id, { expectedRevision: 1, rules: [] });
    throw new TypeError("Load failed");
  });
  await h.press("Approve and always allow in acme");
  assert.match(h.host.querySelector(".rule-notice")!.textContent!, /^Approved, but Hivemind could not confirm the rule was saved \(Load failed\): check the rules in acme/);
});

test("Approve and always allow keeps a rule that already allows the action, and Undo never overwrites a later change", async t => {
  const opened: Array<[string, RulePrefill | undefined]> = [];
  const f = await fixture(t, { authorization: { action: "push_branch", request: "Push the importer branch" } }, opened);
  const project = f.hive.projects.listProjects()[0]!;
  // Allowed after the request came: nothing to add.
  f.hive.authorization.update(f.human, project.id, { expectedRevision: 0, rules: [{ action: "push_branch", decision: "allow" }] });
  await f.press(`Approve and always allow in ${project.name}`);
  assert.equal(f.hive.authorization.get(project.id).revision, 1, "nothing saved");
  assert.match(f.host.querySelector(".rule-notice")!.textContent!, /^A rule already allows this in acme, so none was added/);

  const g = await fixture(t, { authorization: { action: "deploy_non_production", request: "Deploy to staging" } }, opened);
  const project2 = g.hive.projects.listProjects()[0]!;
  await g.press(`Approve and always allow in ${project2.name}`);
  g.hive.authorization.update(g.human, project2.id, { expectedRevision: 1, rules: [] });
  await g.press("Undo");
  assert.match(g.host.querySelector(".rule-notice [role=alert]")!.textContent!, /The rules changed since this rule was added, so nothing was undone/);
  assert.deepEqual(g.hive.authorization.get(project2.id).rules, [], "the later change stands");
});

test("for another action, Approve and add a rule approves, then opens the rules sheet with the request drafted as a rule", async t => {
  const opened: Array<[string, RulePrefill | undefined]> = [];
  const request = `Run the staging database migrations ${"x".repeat(300)}`;
  const f = await fixture(t, { authorization: { action: "other", request } }, opened);
  assert.equal(f.host.querySelector(".authorization-why"), null, "no catalog rule speaks for another action");
  assert.equal(f.button(`Approve and always allow in acme`), undefined);
  await f.press("Approve and add a rule…");
  assert.deepEqual(f.read().questionSet!.answers, [{ selected: ["Approve"] }]);
  const project = f.hive.projects.listProjects()[0]!;
  assert.deepEqual(opened, [[project.id, { rule: { action: "custom", decision: "allow", text: request.slice(0, 240).trim() }, cutFrom: request }]],
    "the request's words, cut to a custom rule's length, with the whole request so the sheet can show what was cut");
  // A request that fits a rule is drafted whole, with nothing to check.
  const g = await fixture(t, { authorization: { action: "other", request: "Run the staging database migrations" } }, opened);
  await g.press("Approve and add a rule…");
  assert.deepEqual(opened.at(-1), [g.hive.projects.listProjects()[0]!.id, { rule: { action: "custom", decision: "allow",
    text: "Run the staging database migrations" } }]);
});

test("a request refused as closed opens again on its card once a later revision shows it open (its task came back)", async t => {
  const request = (status: "open" | "closed"): Message => ({ id: "q1", seq: 7, channelId: "c", threadId: "t", authorId: "forge", authorName: "Forge",
    authorRole: "worker", body: "", kind: "chat", control: null, mentions: [], createdAt: 1, questionSet: { askerId: "forge", status,
      authorization: { action: "push_branch", request: "Push it" }, questions: [{ question: "Push to a branch other than the default branch: Push it",
        header: "Authorize", multiSelect: false, options: [{ label: "Approve", description: "Allow" }, { label: "Deny", description: "Do not" }] }] } });
  const sent: QuestionChoice[][] = [];
  let refuse = true;
  const submit = async (_id: string, answers: QuestionChoice[]) => {
    sent.push(answers);
    if (refuse) throw new ApiError(409, "Forge no longer works on this task: this authorization request is closed", { message: request("closed") });
    return { message: request("open") };
  };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  // In Needs you, what a card holds is kept by its message while the card leaves the view and comes back.
  const render = (m: Message | null) => act(async () => root.render(<StickyScope>{m && <QuestionCard m={m} submit={submit} />}</StickyScope>));
  const approve = () => Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Approve") as unknown as HTMLButtonElement | undefined;
  const loaded = request("open");
  await render(loaded);
  await act(async () => approve()!.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(approve(), undefined, "the refusal's closed state shows at once");
  assert.match(host.textContent!, /Forge can no longer receive an answer here/);
  // The message the card was refused on, rendered again, stays closed: the refusal is newer than it.
  await render(null);
  await render(loaded);
  assert.equal(approve(), undefined);
  // A later revision shows the request open again: the card takes it, without the old refusal.
  refuse = false;
  await render(request("open"));
  assert.ok(approve(), "the request can be decided again");
  assert.equal(host.querySelector("[role=alert]"), null, "the old refusal left with its state");
  await act(async () => approve()!.click());
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(sent.length, 2);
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

/** An unsent upload of `agent`, with its name as its bytes. */
const upload = (hive: Hive, agent: Agent, name: string, mime: string) =>
  hive.files.createFileFromBytes(agent, { name, mime, bytes: new TextEncoder().encode(name) });
/** The viewer open on document.body, if any: its file's name and its position in the set. */
const viewer = () => {
  const dialog = document.body.querySelector(".att-viewer");
  return dialog && [dialog.getAttribute("aria-label"), dialog.querySelector(".att-viewer-steps small")?.textContent ?? null];
};
const press = (label: string) => act(async () => (document.body.querySelector(`.att-viewer button[aria-label="${label}"]`) as unknown as HTMLButtonElement).click());

test("a set's files show under the question and in its options; a thumbnail opens the viewer, never the option, and the arrows cross the set", async t => {
  const files: Record<string, AttachmentMeta> = {};
  const f = await fixture(t, async (hive, brain) => {
    for (const [name, mime] of [["error.png", "image/png"], ["cards.png", "image/png"], ["spec.zip", "application/zip"], ["demo.mp4", "video/mp4"]])
      files[name] = await upload(hive, brain, name, mime);
    return { questions: [{ ...database, attachmentIds: [files["error.png"]!.id], options: [
      { ...database.options[0]!, attachmentIds: [files["cards.png"]!.id, files["spec.zip"]!.id] },
      { ...database.options[1]!, attachmentIds: [files["demo.mp4"]!.id] }] }] };
  });
  t.after(() => { for (const open of document.body.querySelectorAll(".att-viewer-layer")) open.remove(); });
  const strips = Array.from(f.host.querySelectorAll("ul.att-strip"));
  assert.deepEqual(strips.map(strip => strip.getAttribute("aria-label")), ["Files for Database", "Files for PostgreSQL", "Files for SQLite"]);
  // A thumbnail is a button named after its file; a file the viewer does not show is a chip that saves it.
  const thumbs = () => Array.from(f.host.querySelectorAll(".att-strip [role=button]")) as unknown as HTMLAnchorElement[];
  assert.deepEqual(thumbs().map(thumb => thumb.getAttribute("aria-label")), ["error.png", "cards.png", "demo.mp4"]);
  const chip = f.host.querySelector(".att-strip a.att-download")!;
  assert.deepEqual([chip.getAttribute("download"), chip.textContent], ["spec.zip", "spec.zip1 KBDownload"]);
  assert.equal(f.host.querySelector(".atts"), null, "the set's files show only on its card");
  // The option's control is named by its label and described by its description, not by the files beside them.
  const postgres = f.control("Database", "PostgreSQL");
  assert.deepEqual([postgres.getAttribute("aria-labelledby"), postgres.getAttribute("aria-describedby")]
    .map(ids => ids!.split(" ").map(id => document.getElementById(id)!.textContent).join(" ")), ["PostgreSQL", "Relational, already used by the team"]);
  assert.equal(f.control("Database", "SQLite").getAttribute("aria-labelledby") !== null, true);

  // A video shows its first frame and, once known, its length.
  const video = f.host.querySelector(".att-tile-video video") as unknown as HTMLVideoElement;
  assert.equal(video.getAttribute("src"), `/api/ui/files/${files["demo.mp4"]!.id}#t=0.1`);
  assert.equal(video.muted, true);
  Object.defineProperty(video, "duration", { value: 83.4, configurable: true });
  await act(async () => { video.dispatchEvent(new window.Event("loadedmetadata") as unknown as Event); });
  assert.equal(f.host.querySelector(".att-tile-video .att-tile-length")!.textContent, "1:23");

  // Opening a file chooses nothing. The arrows go through every file of the set the viewer shows, round.
  await act(async () => thumbs()[1]!.click());
  assert.deepEqual(f.checked("Database"), [], "the option holding the file stays unchosen");
  assert.deepEqual(viewer(), ["cards.png", "2 / 3"]);
  await press("Next file");
  assert.deepEqual(viewer(), ["demo.mp4", "3 / 3"]);
  await press("Next file");
  assert.deepEqual(viewer(), ["error.png", "1 / 3"]);
  await press("Previous file");
  assert.deepEqual(viewer(), ["demo.mp4", "3 / 3"]);
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
  assert.deepEqual(viewer(), ["cards.png", "2 / 3"]);
  assert.match(document.body.querySelector(".att-viewer [aria-live]")!.textContent!, /^cards\.png, file 2 of 3$/);
  await press("Close viewer");
  assert.equal(viewer(), null);
  // Space opens it as on any button.
  await act(async () => { thumbs()[0]!.dispatchEvent(new window.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }) as unknown as Event); });
  assert.deepEqual(viewer(), ["error.png", "1 / 3"]);
  await press("Close viewer");

  // Once answered the card is a summary (#454); Show options shows the set's files with its options, read-only, and the
  // files still open.
  await f.tick("Database", "SQLite");
  await f.submit();
  assert.equal(thumbs().length, 0, "the summary leaves the set's files to Show options");
  await f.press("Show options");
  assert.ok((Array.from(f.host.querySelectorAll("fieldset")) as unknown as HTMLFieldSetElement[]).every(item => item.disabled));
  await act(async () => thumbs()[1]!.click());
  assert.deepEqual(viewer(), ["cards.png", "2 / 3"]);
  await press("Close viewer");
  assert.deepEqual(Array.from(f.host.querySelectorAll(".question-option.chosen strong")).map(item => item.textContent), ["SQLite"]);
});

test("Human attaches files to the answer as in the composer: ten at most, uploaded once, shown on the answered card and in the thread", async t => {
  const f = await fixture(t, { questions: [database] });
  const picker = f.host.querySelector(".card-actions input[type=file]") as unknown as HTMLInputElement;
  const attach = () => Array.from(f.host.querySelectorAll(".card-actions button")).find(button => button.textContent === "Attach files") as unknown as HTMLButtonElement;
  const pick = (names: string[]) => act(async () => {
    Object.defineProperty(picker, "files", { configurable: true, value: names.map(name =>
      new File([`bytes of ${name}`], name, { type: name.endsWith(".png") ? "image/png" : "text/plain" })) });
    picker.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  const pending = () => Array.from(f.host.querySelectorAll(".pending-files li")).map(item => item.textContent);
  assert.equal(attach().disabled, false);
  await pick(Array.from({ length: 11 }, (_, index) => `note-${index}.txt`));
  assert.equal(pending().length, 10, "the eleventh file is left out");
  assert.equal(attach().disabled, true);
  while (pending().length > 1) {
    await act(async () => (f.host.querySelector(".pending-files li:last-child button") as unknown as HTMLButtonElement).click());
  }
  assert.equal(attach().disabled, false);
  await pick(["screen.png"]);
  assert.deepEqual(pending(), ["note-0.txt", "screen.png"]);

  // Uploads stream to disk: the card is busy for more than a tick.
  await f.tick("Database", "SQLite");
  await f.submit();
  for (let tries = 0; tries < 100 && f.submitButton()?.textContent === "Sending…"; tries++)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.deepEqual(f.requests, ["POST /api/ui/files", "POST /api/ui/files", `POST /api/ui/questions/${f.asked.id}/answer`]);

  // The answered card shows Human's files; the reply carries them, and the asking agent receives them.
  const set = f.read().questionSet!;
  assert.deepEqual(set.answerAttachments!.map(file => file.name), ["note-0.txt", "screen.png"]);
  assert.deepEqual(questionSetFiles(set).map(file => file.name), ["note-0.txt", "screen.png"]);
  assert.equal(f.host.querySelector(".pending-files"), null);
  assert.deepEqual(Array.from(f.host.querySelectorAll(".question-files [role=button]")).map(thumb => thumb.getAttribute("aria-label")),
    ["note-0.txt", "screen.png"]);
  const answer = f.hive.messageQueries.loadMessagesByIds([set.answerMessageId!])[0]!;
  const mail = await f.wait();
  assert.deepEqual(mail.mail![0]!.attachments!.map(file => file.name).sort(), ["note-0.txt", "screen.png"]);
  // In the thread, the answer's card shows the files as a strip, once.
  await f.render(answer);
  assert.equal(f.host.querySelector("ul.att-strip")!.getAttribute("aria-label"), "Files in the answer");
  assert.equal(f.host.querySelectorAll(".att-strip li").length, 2);
  assert.equal(f.host.querySelector(".atts"), null);
});

test("Human's files upload once per try of an answer, until removed, refused as unknown, too old, or sent", async t => {
  const uploads: string[] = [], sent: AnswerOptions[] = [];
  const outcomes: Array<Error | "ok"> = [];
  const set: Message = { id: "q1", seq: 7, channelId: "c", threadId: null, authorId: "atlas", authorName: "Atlas", authorRole: "brain",
    body: "Question for Human", kind: "chat", control: null, mentions: [], createdAt: 1,
    questionSet: { askerId: "atlas", status: "open", questions: [{ ...database, multiSelect: false }] } };
  const clock = { now: Date.now() };
  t.mock.method(Date, "now", () => clock.now);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  t.after(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<QuestionCard m={set}
    upload={async file => { uploads.push(file.name); return { id: `${file.name}#${uploads.length}` }; }}
    submit={async (_id, _answers, options) => {
      sent.push(options!);
      const outcome = outcomes.shift() ?? "ok";
      if (outcome !== "ok") throw outcome;
      return { message: set };
    }} />));
  const picker = host.querySelector("input[type=file]") as unknown as HTMLInputElement;
  const pick = (files: File[]) => act(async () => {
    Object.defineProperty(picker, "files", { configurable: true, value: files });
    picker.dispatchEvent(new window.Event("change", { bubbles: true }) as unknown as Event);
  });
  const send = async () => {
    await act(async () => { host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  };
  const pending = () => Array.from(host.querySelectorAll(".pending-files li")).map(item => item.textContent);
  const a = new File(["a"], "a.txt"), b = new File(["b"], "b.txt");
  await pick([a, b]);
  await act(async () => (host.querySelector("input[type=radio]") as unknown as HTMLInputElement).click());

  // A failed try keeps the files and their ids: the next one sends the same ids, and the card's channel.
  outcomes.push(new Error("Server is shutting down"), new Error("Server is shutting down"));
  await send();
  await send();
  assert.equal(host.querySelector("[role=alert]")!.textContent,
    "Server is shutting down. Your choices are kept: submit again once Hivemind Server is reachable.");
  assert.deepEqual(uploads, ["a.txt", "b.txt"], "each file uploaded once");
  assert.deepEqual(sent, [{ attachmentIds: ["a.txt#1", "b.txt#2"], channelId: "c" }, { attachmentIds: ["a.txt#1", "b.txt#2"], channelId: "c" }]);
  assert.deepEqual(pending(), ["a.txt", "b.txt"]);

  // A file removed and attached again is uploaded again: its old id left with it.
  await act(async () => (host.querySelector('button[aria-label="Remove a.txt"]') as unknown as HTMLButtonElement).click());
  await pick([a]);
  outcomes.push(new Error("Server is shutting down"));
  await send();
  assert.deepEqual([uploads, sent.at(-1)!.attachmentIds], [["a.txt", "b.txt", "a.txt"], ["b.txt#2", "a.txt#3"]]);
  // Past the time the hive keeps an unsent upload, both are uploaded again.
  clock.now += UPLOAD_REUSE_MS + 1;
  outcomes.push(new ApiError(404, "Attachment not found"));
  await send();
  assert.deepEqual(sent.at(-1)!.attachmentIds, ["b.txt#4", "a.txt#5"]);
  // A refusal for an unknown file drops every id: the next try uploads again.
  await send();
  assert.deepEqual(sent.at(-1)!.attachmentIds, ["b.txt#6", "a.txt#7"]);
  // Sent: the files are the answer's, and the card holds none any more.
  assert.equal(host.querySelector("[role=alert]"), null);
  assert.deepEqual(pending(), []);
  assert.equal(uploads.length, 7);
});

test("a card loaded before its task thread moved to another channel answers nothing there, and says so", async t => {
  let thread = { root: "", room: "" };
  const f = await fixture(t, async (hive, brain) => {
    const room = hive.channels.createChannel(brain, { name: "work", type: "private" });
    const root = hive.messages.postMessage(brain, { channel: room.id, body: "Pick a database" });
    thread = { root: root.id, room: room.id };
    return { questions: [database], channel: room.id, threadId: root.id };
  });
  const moved = f.hive.channels.createChannel(f.brain.agent, { name: "replacement", type: "private" });
  f.hive.messages.moveTaskThread(thread.root, thread.room, moved.id);
  await f.tick("Database", "SQLite");
  await f.submit();
  assert.equal(f.host.querySelector("[role=alert]")!.textContent, "This question set moved to another conversation: open it there to answer");
  assert.equal(f.read().questionSet!.status, "open", "nothing was answered");
  // Rendered where the set is now, the card answers.
  await f.render(f.read());
  await f.submit();
  assert.equal(f.read().questionSet!.status, "answered");
  assert.equal(f.hive.messageQueries.getMessageById(f.read().questionSet!.answerMessageId!).channelId, moved.id);
});

test("a media length reads as m:ss, or h:mm:ss from an hour", () => {
  assert.deepEqual([0, 9.6, 83.4, 3599, 3600, 7322].map(mediaLength), ["0:00", "0:10", "1:23", "59:59", "1:00:00", "2:02:02"]);
  assert.equal(mediaLength(Number.NaN), null);
  assert.equal(mediaLength(Number.POSITIVE_INFINITY), null, "a live stream has no length");
});

test("asking running agents to reread again after a lost answer sends one message", async t => {
  const f = await fixture(t, { authorization: { action: "push_branch", request: "Push the importer branch" } }, []);
  await f.press("Approve and always allow in acme");
  let lose = true;
  intercept(t, async (url, init, go) => {
    const response = await go();
    if (lose && url.endsWith("/authorization-rules/reread")) { lose = false; throw new TypeError("Load failed"); }
    return response;
  });
  await f.press("Ask them to reread");
  assert.match(f.host.querySelector(".reread-prompt [role=alert]")!.textContent!, /Could not ask them: Load failed/);
  await f.press("Ask them to reread");
  assert.ok(f.host.querySelector(".reread-prompt")!.textContent!.startsWith(`Asked ${f.brain.agent.name} in #general`));
  assert.equal(listRows(f.hive, "messages", { where: { event_type: "action_required" } }).length, 1, "one message");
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
  assert.match(waiting, />Approve<\/button>/, "Human may still decide it first");
  // Escalated: the decision is Human's, with the reason it came.
  const late = set({ status: "open", approver: { id: "b", name: "Atlas", escalated: { at: 2, reason: "timeout" } } });
  assert.match(late, /tone-chip warn">Needs your decision</);
  assert.match(late, /but it did not answer within 10 minutes: the decision is yours\./);
  const away = set({ status: "open", approver: { id: "b", name: "Atlas", escalated: { at: 2, reason: "offline" } } });
  assert.match(away, /but it was offline or could no longer read this conversation: the decision is yours\./);
  // Decided by the brain: the decision, who gave it and its reason, never as markup.
  const denied = set({ status: "answered", answers: [{ selected: ["Deny"] }], answeredAt: 3, answerMessageId: "d",
    approver: { id: "b", name: "Atlas", decided: { reason: "<b>CI</b> is red" } } });
  assert.match(denied, /tone-chip bad has-icon">.*?Denied</);
  assert.match(denied, /Decided by <bdi>Atlas<\/bdi>, the brain that assigned this task\. Reason: <bdi>&lt;b&gt;CI&lt;\/b&gt; is red<\/bdi>/);
  assert.doesNotMatch(denied, />Approve<\/button>/);
  // A brain's own request is left to another brain of the project (#542): the card says so, not that it assigned a task.
  const peer = { id: "v", name: "Vega", peer: true } as const;
  assert.match(set({ status: "open", approver: peer }), /The rules leave this to <bdi>Vega<\/bdi>, another brain of this project\. It comes to you/);
  assert.match(set({ status: "open", approver: { ...peer, escalated: { at: 2, reason: "offline" } } }),
    /The rules leave this to <bdi>Vega<\/bdi>, another brain of this project, but it was offline or could no longer read this conversation: the decision is yours\./);
  assert.match(set({ status: "answered", answers: [{ selected: ["Approve"] }], answeredAt: 3, answerMessageId: "d", approver: { ...peer, decided: {} } }),
    /Decided by <bdi>Vega<\/bdi>, another brain of this project\./);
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
  assert.match(byHuman, /tone-chip ok has-icon">.*?Approved</);
  assert.doesNotMatch(byHuman, /Decided by|The rules leave this/);
  // The brain's decision in the thread carries its reason.
  const answer = renderToStaticMarkup(<QuestionAnswerCard answer={{ questionId: "q", questionSeq: 1, answers: [{ header: "Authorize", selected: ["Deny"] }],
    authorization: { action: "push_branch", request: "Push the importer branch", decision: "denied", reason: "CI is red" } }} />);
  assert.match(answer, /tone-chip bad has-icon">.*?Denied</);
  assert.match(answer, /Reason: <bdi>CI is red<\/bdi>/);
});
