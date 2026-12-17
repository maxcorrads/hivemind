import {
  BODY_MAX,
  WAIT_NEXT,
  type Agent,
  type Message,
  type WaitControlItem,
  type WaitMailItem,
  type WaitResult,
} from "../shared/types.ts";

/** A message's files, also those a bounded response left out of `attachments`. */
const fileCount = (m: Message) => m.attachmentCount ?? m.attachments?.length ?? 0;

export function packWait(
  actor: Agent,
  messages: Message[],
  more: number,
  compact: boolean,
  label: (channelId: string) => string,
): WaitResult {
  const controlMsgs = messages.filter((m) => m.kind === "control");
  const rest = messages.filter((m) => m.kind !== "control");
  const mentions = rest.filter((m) => m.mentions.includes(actor.id));
  const other = rest.filter((m) => !m.mentions.includes(actor.id));
  const you = {
    name: actor.name,
    role: actor.role,
    seniority: actor.seniority,
    focus: actor.focus?.slice(0, 512) ?? null,
    online: actor.online,
    project: actor.project,
  };

  if (!compact) {
    return {
      idle: messages.length === 0,
      next: WAIT_NEXT,
      you,
      control: controlMsgs,
      mentions,
      messages: other,
      more,
    };
  }

  const control: WaitControlItem[] = controlMsgs.map((m) => ({
    messageId: m.id,
    rootId: m.threadId ?? m.id,
    channelId: m.channelId,
    seq: m.seq,
    from: m.authorName,
    body: m.body.length > BODY_MAX ? m.body.slice(0, BODY_MAX) : m.body,
    ...(m.recovery ? { recovery: m.recovery } : {}),
  }));

  const full = (m: Message): WaitMailItem => ({
    messageId: m.id,
    rootId: m.threadId ?? m.id,
    seq: m.seq,
    channelId: m.channelId,
    ch: label(m.channelId),
    from: m.authorName,
    authorRole: m.authorRole,
    kind: m.kind,
    eventType: m.eventType,
    taskEvent: m.taskEvent,
    questionAnswer: m.questionAnswer,
    pullRequest: m.pullRequest,
    // A request still for this brain to decide: not once it is answered, closed or gone to Human. A worker's names the
    // task contract it was asked under (the thread is the task).
    ...(m.questionSet?.authorization && m.questionSet.status === "open" && m.questionSet.approver?.id === actor.id
      && !m.questionSet.approver.escalated ? { authorizationRequest: { ...m.questionSet.authorization,
        ...(m.questionSet.contractVersion === undefined ? {} : { contractVersion: m.questionSet.contractVersion }) } } : {}),
    recipientIds: m.recipientIds,
    // A task message's body is taskBody(taskEvent), and an answer's is answerBody: the header line is enough beside
    // the envelope or the structured answer.
    body: m.taskEvent || m.questionAnswer ? m.body.split("\n", 1)[0]! : m.body.length > BODY_MAX ? m.body.slice(0, BODY_MAX) : m.body,
    threadId: m.threadId,
    attachments: m.attachments,
    attachmentCount: fileCount(m),
    ...(m.recovery ? { recovery: m.recovery } : {}),
  });

  const digestLine = (items: Message[]): WaitMailItem => {
    const last = items[items.length - 1]!;
    const excerpt = last.body.replace(/\s+/g, " ").slice(0, 80);
    return {
      messageId: last.id,
      rootId: last.threadId ?? last.id,
      seq: last.seq,
      channelId: last.channelId,
      ch: label(last.channelId),
      from: last.authorName,
      authorRole: last.authorRole,
      kind: last.kind,
      eventType: last.eventType,
      excerpt,
      count: items.length,
      firstSeq: items[0]!.seq,
      lastSeq: last.seq,
      attachmentCount: items.reduce((n, m) => n + fileCount(m), 0),
      // Unthreaded roots are never digested together: the first message is the thread's root or one of its replies.
      history: { channel: last.channelId, threadId: last.threadId ?? last.id, since: items[0]!.seq - 1 },
      threadId: last.threadId,
      attachments: last.attachments,
    };
  };

  let mail: WaitMailItem[];
  const multiChannelBrain = actor.role === 'brain' && new Set([...mentions, ...other].map(m => m.channelId)).size > 1;
  {
    const byScope = new Map<string, Message[]>();
    const instructions: Message[] = [];
    for (const m of other) {
      // Only explicitly non-actionable progress from a worker can be summarized. Untyped legacy
      // messages may contain a blocker/question anywhere in the body: keep them full.
      if (m.taskEvent || m.recipientIds?.length || m.eventType !== "progress" || m.authorRole !== "worker" || fileCount(m) || m.recovery) {
        instructions.push(m);
        continue;
      }
      // Unthreaded roots are distinct conversations, not an implicit shared task.
      const scope = JSON.stringify([m.channelId, m.threadId ?? m.id, m.authorId, m.kind]);
      const list = byScope.get(scope) ?? [];
      list.push(m);
      byScope.set(scope, list);
    }
    mail = [...mentions.map(full), ...instructions.map(full), ...[...byScope.values()].map(items => items.length > 1 || multiChannelBrain ? digestLine(items) : full(items[0]!))]
      .sort((a, b) => a.seq - b.seq);
  }

  return {
    idle: messages.length === 0,
    next: WAIT_NEXT,
    you,
    control,
    mentions: [],
    messages: [],
    mail,
    more,
  };
}

/**
 * The largest form a wait result takes on any wire: HTTP JSON, the CLI's line (with its session id) and the MCP
 * envelope, whose text is the result JSON escaped once more. The MCP text never exceeds the whole result.
 */
export function waitWireBytes(result: WaitResult): number {
  return Math.max(Buffer.byteLength(JSON.stringify({ ...result, sessionId: "0".repeat(36) })),
    Buffer.byteLength(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(result) }] })));
}
