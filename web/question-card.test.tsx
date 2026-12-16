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
import type { Agent, AttachmentMeta, Message } from "../src/shared/types.ts";
import { mediaLength } from "./AttachmentStrip.tsx";
import { Msg } from "./Msg.tsx";
import { ApiError } from "./api.ts";
import { QuestionAnswerCard, QuestionCard, UPLOAD_REUSE_MS, draftChoice, draftReady, questionSetFiles, type AnswerOptions } from "./QuestionCard.tsx";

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
  input: AskHumanInput | ((hive: Hive, brain: Agent) => Promise<AskHumanInput>) = { questions: [database, scope] }) {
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

  // Once answered the card's controls are off, its files are not.
  await f.tick("Database", "SQLite");
  await f.submit();
  assert.ok((Array.from(f.host.querySelectorAll("fieldset")) as unknown as HTMLFieldSetElement[]).every(item => item.disabled));
  await act(async () => thumbs()[1]!.click());
  assert.deepEqual(viewer(), ["cards.png", "2 / 3"]);
  await press("Close viewer");
  assert.deepEqual(f.checked("Database"), ["SQLite"]);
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
  const answer = f.hive.messageQueries.loadMessagesByIds([set.answerMessageId!], f.human.id)[0]!;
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
  assert.equal(host.querySelector("[role=alert]")!.textContent, "Server is shutting down");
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
