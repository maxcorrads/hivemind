import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { Window } from "happy-dom";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TaskEnvelope } from "../src/shared/tasks.ts";
import type { Message } from "../src/shared/types.ts";
import { taskBody } from "../src/shared/tasks.ts";
import { renderMarkdown } from "./markdown.tsx";
import { dayLabel, formatTime, GROUP_WINDOW_MS, streamRows } from "./message-stream.ts";
import { Msg } from "./Msg.tsx";

const window = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window, document: window.document, location: window.location, HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
after(() => window.happyDOM.close());
let unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.reverse()) unmount();
  unmounts = [];
  document.body.innerHTML = "";
});
async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  await act(async () => root.render(node));
  unmounts.push(() => act(() => root.unmount()));
  return host;
}

const NOON = new Date(2026, 8, 24, 12, 0).getTime();
let seq = 0;
function message(patch: Partial<Message> = {}): Message {
  seq++;
  return { id: `m${seq}`, seq, channelId: "c1", threadId: null, authorId: "forge", authorName: "Forge", authorRole: "worker",
    body: `Body ${seq}`, kind: "chat", control: null, mentions: [], createdAt: NOON, ...patch };
}
const kinds = (rows: ReturnType<typeof streamRows>) =>
  rows.map((row) => row.type === "message" ? (row.grouped ? "grouped" : "msg") : row.type === "date" ? `date:${row.label}` : "new");

test("consecutive messages of one author within five minutes are grouped; anything in between breaks the group", () => {
  const a = message(), b = message({ createdAt: NOON + 60_000 }), c = message({ createdAt: NOON + 60_000 + GROUP_WINDOW_MS });
  const d = message({ authorId: "cipher", authorName: "Cipher", createdAt: c.createdAt + 1 });
  const e = message({ authorId: "cipher", kind: "system", createdAt: d.createdAt + 1 });
  const f = message({ authorId: "cipher", createdAt: e.createdAt + 1 });
  assert.deepEqual(kinds(streamRows([a, b, c, d, e, f], { now: NOON })), ["date:Today", "msg", "grouped", "msg", "msg", "msg", "msg"]);
});

test("task events stand alone as cards", () => {
  const envelope = { taskId: "t1", channelId: "c1", revision: 1, contractVersion: 1, actorId: "forge", actorRole: "brain",
    assignerId: "forge", workerId: "w", action: { type: "accept" } } as TaskEnvelope;
  const rows = streamRows([message(), message({ taskEvent: envelope }), message()], { now: NOON });
  assert.deepEqual(kinds(rows), ["date:Today", "msg", "msg", "msg"]);
});

test("date dividers mark each day and the New messages divider sits before the first unread message", () => {
  const yesterday = message({ createdAt: NOON - 86_400_000 });
  const old = message({ createdAt: new Date(2025, 0, 6, 9).getTime() });
  const today = message(), unread = message({ createdAt: NOON + 1_000 }), later = message({ createdAt: NOON + 2_000 });
  assert.deepEqual(kinds(streamRows([old, yesterday, today, unread, later], { firstUnreadSeq: unread.seq, now: NOON })),
    [`date:${dayLabel(old.createdAt, NOON)}`, "msg", "date:Yesterday", "msg", "date:Today", "msg", "new", "msg", "grouped"]);
  assert.match(dayLabel(old.createdAt, NOON), /2025/);
  assert.doesNotMatch(dayLabel(NOON - 3 * 86_400_000, NOON), /2026/);
  assert.deepEqual(kinds(streamRows([today], { firstUnreadSeq: null, now: NOON })), ["date:Today", "msg"]);
});

test("times read like Slack, without a zero-padded hour", () => {
  // ICU may put a narrow no-break space before the day period.
  const time = (at: Date) => formatTime(at.getTime(), "en-US").replace(/\s/g, " ");
  assert.equal(time(new Date(2026, 0, 1, 1, 26)), "1:26 AM");
  assert.equal(time(new Date(2026, 0, 1, 13, 5)), "1:05 PM");
});

test("markdown renders lists, quotes, emphasis, links and mentions, and never raw HTML or script links", () => {
  const html = renderMarkdown("- one\n- **two**\n> quoted _text_\n\nsee https://example.com and @Forge, not a@b.com");
  assert.match(html, /<ul>\s*<li>one<\/li>\s*<li><strong>two<\/strong><\/li>\s*<\/ul>/);
  assert.match(html, /<blockquote>\s*<p>quoted <em>text<\/em><\/p>\s*<\/blockquote>/);
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noreferrer noopener">/);
  assert.match(html, /<span class="mention">@Forge<\/span>/);
  assert.doesNotMatch(html, /@b\.com<\/span>/);
  const hostile = renderMarkdown('<script>alert(1)</script><img src=x onerror="alert(1)"> [a](javascript:alert(1)) ' +
    '[b](JaVaScRiPt:alert(1)) [c](data:text/html,x) ![d](https://tracker.example/p.png) <a href="javascript:x">e</a>');
  assert.doesNotMatch(hostile, /<script|<img|<a href="(?:javascript|data)|href="JaVa/i);
  assert.match(hostile, /&lt;script&gt;/);
  assert.match(renderMarkdown("```\n<b>code</b>\n```"), /<pre><code>&lt;b&gt;code&lt;\/b&gt;/);
  assert.match(renderMarkdown("line 1\nline 2"), /line 1<br>\s*line 2/);
  assert.match(renderMarkdown('[Task abc](#/c/channel-1/t/abc)'), /href="#\/c\/channel-1\/t\/abc" target="_self"/);
});

const file = (id: string, name: string, mime: string, bytes = 2048) => ({ id, name, mime, bytes });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const click = (element: Element | null) => act(async () => { (element as HTMLElement).click(); });

test("images, video and audio preview in place, PDF opens, and every attachment has a Download", async () => {
  const host = await mount(<Msg m={message({ attachments: [
    file("png", "shot.png", "image/png"), file("mp4", "G1.mp4", "video/mp4", 2.3 * 1024 ** 2), file("mp3", "voice.mp3", "audio/mpeg"),
    file("pdf", "report.pdf", "application/pdf"), file("txt", "notes.txt", "text/plain"),
    file("svg", "logo.svg", "image/svg+xml"), file("html", "page.html", "text/html", 3 * 1024 * 1024),
  ] })} replies={0} status={null} />);
  const url = (id: string) => `/api/ui/files/${id}`;
  // Only the raster image renders as an image; SVG, which can carry script, never does.
  assert.deepEqual([...host.querySelectorAll("img.att-img")].map(img => img.getAttribute("src")), [url("png")]);
  const video = host.querySelector<HTMLVideoElement>("video.att-video")!;
  assert.equal(video.getAttribute("src"), `${url("mp4")}#t=0.1`, "WebKit draws the first frame");
  assert.ok(video.hasAttribute("controls"));
  assert.equal(video.getAttribute("preload"), "metadata", "only the first frame and duration load with the message");
  assert.equal(host.querySelector("audio.att-audio")?.getAttribute("src"), url("mp3"));
  const downloads = [...host.querySelectorAll<HTMLAnchorElement>(".atts a[download]")];
  assert.deepEqual(downloads.map(a => [a.getAttribute("href"), a.getAttribute("download")]),
    [["png", "shot.png"], ["mp4", "G1.mp4"], ["mp3", "voice.mp3"], ["pdf", "report.pdf"], ["txt", "notes.txt"], ["svg", "logo.svg"],
      ["html", "page.html"]].map(([id, name]) => [url(id!), name]));
  const pdf = host.querySelector<HTMLAnchorElement>("a.att-open")!;
  assert.equal(pdf.getAttribute("href"), url("pdf"));
  assert.equal(pdf.getAttribute("target"), "_blank");
  assert.equal(video.closest("figure")?.textContent, "G1.mp42.3 MBViewDownload");
  for (const [id, name, size] of [["svg", "logo.svg", "2 KB"], ["html", "page.html", "3.0 MB"]] as const) {
    const chip = host.querySelector<HTMLAnchorElement>(`a.att-chip[href="${url(id)}"]`)!;
    assert.equal(chip.className, "att-chip att-download");
    assert.equal(chip.hasAttribute("target"), false);
    assert.equal(chip.textContent, `${name}${size}Download`);
  }
});

test("the viewer shows an image or a video large, with Download and Open, and closes", async () => {
  const host = await mount(<Msg m={message({ attachments: [file("png", "shot.png", "image/png"), file("mp4", "G1.mp4", "video/mp4")] })}
    replies={0} status={null} />);
  await click(host.querySelector('button.att-thumb[aria-label="View shot.png"]'));
  let viewer = document.querySelector<HTMLElement>('.att-viewer[role="dialog"]')!;
  assert.equal(viewer.getAttribute("aria-label"), "shot.png");
  assert.equal(viewer.querySelector(".att-viewer-body img")?.getAttribute("src"), "/api/ui/files/png");
  const [download, open] = [...viewer.querySelectorAll<HTMLAnchorElement>(".att-viewer-actions a")];
  assert.equal(download!.getAttribute("download"), "shot.png");
  assert.equal(open!.getAttribute("target"), "_blank");
  await click(viewer.querySelector('button[aria-label="Close viewer"]'));
  assert.equal(document.querySelector(".att-viewer"), null);
  await click([...host.querySelectorAll("button.att-action")].find(b => b.textContent === "View")!);
  viewer = document.querySelector<HTMLElement>(".att-viewer")!;
  assert.equal(viewer.querySelector(".att-viewer-body video")?.getAttribute("src"), "/api/ui/files/mp4");
});

test("the viewer sits outside the message row, and a long press in it does not open the row's toolbar", async () => {
  const host = await mount(<Msg m={message({ attachments: [file("mp4", "G1.mp4", "video/mp4")] })} replies={0} status={null}
    actions />);
  const row = host.querySelector("article.msg")!;
  const longPress = async (target: Element) => {
    await act(async () => {
      target.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }) as unknown as Event);
      await new Promise(resolve => setTimeout(resolve, 500));
    });
  };
  await click([...host.querySelectorAll("button.att-action")].find(b => b.textContent === "View")!);
  const viewer = document.querySelector(".att-viewer")!;
  assert.equal(viewer.closest("article"), null, "rendered on the body, not inside the message");
  await longPress(viewer.querySelector("video")!);
  assert.doesNotMatch(row.className, /tools-open/);
  await click(viewer.querySelector('button[aria-label="Close viewer"]'));
  await longPress(row.querySelector(".msg-b, p, div")!);
  assert.match(row.className, /tools-open/, "a long press on the message itself still opens it");
});

test("a text file opens in the viewer with its first megabyte", async (t) => {
  const { api } = await import("./api.ts");
  const reads: Array<[string, number]> = [];
  t.mock.method(api, "fileText", async (id: string, maxBytes: number) => { reads.push([id, maxBytes]); return { text: "line 1\nline 2", truncated: true }; });
  const host = await mount(<Msg m={message({ attachments: [file("txt", "build.log", "text/plain", 3 * 1024 ** 2)] })} replies={0} status={null} />);
  await click(host.querySelector("button.att-open"));
  await settle();
  assert.deepEqual(reads, [["txt", 1024 ** 2]]);
  assert.equal(document.querySelector(".att-viewer pre.att-text")?.textContent, "line 1\nline 2");
  assert.match(document.querySelector(".att-viewer [role=status]")?.textContent ?? "", /first 1 MB of 3\.0 MB/);
});

test("system messages render as a centered line without the Human's name or avatar", () => {
  const html = renderToStaticMarkup(<Msg m={message({ kind: "system", authorId: "human", authorName: "Human", authorRole: "human",
    body: "Cipher created #design-review" })} replies={0} status={null} actions />);
  assert.match(html, /class="msg sys kind-system"/);
  assert.match(html, /Cipher created #design-review/);
  assert.doesNotMatch(html, /Human|avatar|msg-tools/);
});

test("a grouped follow-up has no header; the Thread line appears only when there are replies", () => {
  const m = message();
  const grouped = renderToStaticMarkup(<Msg m={m} grouped replies={0} status={null} onThread={() => undefined} actions />);
  assert.doesNotMatch(grouped, /msg-h|class="avatar/);
  assert.match(grouped, /class="gutter-time"/);
  assert.doesNotMatch(grouped, /class="replies"/);
  assert.match(grouped, /aria-label="Reply in thread"/);
  const replied = renderToStaticMarkup(<Msg m={m} replies={2} status={null} onThread={() => undefined} />);
  assert.match(replied, /class="replies"[^>]*><svg[^>]*aria-hidden="true"[\s\S]*?<\/svg>2 replies</);
  const open = renderToStaticMarkup(<Msg m={m} replies={2} status={null} threadOpen onThread={() => undefined} />);
  assert.match(open, /class="replies open"/, "the summary of the open thread is highlighted");
  assert.match(renderToStaticMarkup(<Msg m={m} grouped replies={0} status="blocked" />), /msg-h/, "a thread status keeps its header");
});

test("task messages render as compact cards with the raw text behind Contract details", () => {
  const envelope: TaskEnvelope = { taskId: "3f2a9c1e-0000-4000-8000-000000000000", channelId: "c1", revision: 1, contractVersion: 1,
    actorId: "b", actorRole: "brain", assignerId: "b", workerId: "w", action: { type: "assign", contract: {
      objective: "Ship the <b>stream</b>", scope: ["web"], nonGoals: [], acceptanceCriteria: ["Tests pass"], dependencies: [], evidenceSeqs: [],
    } } };
  const task = renderToStaticMarkup(<Msg m={message({ taskEvent: envelope, body: taskBody(envelope) })} replies={0} status={null}
    taskRoute="Atlas → Forge" onThread={() => undefined} />);
  assert.match(task, /class="tone-chip accent">Assigned</);
  assert.match(task, /class="card-id"[^>]*>3f2a9c1e · rev 1</);
  assert.match(task, /class="card-title">Ship the &lt;b&gt;stream&lt;\/b&gt;</);
  assert.match(task, /Atlas → Forge/);
  assert.match(task, />Open task</);
  assert.match(task, /<details><summary>Contract details<\/summary><div class="card-raw">Task assign · 3f2a9c1e/);
  assert.doesNotMatch(task, /class="msg-b/);

  // A request from the removed Human decision queue is plain history now: its text, not a card.
  const legacy = message({ eventType: "question", body: "Decision needed · task t1 · task revision 2\nQuestion: Keep the legacy API?" });
  const plain = renderToStaticMarkup(<Msg m={legacy} replies={0} status={null} onThread={() => undefined} />);
  assert.match(plain, /class="msg-b/);
  assert.match(plain, /Keep the legacy API\?/);
  assert.doesNotMatch(plain, /stream-card/);
  assert.equal(kinds(streamRows([message(), legacy], { now: NOON })).at(-1), "grouped", "it groups like any chat message");
});

test("a claim event of the removed advisory claims still renders as a task card, read-only", () => {
  const body = "Task claim · 3f2a9c1e-0000-4000-8000-000000000000 · revision 2 / contract 1\nAdvisory claim version 1\nDeclared intent: src/parser";
  for (const [type, label] of [["claim", "Claimed"], ["renew_claim", "Claim renewed"], ["release_claim", "Claim released"], ["reconcile_claim", "Claim reconciled"]] as const) {
    // As task_events stored it before the removal, with fields the current envelope no longer has.
    const stored = { taskId: "3f2a9c1e-0000-4000-8000-000000000000", channelId: "c1", revision: 2, contractVersion: 1, actorId: "b",
      actorRole: "brain", assignerId: "b", workerId: "w", claimVersion: 1, action: { type, leaseSeconds: 60, paths: ["src/parser"], overlapAcknowledgements: [] } };
    const card = renderToStaticMarkup(<Msg m={message({ taskEvent: stored as Message["taskEvent"], body })} replies={0} status={null}
      taskRoute="Atlas → Forge" onThread={() => undefined} />);
    assert.match(card, new RegExp(`class="tone-chip accent">${label}<`));
    assert.match(card, /class="card-title">Advisory claim · a removed feature, kept as history</);
    assert.match(card, /<div class="card-raw">Task claim · 3f2a9c1e/, "the original text stays behind Contract details");
  }
  // An action this build has never heard of is named by its type instead of failing the stream.
  const unknown = { taskId: "t", channelId: "c1", revision: 3, contractVersion: 1, actorId: "b", actorRole: "brain", assignerId: "b",
    workerId: "w", action: { type: "some_future_action" } };
  const other = renderToStaticMarkup(<Msg m={message({ taskEvent: unknown as unknown as Message["taskEvent"], body: "Task some_future_action" })}
    replies={0} status={null} onThread={() => undefined} />);
  assert.match(other, /class="tone-chip accent">some future action</);
  assert.match(other, /class="card-title">Task event</);
});

test("the hover toolbar replies in thread, copies a thread link and marks unread, with no reaction picker", async () => {
  const copies: string[] = [];
  Object.defineProperty(globalThis.navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copies.push(text); } } });
  const m = message();
  const events: string[] = [];
  const host = await mount(<Msg m={m} replies={0} status={null} onThread={(anchor) => events.push(`thread:${anchor.tagName}`)}
    actions onMarkUnread={(target) => events.push(`unread:${target.seq}`)} />);
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  await act(async () => button("Reply in thread").click());
  await act(async () => button("Copy link").click());
  await act(async () => button("Mark unread").click());
  assert.deepEqual(events, ["thread:ARTICLE", `unread:${m.seq}`]);
  assert.deepEqual(copies, [`http://localhost/#/c/c1/t/${m.id}`]);
  assert.deepEqual([...host.querySelectorAll(".msg-tools button")].map(b => b.getAttribute("aria-label")),
    ["Reply in thread", "Copy link", "Mark unread"]);
  assert.equal(host.querySelector('.react-pick, .emoji-picker, [aria-label="More reactions"], [aria-label^="React "]'), null);
});

test("reactions show read-only, with their counts; a message without actions has no toolbar (#476)", () => {
  const m = message({ reactions: [{ emoji: "👍", count: 2 }, { emoji: "🎉", count: 1, mine: true }, { emoji: "👀", count: 0 }] });
  const html = renderToStaticMarkup(<Msg m={m} replies={0} status={null} actions />);
  assert.match(html, /<div class="reacts"><span class="react">👍<em>2<\/em><\/span><span class="react">🎉<em>1<\/em><\/span><\/div>/);
  assert.doesNotMatch(html, /aria-pressed|class="react mine"/);
  assert.doesNotMatch(renderToStaticMarkup(<Msg m={m} replies={0} status={null} />), /msg-tools/);
});

test("a chat row with actions is a tab stop, so the keyboard reaches its toolbar without links or replies (#476)", async () => {
  const m = message({ reactions: [{ emoji: "👍", count: 1 }] });
  const host = await mount(<><Msg m={m} replies={0} status={null} actions onThread={() => undefined} onMarkUnread={() => undefined} />
    <Msg m={message()} replies={0} status={null} />
    <Msg m={message({ kind: "system", body: "Cipher joined" })} replies={0} status={null} actions /></>);
  const [actionable, plain, system] = [...host.querySelectorAll<HTMLElement>("article")];
  assert.equal(actionable!.tabIndex, 0);
  // Its reactions are not focusable: the next tab stops are the toolbar's, which :focus-within shows.
  assert.deepEqual([...actionable!.querySelectorAll("a, button, [tabindex]")].map(el => el.getAttribute("aria-label")),
    ["Reply in thread", "Copy link", "Mark unread"]);
  assert.equal(plain!.tabIndex, -1, "a row without actions (For you) is not a tab stop");
  assert.equal(system!.tabIndex, -1, "a system line has no actions");
});

test("a long press opens the toolbar on touch and a touch elsewhere closes it", async () => {
  const host = await mount(<Msg m={message()} replies={0} status={null} actions />);
  const article = host.querySelector("article")!;
  await act(async () => {
    article.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }) as unknown as Event);
    await new Promise((resolve) => setTimeout(resolve, 520));
  });
  assert.ok(article.classList.contains("tools-open"));
  await act(async () => document.body.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event));
  assert.equal(article.classList.contains("tools-open"), false);
  await act(async () => {
    article.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }) as unknown as Event);
    article.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }) as unknown as Event);
    await new Promise((resolve) => setTimeout(resolve, 520));
  });
  assert.equal(article.classList.contains("tools-open"), false, "a tap is not a long press");
});
