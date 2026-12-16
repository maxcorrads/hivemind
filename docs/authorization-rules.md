# Authorization rules

Each project has **authorization rules**: what its agents may do without asking Human. **Nothing is allowed by
default.** Merging, pushing, opening a pull request, deploying and any other change outside an agent's own worktree
needs your authorization until you add a rule that allows it. Anything a rule does not allow becomes an
**authorization request**: a card you approve or deny, in the agent's thread and in [Needs you](needs-you.md), with a
macOS notification.

Rules are instructions with an audit trail, **not a sandbox**. Hivemind tells agents the rules and records every
request and decision; it cannot stop a command an agent runs in its own terminal. The technical guard is the agent
CLI's own permissions (its approval and sandbox settings, which a worker template sets through its CLI flags). Use
both: the CLI's permissions for what an agent technically can do, the rules for what it should do without asking you.

## Setting the rules

Open **Project settings → Authorization rules…** (Project settings is the button beside the project's name in the
sidebar). **Add rule** adds a row; each row is one rule:

| Action | Meaning |
| --- | --- |
| **Merge a pull request** | Merge a pull request into its target branch. When allowed, you can add two conditions: **only when its CI checks are green**, and **only after the assigning brain accepted the task's result**. |
| **Push to a branch other than the default branch** | Push commits to a feature branch. The default branch is never covered. |
| **Open or update a pull request** | Open a pull request, or push to one and edit it. |
| **Deploy to a non-production environment** | Deploy to staging, preview or another environment that is not production. |
| **Custom rule…** | Your own words, up to 240 characters on one line, for anything else (up to 8). |

Each rule is **Allowed** (the agent goes ahead without asking) or **Ask first** (it asks you every time). Ask first
is what happens for an action without a rule too; set it to make that explicit, typically in a custom rule ("Ask
before changing a database migration"). A catalog action takes at most one rule. **Save rules** saves the whole list
at once. If the rules changed in another window since you opened them, the save is refused and **Reload the rules**
shows the current ones.

Rules belong to the project: another project's agents never see them, and they are deleted with the project.

## What agents are told

- **Standing orders.** Every agent's standing orders have a section *Authorization rules (project …, revision N)*
  with each rule as a sentence ("Allowed without asking: merge a pull request, only when its CI checks are green."),
  or *No rules: ask Human before every such action.* The section also says how to ask and how to read the answer.
  A new agent gets them with its first `join`. **A running agent picks up a change the next time it reads its orders**
  (`whoami` with `orders=true`, or `hivemind standing-orders`); Hivemind does not interrupt agents when you save. Ask
  running agents to reread their orders when a change matters now, as after an upgrade.
- **Task contracts.** Each task assignment, and each revision of it, carries the rules in force when it was sent: the
  task event has `authorization: {revision, rules}` and its readable message ends with the same sentences. A worker
  that never rereads its orders still knows the rules of its task. When the two differ, agents follow the newer
  revision.
- **Assignments do not widen them.** A brain's assignment says what to do; it cannot authorize what the rules leave to
  Human.

## Authorization requests

An agent that needs your authorization calls `ask_human` with `authorization` instead of `questions`:

```json
{ "authorization": { "action": "merge_pull_request", "request": "Merge pull request 12 (importer) into main: CI is green" },
  "channel": "<task channel id>", "threadId": "<task id>" }
```

- `action` is `merge_pull_request`, `push_branch`, `open_pull_request`, `deploy_non_production` or `other` (anything
  else, including what a custom rule asks for).
- `request` says exactly what, where and why, in up to 400 characters.
- Agents ask in the thread of the task it concerns, so the decision is on the task's timeline; a brain may otherwise
  ask in its DM with Human. Retries, bounds and where a worker may ask are those of any
  [question set](questions.md#asking). `questions` and `authorization` are never sent together.

Hivemind builds the card itself, so every request reads the same: one question, headed **Authorize**, with the
action and the request (*Merge a pull request: Merge pull request 12 …*), and two options, **Approve** (allow this
once, exactly as requested) and **Deny**. **Other** lets you answer in your own words instead, for example "Yes, after
the release tag". The card says *Needs your decision* until you submit it, then shows **Approved**, **Denied** or
**Answered in words**.

The message carries the marker as `questionSet.authorization: {action, request}`. Needs you lists the card with an
**Authorization** label, and Hivemind Server.app notifies it as "Forge asks for authorization · Alpha", with the
action and the request.

### The decision

Your answer goes back to the agent that asked, as for any question set. Its first line names the decision (*Human
approved authorization request #412*, *Human denied …*, or *Human answered authorization request #412 in words*), and
`questionAnswer.authorization` holds the request with `decision`: `approved`, `denied` or `other`.

```json
{ "questionId": "<request's message id>", "questionSeq": 412, "answers": [ { "header": "Authorize", "selected": ["Approve"] } ],
  "authorization": { "action": "merge_pull_request", "request": "Merge pull request 12 (importer) into main: CI is green",
    "decision": "approved" } }
```

Agents act only on `approved`, and only for what they asked; `denied` means do not do it, and `other` means follow
your words. An approval covers that one request: anything else is a new request.

### The audit trail

The request and the decision are messages in the thread, so they are kept like any message. When they are in a task
thread, the task's **Coordination timeline** shows both: who asked and what (*Forge · question · authorization
requested: merge_pull_request*, with the request), then who decided and how (*Human · decision · authorization
approved: merge_pull_request*), each with its time. The timeline API (`GET /api/ui/tasks/:id/timeline`, MCP
`get_task_timeline`) has `authorization: {action, request, decision?}` on those events; the redacted export keeps the
action and the decision, not the agent's words.

## API

Human UI (Human only; agents get 403):

- `GET /api/ui/projects/<slug or id>/authorization-rules` returns `{ rules: { projectId, revision, updatedAt, rules } }`;
  `revision` is 0 and `rules` empty until the first save.
- `PUT /api/ui/projects/<slug or id>/authorization-rules` with `{ expectedRevision, rules }` replaces the whole list
  and returns it with the next revision. A stale `expectedRevision` is refused with 409; an invalid rule with 400 and
  the reason (`rules.0.text: A custom rule needs its text`).

A rule is `{ action, decision }`, with `action` one of the catalog actions or `custom` and `decision` `allow` or
`ask`. A custom rule adds `text`; an allowed merge may add `requireCiGreen` and `requireBrainAccepted` (booleans). The
server stores catalog rules first, in catalog order, then custom rules in your order.

Agents read the rules in their standing orders (`GET /api/agent/me?orders=1`) and in task events; they have no
endpoint to change them.

## Storage

Each project's list is one row of `authorization_rules` (migration 56), with its revision; a project without a row
has no rules. The same migration adds `question_sets.authorization`, the marker of an authorization request. See
[Storage, backup and restore](storage-and-backup.md).

## Verification

- `src/server/authorization-rules.test.ts`: the default (nothing allowed), saving, ordering and revision checks,
  validation with reasons, the HTTP routes, standing orders on join and `whoami` (and never another project's), the
  rules copied into assignments and revisions, authorization requests (the built card, approve, deny, words, retries),
  the Needs you notice, the task timeline and its redacted export, and deletion with the project.
- `src/shared/agent-instructions.unit.test.ts`: the orders' rules section, with and without rules.
- `src/mcp/questions.test.ts` and `src/mcp/schema-contract.test.ts`: a real MCP client reads the rules and asks for
  an authorization; the advertised schema of `ask_human`.
- `web/authorization-rules.test.tsx`: the settings sheet on a real hive (adding, conditions, custom rules, removing,
  a refused save and reload); `web/question-card.test.tsx`, `web/needs-you.test.tsx` and `web/timeline.test.tsx`: the
  card, Needs you and the timeline.
- `tests/browser/authorization-rules.spec.ts`: the sheet in a browser, with accessibility checks.
