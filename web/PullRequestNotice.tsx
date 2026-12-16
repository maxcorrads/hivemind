import { Ban, CircleCheck, CircleExclamationPoint, CircleX, GitMerge, GitPullRequestArrow, GitPullRequestClosed, MessageSquareText, type LucideIcon } from "lucide-react";
import type { PullRequestEvent } from "../src/shared/pull-requests.ts";

type Tone = "ok" | "bad" | "warn" | "muted";

/** How each kind of report looks: failures and conflicts stand out, news stays quiet. */
function look(event: PullRequestEvent): { icon: LucideIcon; tone: Tone } {
  switch (event.kind) {
    case "checks_passed": return { icon: CircleCheck, tone: "ok" };
    case "checks_failed": return { icon: CircleX, tone: "bad" };
    case "conflict": return { icon: GitPullRequestArrow, tone: "warn" };
    case "review": return { icon: MessageSquareText,
      tone: event.reviews?.some(review => review.state === "CHANGES_REQUESTED") ? "warn" : "muted" };
    case "merged": return { icon: GitMerge, tone: "ok" };
    case "closed": return { icon: GitPullRequestClosed, tone: "muted" };
    case "unreadable": return { icon: CircleExclamationPoint, tone: "warn" };
    case "refused": return { icon: Ban, tone: "warn" };
  }
}

/**
 * The line of a watched pull request's report in a task thread (docs/pull-requests.md): what happened, with an icon
 * of its tone, and a link to the pull request when GitHub gave one.
 */
export function PullRequestNotice({ event, body }: { event: PullRequestEvent; body: string }) {
  const { icon: Icon, tone } = look(event);
  return (
    <>
      <Icon size={14} aria-hidden="true" className={`pr-icon tone-${tone}`} />
      <span>{body}</span>
      {event.url?.startsWith("https://") && (
        <a className="pr-link" href={event.url} target="_blank" rel="noreferrer noopener"
          aria-label={`Open pull request ${event.repo}#${event.number}`}>Open</a>
      )}
    </>
  );
}
