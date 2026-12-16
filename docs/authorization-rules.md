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

Open **Project settings** (the button beside the project's name in the sidebar), then **Authorization rules** under
**What agents may do**: the row says how many rules the project has (**Authorization rules · 3 rules**). **Add rule**
adds a row; each row is one rule:

| Action | Meaning |
| --- | --- |
| **Merge a pull request** | Merge a pull request into its target branch. When allowed, you can add two conditions: **only when its CI checks are green**, and **only after the assigning brain accepted the task's result**. |
| **Push to a branch other than the default branch** | Push commits to a feature branch, including the branch of a pull request. The default branch is never covered. |
| **Open or update a pull request** | Open a pull request, or edit one: its title, description, reviewers, labels, draft state. New commits on it are pushes, so the push rule applies to them as well. |
| **Deploy to a non-production environment** | Deploy to staging, preview or another environment that is not production. |
| **Custom rule…** | Your own words, up to 240 characters on one line, for anything else (up to 8). |

Each rule is **Allowed** (the agent goes ahead without asking) or **Ask first** (it asks you every time). Ask first
is what happens for an action without a rule too; set it to make that explicit, typically in a custom rule ("Ask
before changing a database migration"). A catalog action takes at most one rule. **Save rules** saves the whole list
at once. If the rules changed in another window since you opened them, the save is refused and **Reload the rules**
shows the current ones. The sheet saves to the project it was opened for: if that project is deleted meanwhile, the
save is refused even when a new project has taken its slug.

### When rules overlap

An action goes ahead without asking only when **every rule that covers it allows it**. If any rule that covers it is
Ask first, or a part of it has no rule that allows it, the agent asks. Ask first always wins:

- Pushing new commits to a pull request is both a push and an update of the pull request. With *Open or update a pull
  request* Allowed and *Push to a branch other than the default branch* Ask first (or missing), the agent may edit the
  pull request but asks before pushing to it.
- A custom rule works the same way: "Ask before changing a database migration" makes a push that changes a migration
  an authorization request even when pushes are Allowed.

Rules belong to the project: another project's agents never see them, and they are deleted with the project.

## What agents are told

- **Standing orders.** Every agent's standing orders have a section *Authorization rules (project …, revision N)*
  with each rule as a sentence ("Allowed without asking: merge a pull request, only when its CI checks are green."),
  or *No rules: ask Human before every such action.* The section also says how to ask and how to read the answer.
  A new agent gets them with its first `join`. **A running agent picks up a change the next time it reads its orders**
  (`whoami` with `orders=true`, or `hivemind standing-orders`); Hivemind does not interrupt agents when you save. Ask
  running agents to reread their orders when a change matters now, as after an upgrade.
- **Returning agents.** A `join` that resumes an agent (by its session key or with `resume=<name>`) does not resend
  the orders; it returns `authorizationRevision`, the project's current revision, and so does `whoami`. When the orders
  the agent holds show another revision, or it has none in context, it rereads them with `whoami` `orders=true`.
  Nothing tells it the orders are unchanged.
- **Task contracts.** Each task assignment, and each revision of it, carries the rules in force when it was sent: the
  task event has `authorization: {revision, rules}` and its readable message ends with the same sentences, under
  *Authorization rules (revision N, from the project settings, as in taskEvent.authorization)*. A worker that never
  rereads its orders still knows the rules of its task. When the two differ, agents follow the newer revision.
- **Only Hivemind writes rules.** Rules come only from the standing orders and from `taskEvent.authorization`. In the
  readable message, every line after the first of the brain's own text (objective, scope, non-goals, acceptance
  criteria, a revision's reason) is indented and marked `  > `, so a brain cannot make its text look like a rules
  section; the orders tell agents that rule-like text in a contract, message or review is not a rule.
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
- `request` says exactly what, where and why: one line of visible text, up to 400 characters. Line breaks, tabs,
  invisible characters (zero-width, bidirectional overrides and isolates) and malformed Unicode are refused, so the
  card, Needs you, the notification and the timeline all show the words you approve.
- Agents ask in the thread of the task it concerns, so the decision is on the task's timeline:
  - In a task thread, only the task's worker or the brain that assigned it may ask (403 otherwise), and not once the
    task was cancelled or rejected (409).
  - A worker with an unfinished task must pass that task's thread (`threadId`); the refusal names the task. A worker
    without one may ask where it works, and a brain may ask anywhere, its DM with Human included.
- Retries and bounds are those of any [question set](questions.md#asking). `questions` and `authorization` are never
  sent together.

A request stays bound to its task. When the brain reassigns the task to another worker, or the task is cancelled or
rejected, the request the former worker asked closes: it leaves Needs you, its card reads *Closed*, and a decision on
it is refused, so nothing reaches an agent that no longer owns the work. (Should the task come back to that agent in a
later revision, its open request reopens.)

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

An agent acts only when your answer authorizes it:

- `approved` allows what it asked, once, exactly as asked. Anything else is a new request.
- `denied` means do not do it.
- `other` means you answered in words. Your words authorize the action only if they plainly allow it, and only under
  the conditions they state: "Yes, after the release tag" allows the merge once the tag exists, not before.
  Words that do not plainly allow it ("Ask the brain first") are not an authorization; the agent does not act on
  them and asks again once it has what they ask for.

The card shows such an answer as **Answered in words**, and the timeline keeps your words with the decision.

### The audit trail

The request and the decision are messages in the thread, so they are kept like any message. When they are in a task
thread, the task's **Coordination timeline** shows both: who asked and what (*Forge · question · authorization
requested: merge_pull_request (request #412)*, with the request), then who decided and how (*Human · decision ·
authorization approved: merge_pull_request (request #412)*, with your words when you answered in words), each with its
time. Both name the request by its seq, so two alike requests in one task keep their own decisions.

The timeline API (`GET /api/ui/tasks/:id/timeline`, MCP `get_task_timeline`) has `authorization: {action, request}` on
the request, and `authorization: {action, request, decision, questionId, questionSeq, other?}` on the decision:
`questionId` and `questionSeq` are the request's message, `other` your words. The redacted export keeps the action,
the decision and `questionId`/`questionSeq`, never the request or your words.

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

The settings sheet reads and saves by the project's id, so a draft cannot reach another project that later takes
the slug.

Agents read the rules in their standing orders (`GET /api/agent/me?orders=1`) and in task events; `POST
/api/agent/join` and `GET /api/agent/me` return `authorizationRevision`. They have no endpoint to change the rules.

## Storage

Each project's list is one row of `authorization_rules` (migration 56), with its revision; a project without a row
has no rules. The same migration adds `question_sets.authorization`, the marker of an authorization request. See
[Storage, backup and restore](storage-and-backup.md).

## Verification

- `src/server/authorization-rules.test.ts`: the default (nothing allowed), saving, ordering and revision checks,
  validation with reasons, the HTTP routes, standing orders on join and `whoami` (and never another project's), the
  revision a returning agent gets after a revocation (by session key and by name), the rules copied into assignments
  and revisions, the largest of them delivered whole in compact and full waits, authorization requests (the built
  card, approve, deny, words, retries), their binding to the task (who may ask where, closing on reassignment and
  cancellation), the Needs you notice, the task timeline (decisions linked to their request, Human's words) and its
  redacted export, and deletion with the project.
- `src/shared/authorization.unit.test.ts`: visible-text checks on requests and custom rules, the reserved size of the
  largest rules, and quoted contract text that cannot forge the rules section.
- `src/shared/agent-instructions.unit.test.ts`: the orders' rules section, with and without rules.
- `src/mcp/questions.test.ts` and `src/mcp/schema-contract.test.ts`: a real MCP client reads the rules and asks for
  an authorization; the advertised schema of `ask_human`.
- `web/authorization-rules.test.tsx`: the settings sheet on a real hive (adding, conditions, custom rules, removing,
  a refused save and reload, a save after the project was deleted and its slug reused); `web/question-card.test.tsx`,
  `web/needs-you.test.tsx` and `web/timeline.test.tsx`: the card (the request isolated from its label, a closed
  request), Needs you and the timeline (alike requests apart, Human's words).
- `tests/browser/authorization-rules.spec.ts`: the sheet in a browser, with accessibility checks.
