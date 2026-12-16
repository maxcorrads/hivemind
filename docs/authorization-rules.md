# Authorization rules

Each project has **authorization rules**: what its agents may do without asking Human, and what the brain that
assigned a task may approve in your place. **Nothing is allowed by default.** Merging, pushing, opening a pull
request, deploying and any other change outside an agent's own worktree needs your authorization until you add a rule
that allows it. Anything a rule does not allow becomes an **authorization request**: a card you approve or deny, in
the agent's thread and in [Needs you](needs-you.md), with a macOS notification. A rule can instead leave an action to
the brain: a worker's request then goes to the brain that assigned its task, which approves or denies it in the
task's thread, and comes to you only if that brain does not answer in time or is offline
([Brain approves](#brain-approves)).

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
| **Push to a branch other than the default branch** | Push commits to a feature branch, including the branch of a pull request. The default branch is never covered. |
| **Open or update a pull request** | Open a pull request, or edit one: its title, description, reviewers, labels, draft state. New commits on it are pushes, so the push rule applies to them as well. |
| **Deploy to a non-production environment** | Deploy to staging, preview or another environment that is not production. |
| **Custom rule…** | Your own words, up to 240 characters on one line, for anything else (up to 8). |

Each rule has one of three decisions:

| Decision | What the agent does |
| --- | --- |
| **Allowed** | Goes ahead without asking. |
| **Brain approves** | A worker asks the brain that assigned its task, which approves or denies in your place ([Brain approves](#brain-approves)). A brain's own requests still come to you. |
| **Ask me** | Asks you every time. This is what happens for an action without a rule too; set it to make that explicit, typically in a custom rule ("Ask before changing a database migration"). |

The merge rule's two conditions belong to **Allowed**: a merge the brain approves is the brain's to check. A catalog
action takes at most one rule. **Save rules** saves the whole list
at once. If the rules changed in another window since you opened them, the save is refused and **Reload the rules**
shows the current ones. The sheet saves to the project it was opened for: if that project is deleted meanwhile, the
save is refused even when a new project has taken its slug.

### When rules overlap

An action goes ahead without asking only when **every rule that covers it allows it**. If any rule that covers it is
Ask me, or a part of it has no rule that allows it, the agent asks you. Ask me always wins, and Brain approves wins
over Allowed:

- Pushing new commits to a pull request is both a push and an update of the pull request. With *Open or update a pull
  request* Allowed and *Push to a branch other than the default branch* Ask me (or missing), the agent may edit the
  pull request but asks you before pushing to it. With the push rule Brain approves, it asks the brain instead.
- A custom rule works the same way: "Ask before changing a database migration" (Ask me) makes a push that changes a
  migration an authorization request for you even when pushes are Allowed or Brain approves.

Rules belong to the project: another project's agents never see them, and they are deleted with the project.

## What agents are told

- **Standing orders.** Every agent's standing orders have a section *Authorization rules (project …, revision N)*
  with each rule as a sentence ("Allowed without asking: merge a pull request, only when its CI checks are green.",
  "Ask the assigning brain first: push to a branch other than the default branch.", "Ask Human first: deploy to a
  non-production environment."), or *No rules: ask Human before every such action.* The section also says how to ask,
  who decides and how to read the answer. A brain's orders also say how to decide the requests the rules leave to it.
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

An agent that needs an authorization calls `ask_human` with `authorization` instead of `questions`:

```json
{ "authorization": { "action": "merge_pull_request", "request": "Merge pull request 12 (importer) into main: CI is green" },
  "channel": "<task channel id>", "threadId": "<task id>" }
```

- `action` is `merge_pull_request`, `push_branch`, `open_pull_request`, `deploy_non_production` or `other` (anything
  else, including what a custom rule asks for).
- `approver`, optional, says who a worker's request is for when the action's own rule does not: `"brain"` when only a
  custom rule set to Brain approves covers it, `"human"` when a custom rule set to Ask me also covers it. With
  `"brain"`, `rule: {text, revision}` names that custom rule: its text as the orders give it, and the revision of the
  rules it was read in. Without `approver`, the action's own rule decides ([Brain approves](#brain-approves)).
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
it is refused, so nothing reaches an agent that no longer owns the work. A worker's request is also bound to the task
contract it was asked under: when the brain revises the task, even keeping the same worker, the contract is replaced
and the request closes the same way, so no decision applies to work the new contract may no longer ask for. The
worker asks again under the new contract. (A request asked before Hivemind recorded contract versions keeps the older
binding: it reopens should the task come back to its worker.)

Hivemind builds the card itself, so every request reads the same: one question, headed **Authorize**, with the
action and the request (*Merge a pull request: Merge pull request 12 …*), and two options, **Approve** (allow this
once, exactly as requested) and **Deny**. **Other** lets you answer in your own words instead, for example "Yes, after
the release tag". The card says *Needs your decision* until you submit it, then shows **Approved**, **Denied** or
**Answered in words**. A request the rules leave to a brain says *Waiting for Atlas* until that brain decides it or it
comes to you.

The message carries the marker as `questionSet.authorization: {action, request}`. Needs you lists the card with an
**Authorization** label, and Hivemind Server.app notifies it as "Forge asks for authorization · Alpha", with the
action and the request.

## Brain approves

For actions you want checked, but not necessarily by you, set the rule to **Brain approves**. Then:

- **Who decides.** A worker's request goes to the brain that assigned its task, when the worker asks in that task's
  thread and the action's own rule is Brain approves, or the worker passes `approver: "brain"` with `rule` naming the
  custom rule set to Brain approves that covers it:

  ```json
  { "authorization": { "action": "other", "request": "Rerun the importer's flaky CI job", "approver": "brain",
      "rule": { "text": "Rerun a flaky CI job", "revision": 4 } }, "channel": "<task channel id>", "threadId": "<task id>" }
  ```

  Everything else comes to you: a brain's own requests, a request outside a task a brain assigned, an action whose
  rule is Ask me or that no rule leaves to the brain, and a request with `approver: "human"`. `approver: "brain"` is
  refused, with the reason: when the action's own rule is Ask me (400); for a brain or a worker outside such a task
  (400); without `rule` when the action's own rule is not Brain approves (400: another custom rule set to Brain
  approves grants nothing by itself); when `rule.revision` is not the rules' current revision (409: the worker's
  orders are stale, it rereads them with `whoami` `orders=true` and asks again); and when no custom rule with that
  text is Brain approves in it (400: removed, or changed). The text matches as the card shows it, whatever its case
  and runs of spaces. Whether the named rule covers the request is the deciding brain's call, so the rule goes with
  the request. The rules read are the project's as they are when the worker asks.
- **Where it goes.** The request is a message in the task's thread addressed to that brain (it wakes the brain, not
  you), whose first line reads *Authorization request for Atlas, the brain that assigned this task*, followed, for a
  request under a custom rule, by *Under the custom rule set to Brain approves: "Rerun a flaky CI job"*. `ask_human`
  returns `approver`: the name of who decides it now, `Human` or the brain. The brain's compact `wait` carries
  `authorizationRequest: {action, request, rule?, contractVersion}` on that item: `rule` is the custom rule the worker
  named, `contractVersion` the task contract it asked under (the item's `rootId` is the task). The message's
  `questionSet` has the same `authorization` (with `rule`) and `contractVersion`. It shows in the thread, with its
  card (which shows the rule too), and not in Needs you.
- **The brain's decision.** The brain decides with the MCP tool `decide_authorization`:

  ```json
  { "questionId": "<request's message id>", "decision": "approve", "reason": "CI is green and the branch is the task's own" }
  ```

  `decision` is `approve` or `deny`; `reason` is optional, one line of visible text up to 400 characters. Only that
  brain decides (403 for anyone else), once: the same decision again returns the same answer with `duplicate: true`,
  another is refused (409). The decision is a reply in the thread from the brain, addressed to the worker, read like
  yours: *Atlas approved authorization request #412*, then the choice and `Reason: "…"`, with
  `questionAnswer.authorization.decision` and `reason`. The card shows *Decided by Atlas* with the reason. The brain's
  standing orders tell it to follow the project's rules and the task's contract, approve only what they plainly allow,
  exactly as requested, approve a request under a named custom rule only when that rule plainly covers it, and deny
  with a reason when unsure.
- **Escalation.** If the brain has not decided within **10 minutes**, or is offline (its session left Hivemind or
  has been silent for 10 minutes; or the brain was removed or archived), the request escalates to you: it appears in
  Needs you, with a macOS notification whose text starts *Atlas did not answer* or *Atlas is offline*, and the card
  says why it came to you. A request asked while the brain is offline comes to you at once, addressed to you and not
  to the brain (*Authorization request for Human (Atlas, the brain that assigned this task, is offline)*). The server
  sends a request to you as soon as its brain goes offline (it leaves Hivemind, or the presence sweep finds it
  silent), so a brain that comes back cannot decide it; it checks the deadline on its 15-second sweep and when it
  starts (for what passed its deadline while it was stopped), and at the brain's decision itself: a decision past the
  deadline is refused (409) and the request comes to you at that moment, even before the sweep. From then on only you
  decide it; the brain's attempt is refused (409) with the reason.
- **You can decide first.** While it waits for the brain, the card in the thread is yours to answer too; whoever
  decides first decides, and the other is refused.

A request the rules leave to a brain is bound to its task like any other: it closes when the task goes to another
worker, its contract is revised or it is cancelled or rejected, and a closed request never escalates.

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
time. Both name the request by its seq, so two alike requests in one task keep their own decisions. A request the
rules leave to a brain adds *· for Atlas*, and the time and reason it escalated to you; the brain's decision reads
*Atlas · decision · authorization approved: push_branch (request #413)*, with its reason.

The timeline API (`GET /api/ui/tasks/:id/timeline`, MCP `get_task_timeline`) has `authorization: {action, request,
rule?, approver?}` on the request (`rule`: the custom rule a worker named, shown under the request in the panel), and `authorization: {action, request, decision, questionId, questionSeq, other?, reason?}`
on the decision: `questionId` and `questionSeq` are the request's message, `other` your words, `reason` the brain's.
`approver` is `{name, escalated?: {at, reason}}`, with `reason` `timeout` or `offline`. The redacted export keeps the
action, the decision, `questionId`/`questionSeq` and, for a request the rules left to a brain, `approver` with only
its escalation; never the request, the custom rule, your words, the brain's reason or its name.

## API

Human UI (Human only; agents get 403):

- `GET /api/ui/projects/<slug or id>/authorization-rules` returns `{ rules: { projectId, revision, updatedAt, rules } }`;
  `revision` is 0 and `rules` empty until the first save.
- `PUT /api/ui/projects/<slug or id>/authorization-rules` with `{ expectedRevision, rules }` replaces the whole list
  and returns it with the next revision. A stale `expectedRevision` is refused with 409; an invalid rule with 400 and
  the reason (`rules.0.text: A custom rule needs its text`).

A rule is `{ action, decision }`, with `action` one of the catalog actions or `custom` and `decision` `allow`,
`brain` (Brain approves) or `ask` (Ask me). A custom rule adds `text`; an allowed merge may add `requireCiGreen` and
`requireBrainAccepted` (booleans). The server stores catalog rules first, in catalog order, then custom rules in your
order.

The settings sheet reads and saves by the project's id, so a draft cannot reach another project that later takes
the slug.

Agents read the rules in their standing orders (`GET /api/agent/me?orders=1`) and in task events; `POST
/api/agent/join` and `GET /api/agent/me` return `authorizationRevision`. They have no endpoint to change the rules.
The brain decides a request the rules leave to it with `POST /api/agent/questions/<request's message id>/decision`
and `{ decision, reason? }` (MCP `decide_authorization`, CLI `hivemind decide-authorization --id ID --decision
approve|deny [--reason TEXT]`); it answers `{ ok, questionId, questionSeq, decision, id, seq, duplicate? }`, where
`id` and `seq` are the decision's message.

## Storage

Each project's list is one row of `authorization_rules` (migration 56), with its revision; a project without a row
has no rules. The same migration adds `question_sets.authorization`, the marker of an authorization request.
Migration 58 adds `question_sets.approver_id` (the brain a request is left to), `escalated_at` and `escalation` (when
and why it went to you instead), `decision_reason` (the brain's reason) and `contract_version` (the task contract a
worker's request was asked under). A custom rule a worker named is kept in the request's marker
(`question_sets.authorization`). See
[Storage, backup and restore](storage-and-backup.md).

## Verification

- `src/server/authorization-rules.test.ts`: the default (nothing allowed), saving, ordering and revision checks,
  validation with reasons, the HTTP routes, standing orders on join and `whoami` (and never another project's), the
  revision a returning agent gets after a revocation (by session key and by name), the rules copied into assignments
  and revisions, the largest of them delivered whole in compact and full waits, authorization requests (the built
  card, approve, deny, words, retries), their binding to the task (who may ask where, closing on reassignment and
  cancellation), the Needs you notice, the task timeline (decisions linked to their request, Human's words) and its
  redacted export, and deletion with the project.
- `src/server/brain-approvals.test.ts`: Brain approves: routing (the action's own rule, `approver` with the named
  custom rule and for Human, an unrelated custom rule granting nothing, stale and removed rule references, Ask me
  winning, a brain's own requests, a worker outside a task), the brain's decision over HTTP (who may decide, once, a
  repeat, a reason, Human deciding first), what the worker receives, escalation after the timeout and when the brain
  is offline (at once, and later), the deadline at the decision itself (before the sweep, and after a restart), the
  server escalating as soon as the brain leaves (a brain that comes back is refused) and at start, Needs you and its
  notice, the task timeline and its redacted export, a reassigned task's request that never escalates, and a worker's
  request closed by a revision to the same worker.
- `src/shared/authorization.unit.test.ts`: visible-text checks on requests and custom rules, the reserved size of the
  largest rules, quoted contract text that cannot forge the rules section, and who decides a request (`approver`,
  rule references and their revision).
- `src/shared/agent-instructions.unit.test.ts`: the orders' rules section, with and without rules.
- `src/mcp/questions.test.ts` and `src/mcp/schema-contract.test.ts`: a real MCP client reads the rules and asks for
  an authorization; a worker's request goes to its brain, which decides it with `decide_authorization` (a field the
  tool does not take refuses the whole decision, recording nothing); the advertised schemas of `ask_human` and
  `decide_authorization`.
- `web/authorization-rules.test.tsx`: the settings sheet on a real hive (the three decisions, adding, conditions,
  custom rules, removing, a refused save and reload, a save after the project was deleted and its slug reused);
  `web/question-card.test.tsx`, `web/needs-you.test.tsx` and `web/timeline.test.tsx`: the card (the request isolated
  from its label, a closed request, waiting for a brain, escalated, decided by a brain with its reason), Needs you and
  the timeline (alike requests apart, Human's words, the brain a request is for, its reason and an escalation).
- `tests/browser/authorization-rules.spec.ts`: the sheet in a browser, with accessibility checks.
