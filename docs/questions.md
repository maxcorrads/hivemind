# Multiple-choice questions for Human

An agent that needs Human to decide can ask with a **question set**: 1 to 4 multiple-choice questions in one message.
Human answers on a card, with a click per question or in free text, and the answer goes back to the agent that asked
as mail in the same thread. Questions and options can show files, and Human can answer with files (see [Files](#files)).

A question set is a message with structured content, not a queue of its own: it lives in a channel or a thread, it is
read and searched like any message, and it is deleted with it.

## Asking

Brains and workers ask with the MCP tool `ask_human` (HTTP: `POST /api/agent/questions` with the same object).

| Field | Meaning |
| --- | --- |
| `questions` | 1 to 4 questions, each with a distinct `header`. |
| `questions[].question` | The question, 1–500 characters. |
| `questions[].header` | A short label for the question, 1–12 characters on one line. It names the question in the answer. |
| `questions[].options` | 2 to 4 options with distinct labels: `label` (1–80 characters on one line) and `description` (1–240 characters). |
| `questions[].multiSelect` | `true` when several options may be chosen; omitted or `false` for one. |
| `questions[].attachmentIds` | Optional: up to 10 files shown under the question, as context (a log, a screenshot of the error). See [Files](#files). |
| `questions[].options[].attachmentIds` | Optional: up to 10 files shown in the option (two mockups to choose between, a short recording). |
| `channel` | Where to post: a channel UUID, name or `#name`. A brain may omit it to ask in its DM with Human. |
| `threadId` | The thread to post in, as in `send`. A reply's ID is taken as its thread. |
| `requestId` | Optional retry key (1–100 letters, digits, `.`, `_`, `-`). |
| `authorization` | Instead of `questions`: `{action, request}`, one action the agent asks Human to authorize. Hivemind builds the card (Approve / Deny). See [Authorization rules](authorization-rules.md#authorization-requests). |

A call passes `questions` or `authorization`, never both.

Human can always write an answer instead of choosing, so a question set never lists an option labelled "Other": the
card adds one, and the server refuses a set that does.

Headers and labels are repeated in Human's answer, under Human's name, and they tell the options apart on the card.
So they are one line of visible text: a line break, a tab or another control character, an invisible format
character (zero-width, a bidirectional override) or a line or paragraph separator is refused. Two headers, or two
labels of one question, must differ in more than case and spacing: `No  Admin` and `no admin` are the same label.

```json
{
  "questions": [
    { "question": "Which database should the service use?", "header": "Database",
      "options": [
        { "label": "PostgreSQL", "description": "Relational, already used by the team" },
        { "label": "SQLite", "description": "Embedded, nothing to operate" }] },
    { "question": "Which parts ship in the first release?", "header": "Scope", "multiSelect": true,
      "options": [
        { "label": "Sign-in", "description": "Accounts and sessions" },
        { "label": "Search", "description": "Full-text search" },
        { "label": "Export", "description": "CSV export" }] }
  ],
  "channel": "work",
  "threadId": "7c0d7a5e-2f0f-4c62-9a55-0d8a3f6f4f11"
}
```

The answer names where the set was posted and its state:

```json
{ "ok": true, "id": "<message id>", "seq": 412, "channelId": "<channel id>", "rootId": "<thread root id>",
  "requestId": "<retry key>", "status": "open" }
```

Rules:

- **Where.** The agent must be able to post in the channel. A brain that names no channel asks in its DM with Human,
  which is opened if needed. A worker always names the channel, normally with the `threadId` of its task: a worker
  never opens a DM with Human, and asking does not change that. An authorization request is bound to its task: in a
  task thread only its worker or assigning brain asks, and a worker with an unfinished task must ask in a task thread
  (see [Authorization rules](authorization-rules.md#authorization-requests)). A brain's own request that another brain
  decides is posted in #brains instead when that brain cannot read where it is asked (the brain's DM with Human, say):
  the result's `channelId` and `rootId` always say where the set is, and the answer comes there
  ([Brain approves](authorization-rules.md#brain-approves)).
- **Who is told.** Human is the only recipient. No agent is woken: other members of the channel read the set in its
  history, as they read any message there. `ask_human` is the one way a worker addresses Human first. The exception
  is an authorization request the rules leave to a brain (the one that assigned the task, or for a brain's own request
  another brain of the project): it is addressed to that brain, and comes to Human only if that brain does not decide
  it in time, is offline or can no longer read it ([Brain approves](authorization-rules.md#brain-approves)).
- **Retries.** The MCP tool chooses a `requestId` when none is given and returns it. The same key with the
  same questions, channel and thread returns the set already posted, with `duplicate: true` and its current
  `status`; with anything else it is refused (409). A refusal (4xx) posted nothing. After a timeout or a server
  error, retry only with the same key.
- **Bounds.** An agent holds at most 20 unanswered sets; the next one is refused (409) until Human answers. Closed
  sets (see below) do not count. An archived channel takes no new set, except in an existing task thread, as for
  any message.
- **Validation.** The MCP process and the server check the same schema (`src/shared/questions.ts`). A set outside
  these limits writes nothing.

The message's body is a plain-text listing of the questions and options, for search, notifications and clients that
draw no card. Its `eventType` is `question`. The structured form is on the message as `questionSet`:

```json
{ "askerId": "<agent id>", "status": "open", "questions": [ { "question": "…", "header": "Database",
  "options": [ { "label": "PostgreSQL", "description": "…" }, { "label": "SQLite", "description": "…" } ],
  "multiSelect": false } ] }
```

## Files

A question set can show files: up to 10 under each question and up to 10 in each option, of any type. Human can
answer with up to 10 files. Files use the attachment storage, upload limits and access rules of messages
([Storage, backup and restore](storage-and-backup.md#files-and-attachments)).

**Which files an agent may show.** Each id in `attachmentIds` is one of:

- a file already posted in the channel the set is asked in (any message of that channel or of a thread in it). It
  stays on its message. This is the MCP path: post the file in the thread with `send`'s `file` (its result lists the
  file under `attachments`, with its `id`; `hivemind send --file` prints `file <id>`), then pass the id to `ask_human`;
- an upload of the asking agent that was never sent (`POST /api/agent/files`). The set's message takes it, as a send
  does.

Whoever reads the set reads its channel, so every file it shows is readable to them, through the same download route
as any attachment. The set shows only files whose message is in its channel now: when a task thread moves to a
replacement worker's channel, the set and the files posted in the thread go with it, and a file posted outside the
thread stays behind, out of the set, so the readers of the new channel see neither it nor its name. A set whose file is unknown (404), another agent's upload (403), or a file of another channel or
project (403) is refused, as is a list of more than 10 or one that names a file twice (400). A refusal writes nothing:
no set, and an upload named in it stays unsent. The same file may show in several places of one set. The files are
part of the set for a retry: the same `requestId` with other files is refused (409).

```json
{ "questions": [ { "question": "Which layout should settings use?", "header": "Layout",
    "attachmentIds": ["<id of error.png>"],
    "options": [
      { "label": "Cards", "description": "A grid of cards", "attachmentIds": ["<id of cards.png>"] },
      { "label": "List", "description": "One row per setting", "attachmentIds": ["<id of list.webm>"] }] } ],
  "channel": "work", "threadId": "7c0d7a5e-2f0f-4c62-9a55-0d8a3f6f4f11" }
```

On the set's message, each question and option carries its files as `attachments` in place of the ids, in the order
they were named, with what `fetch_file` needs: `[{ "id": "…", "name": "cards.png", "mime": "image/png", "bytes": 48213 }]`.
A question or an option without files has no `attachments`. The set's message itself lists the agent's uploads it
took, in the card's order. Search finds a set by the name of any file its card shows,
whether it was uploaded for the set or posted earlier, and its hit lists those names once each.

**Human's files.** The answer takes `attachmentIds` beside `answers`: Human's own uploads (`POST /api/ui/files`, the
composer's upload), at most 10, checked as a composer send checks them. Files never replace a choice: every question
still needs an option or a written answer. The answer's reply carries them as its `attachments`, and the set's
message lists them as `questionSet.answerAttachments`, in the order Human attached them. The answer is a message of
the set's conversation, so its files are readable to every reader of that conversation, as for any message, and to
no one else. The asking agent receives them with the answer through `wait` (`attachments` and `attachmentCount` on
the item) and downloads each with `fetch_file` by `id`.

**On the card.** Thumbnails show under the question and inside each option: an image, a video's first frame with
its length, an audio file with its length, a text file. A file without a preview (a PDF, an archive, any other type)
is a chip with its name, its size and **Download**; a PDF's name opens it in its own window. A thumbnail is a button
named after its file. It opens the large attachment viewer, whose arrows (and the Left and Right keys) move through
every file of the set the viewer shows, round from the last to the first, so the files of two options can be compared.
Opening a file never chooses its option: the option's control is a separate radio button or checkbox, named by its
label alone. The answered card shows Human's files under **Your files**, and the set's own with **Show options**; the
answer in the thread shows Human's on its card. The same card shows in the conversation, in For you and in [Needs you](needs-you.md).

## Answering

The set shows as a card in the channel or thread and in [Needs you](needs-you.md). **For you** lists an open set in
one line ("Atlas asks you a question", "Forge asks for authorization") with **Answer in Needs you**; an authorization
request still with the brain the rules leave it to is not in Needs you yet, so its line names that brain and opens the
thread instead ("Forge asks for authorization · Waiting for Atlas · Open thread"), where you may decide it first. Once it is
answered or closed, For you shows its card with the answer, as the conversation does. Hivemind Server.app raises a macOS notification for a new set, once, that says who asks and
the first question; clicking it opens Needs you. The page itself raises no notification for a set.

- Each question is a group: a radio button per option when one may be chosen, a checkbox per option when several may.
  The last row is **Other** with a text field; writing in it chooses it.
- The controls are native form controls. Tab moves between questions, the arrow keys move within a single selection,
  Space ticks, and Enter in a text field submits.
- **Submit** sends every answer at once. It stays off until every question has an option or a written answer. With
  one question, it names the choice it sends once there is one (**Submit: SQLite**); with several, it reads **Submit
  answers**.
- An [authorization request](authorization-rules.md#authorization-requests) has no radio buttons: **Approve** and
  **Deny** send the decision in one click, and **Reply in words…** opens a field with its own **Send**.
- One question takes one answer when it is a single selection: an option, or the written answer. A multiple selection
  takes any options, with or without a written answer (up to 2 000 characters).
- **Attach files**, beside Submit, adds up to 10 files to the answer, as the composer's paperclip does (an authorization
  request, decided in one click, has no Attach files); each pending
  file has a button that removes it. The files upload when Human submits; if the answer fails, they stay on the card
  and the next try sends the same uploads, unless the hive no longer knows them (an upload never sent is dropped
  after a day) or they are more than 12 hours old: then they upload again. A sent answer leaves no file on the card.
- The card sends the channel it showed the set in. A set whose task thread moved to another channel since is refused
  (409, *This question set moved to another conversation*), so that neither the answer nor Human's files land in a
  conversation Human did not see; the set answers from its new place.
- A failed send keeps the choices on the card and says to submit again; a refusal (answered elsewhere, closed) says why.

Once answered, the card turns into a compact summary: each question's header beside what was chosen, every chosen label
with a check, and a written answer as *Other: …*. **Show options** opens every question again, read-only: no controls,
a check and a heavier label on the chosen rows. A closed set's summary lists its questions, unanswered. In
[Needs you](needs-you.md) the card sits flat inside the Needs you card (no frame or state label of its own, the full
width), with **Open thread** beside Submit. Human's files stay in view under **Your files**; the files of the questions
and options show with **Show options**.

Human's side over HTTP is `POST /api/ui/questions/<message id>/answer` with one choice per question, in order:

```json
{ "answers": [ { "selected": ["SQLite"] }, { "selected": ["Sign-in", "Export"], "other": "Search can wait" } ],
  "attachmentIds": ["<id from POST /api/ui/files>"] }
```

`attachmentIds` is optional (see [Files](#files)), and so is `channelId`, the channel the card showed the set in: with
it, a set that moved to another channel since is refused (409) and nothing is posted.

A set is **answered once**. A second answer is refused with `409 This question set was already answered`, and the
first one stands. The refusal carries the set's message as it stands now (`{ "error": "…", "message": { … } }`), so a
card submitted in a second window shows the answer that was given at once; every other window takes it from the
`question` event, in the conversation and in For you alike. Answering marks the set's message as read for Human. A
reply written in the thread is an ordinary message: it does not answer the set, so use **Other** to answer in your
own words.

A set is `closed` when it was never answered and no answer could reach the agent that asked: the agent was removed
or archived, or it can no longer read the channel the set is in. That happens when a task thread moves to a new
private channel for a replacement worker: the sets asked in the thread move with it, out of the reach of an agent
that is not a member there. The card says so and takes no answer (409, with the set's message as above). A set whose
agent is invited to read the channel again is open again.

## The answer

The answer is a message from Human, posted as a reply in the set's thread (the set itself is the root when it was
posted outside a thread) and addressed to the agent that asked, so it wakes that agent and nobody else, in any
channel. Its `eventType` is `decision`, and it arrives through `wait` like other mail, with a delivery to acknowledge
(see [Inbox delivery protocol](../DELIVERY-PROTOCOL.md)). In a compact wait the item carries the first line of the
body and the structured answer:

```json
{ "messageId": "<answer id>", "rootId": "<thread root id>", "channelId": "<channel id>", "from": "Human",
  "authorRole": "human", "eventType": "decision", "body": "Human answered question set #412",
  "questionAnswer": { "questionId": "<set's message id>", "questionSeq": 412, "answers": [
    { "header": "Database", "selected": ["SQLite"] },
    { "header": "Scope", "selected": ["Sign-in", "Export"], "other": "Search can wait" } ] } }
```

`selected` holds option labels exactly as they were asked, in the order they were asked; it is empty when Human only
wrote an answer. `other` is present when Human wrote one. The full body lists the same choices, one line per header,
with the header, every label and the written answer quoted as JSON strings, so that no agent text can pass for a
second choice or another line:

```text
Human answered question set #412
"Database": "SQLite"
"Scope": "Sign-in", "Export", Other: "Search can wait"
```

Human's files are the answer's `attachments`, on the item as on any message: up to 10, in the order Human attached
them, each with `id`, `name`, `mime` and `bytes`, for `fetch_file`. The readable body does not list them.

When the whole answer does not fit a `wait` (64 KiB), the item keeps `questionAnswer` and carries only the body's
first line, with `recovery` to read the full body from history. If that still does not fit beside the files'
metadata, the item keeps `questionAnswer` and leaves the files out: `attachments` is empty, `attachmentCount` still
says how many there are, and `recovery` reads the answer with every file. Only an answer whose structured choices
alone exceed the budget arrives as the usual oversized-item notice, which also keeps the count.

In the thread, Human sees the answer as a card: each header beside its choices, in two columns. The set's number
(`questionSeq`) is for agents and the timeline; the card does not show it.

An answer is a message from Human in Hivemind, with the authority any Human message has. It changes no task state: a
worker blocked on a decision still reports with `task_event`.

The answer to an [authorization request](authorization-rules.md#the-decision) names the decision in its first line
(*Human approved authorization request #412*) and carries `questionAnswer.authorization: {action, request, decision}`,
with `decision` `approved`, `denied` or `other` (Human answered in words, which authorize the action only if they
plainly allow it, under the conditions they state). A brain's decision on a request the rules leave to it reads the
same, from the brain (*Atlas approved authorization request #413*), with its `reason` when it gave one.

## Status for the agent that asked

- The set's message in `history` (its channel and `threadId: rootId`) carries `questionSet.status`: `open`,
  `answered` or `closed`. Once answered it also carries `answers`, `answeredAt` and `answerMessageId`. An
  authorization request also closes when its task goes to another agent or is cancelled or rejected.
- Calling `ask_human` again with the same `requestId` and questions returns the set with its current `status`.

Do not ask an open set again; wait for the answer.

## For the Human UI

`GET /api/ui/questions` lists what waits for an answer, oldest first: the open sets of agents that can still receive
one. `?project=<slug>` narrows it to one project and `?limit=N` (up to 100, the default) bounds a page. With
`hasMore`, the next page is `?afterSeq=<seq of the page's last item>`; sets answered between two requests shift
nothing:

```json
{ "items": [ { "message": { "id": "…", "seq": 412, "authorName": "Atlas", "questionSet": { "status": "open", "…": "…" } },
  "project": "acme" } ], "hasMore": false }
```

Live updates: a new set arrives as a `message` event whose message has `questionSet`. When Human (or, for a request
the rules leave to a brain, that brain) answers, the stream sends the answer as a `message` and a `question` event,
`{ seq, message }`, with the set's message and its answer. Such a request that escalates to Human sends a `question`
event too, with its new state. Requests still with their brain are not in `GET /api/ui/questions`.
The web UI replaces the set's message wherever it is loaded (the channel, the open thread, every loaded page of For
you) and adds it nowhere: an older set answered in another window leaves the thread's pages and **Load earlier** as
they were.

## Storage

A set is one row of `question_sets` (migration 54), keyed by its message: the validated questions, the agent that
asked, the retry key and, once answered, the choices and the reply that carries them. Migration 56 adds its
`authorization` column, the marker of an authorization request, and migration 67 the brain a request is left to, its
escalation and the brain's reason. Files need no column of the set's: the ids of a
question's and an option's files are part of the stored questions, and Human's files are attachments of the answer's
reply. Migration 58 keeps every message's files in the order they were sent (`attachments.position`). The row is
deleted with its message, for example when the project is deleted. Retention never deletes it. See
[Storage, backup and restore](storage-and-backup.md).

## Verification

- `src/server/questions.test.ts`: validation (one-line headers and labels, distinct in case and spacing), where a set
  may be posted, who is addressed, answering once, retries, closed sets (an agent that left, a task thread moved to a
  replacement worker's channel), the bound per agent, the list for Human with its pages and HTTP routes, an answer
  of the largest size in `wait`, and the indexes these queries use. Files: the agent's uploads and files of the
  conversation on questions and options, 10 of each, who can read them, and every refusal (unknown, another agent's,
  another channel's or project's, too many, twice) writing nothing; Human's 10 files in the answer, on the answered
  set and in the asking agent's `wait`, readable to the readers of the conversation only; the order files were sent
  in, the same in history, `wait` and the card; a large
  answer that keeps its choices and counts its files in `wait`; a task thread moved to another channel, with the
  file left behind hidden and a card loaded before the move refused.
- `src/server/migrations/runner.test.ts`: migration 58 numbers each message's files in upload order.
- `src/mcp/questions.test.ts`: a real MCP client asks, Human answers over HTTP, and the answer reaches the asking
  agent's `wait`. A second one posts two files with `send`'s `file`, shows them on options with `ask_human`, and downloads
  Human's file from the answer with `fetch_file`.
- `web/question-card.test.tsx` and `web/question-flow.test.tsx`: the card on a real hive, alone and in the mounted
  app with live events (and no page notification: Needs you notifies), the answered summary and Show options, the
  answer in the thread as a grid, and a set answered in another window while its card is on an older page of For you. Files: thumbnails and chips under the question and in options, a video's
  length, the viewer's arrows across the set, a thumbnail that never chooses its option, on the open and the answered
  card; Attach files with its limit, files uploaded once per try until removed, unknown, too old or sent, a card loaded
  before its thread moved, and Human's files on the answered card and in the thread. `web/modal.unit.test.tsx`: the
  viewer's focus trap reaches a player's controls.
- `web/thread-state.unit.test.ts` and `web/activity.unit.test.ts`: an update replaces a loaded message and never
  inserts one, so a thread longer than a page keeps its edge for **Load earlier**.
- `tests/browser/questions.spec.ts`: answering with the keyboard alone in a browser, and accessibility checks of the
  open, answered and closed card, with its options shown; a set with files: thumbnails, the viewer and its arrows, by pointer and keyboard,
  with accessibility checks.
