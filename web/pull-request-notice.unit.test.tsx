import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { pullRequestBody, type PullRequestEvent } from "../src/shared/pull-requests.ts";
import type { Message } from "../src/shared/types.ts";
import { Msg } from "./Msg.tsx";

const event = (patch: Partial<PullRequestEvent> = {}): PullRequestEvent => ({ watchId: "w1", repo: "Alpha/atlas", number: 12,
  url: "https://github.com/Alpha/atlas/pull/12", kind: "checks_failed", head: "0123456",
  checks: { total: 3, failed: 1, failedNames: ["lint"] }, watching: true, ...patch });
const notice = (pullRequest?: PullRequestEvent): Message => ({ id: "m1", seq: 7, channelId: "c1", threadId: "t1", authorId: "human",
  authorName: "Human", authorRole: "human", body: pullRequest ? pullRequestBody(pullRequest) : "Forge has joined as a worker.",
  kind: "system", control: null, mentions: [], createdAt: Date.UTC(2026, 11, 16, 12), ...(pullRequest ? { pullRequest } : {}) });
const render = (message: Message) => renderToStaticMarkup(<Msg m={message} replies={0} status={null} />);

test("a watched pull request's report is a system line with an icon of its tone and a link to the pull request", () => {
  const html = render(notice(event()));
  assert.match(html, /^<article class="msg sys kind-system"/);
  assert.match(html, /<svg[^>]*class="[^"]*pr-icon tone-bad[^"]*"[^>]*aria-hidden="true"/);
  assert.match(html, /<span>Pull request Alpha\/atlas#12: checks failed \(1 of 3\) on 0123456: lint\.<\/span>/);
  assert.match(html, /<a class="pr-link" href="https:\/\/github.com\/Alpha\/atlas\/pull\/12" target="_blank" rel="noreferrer noopener" aria-label="Open pull request Alpha\/atlas#12">Open<\/a>/);
  assert.match(html, /<time /);

  const tones: Array<[Partial<PullRequestEvent>, string]> = [
    [{ kind: "checks_passed" }, "ok"], [{ kind: "conflict" }, "warn"], [{ kind: "merged", watching: false }, "ok"],
    [{ kind: "closed", watching: false }, "muted"], [{ kind: "unreadable", error: "gh is not logged in" }, "warn"],
    [{ kind: "refused", watching: false }, "warn"],
    [{ kind: "review", reviews: [{ author: "octocat", state: "APPROVED" }] }, "muted"],
    [{ kind: "review", reviews: [{ author: "octocat", state: "CHANGES_REQUESTED" }] }, "warn"],
  ];
  for (const [patch, tone] of tones) assert.match(render(notice(event(patch))), new RegExp(`pr-icon tone-${tone}`), patch.kind);
});

test("without a page from GitHub there is no link, and any other system line stays as it was", () => {
  assert.doesNotMatch(render(notice(event({ url: null }))), /<a /);
  assert.doesNotMatch(render(notice(event({ url: "javascript:alert(1)" }))), /<a /, "only an https page is linked");
  const plain = render(notice());
  assert.match(plain, /<p><span>Forge has joined as a worker\.<\/span><time /);
  assert.doesNotMatch(plain, /pr-icon|pr-link/);
});
