import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { actionReasons, AgentActionBar, brokerReason, orderedActions, SESSION_REASONS, SessionConfirm, type AgentAction } from "./AgentActions.tsx";

const noop = () => undefined;
const action = (id: string, label: string, patch: Partial<AgentAction> = {}): AgentAction => ({ id, label, onClick: noop, ...patch });

test("the agent actions keep their order with the destructive ones last, and say once why each that is off is off", () => {
  const actions = [action("stop", "Stop session…", { danger: true, blocked: SESSION_REASONS.app }),
    action("terminal", "Open terminal", { blocked: SESSION_REASONS.app }), action("resume", "Resume…"),
    action("open", "Open agent", { blocked: SESSION_REASONS.gone({ name: "Quill", removedAt: 1 }) })];
  assert.deepEqual(orderedActions(actions).map(entry => entry.id), ["terminal", "resume", "open", "stop"]);
  assert.deepEqual(actionReasons(orderedActions(actions)).map(entry => [entry.actions.map(item => item.id), entry.reason]),
    [[["terminal", "stop"], SESSION_REASONS.app], [["open"], "Quill was removed"]]);
  const html = renderToStaticMarkup(<AgentActionBar actions={actions} />);
  assert.match(html, /<li id="[^"]+-reason-0"><strong>Open terminal, Stop session:<\/strong> only in Hivemind\.app, which has the terminal broker\.<\/li>/);
  assert.match(html, /class="btn btn-danger" disabled="" aria-describedby="[^"]+-reason-0" title="only in Hivemind\.app[^"]*">Stop session…<\/button>/);
  assert.doesNotMatch(renderToStaticMarkup(<AgentActionBar actions={[action("resume", "Resume…")]} />), /agent-action-reasons/,
    "nothing off, nothing to explain");
  assert.equal(brokerReason({ native: false, broker: null }), SESSION_REASONS.app);
  assert.equal(brokerReason({ native: true, broker: "unavailable" }), SESSION_REASONS.broker);
  assert.equal(brokerReason({ native: true, broker: "connected" }), null);
});

test("stopping or resuming a session asks the same question wherever it is asked", () => {
  const stop = renderToStaticMarkup(<SessionConfirm action="stop" session="hm-alpha-quill" where=" on Build Mac" agent="Quill"
    onCancel={noop} onConfirm={noop} />);
  assert.match(stop, /aria-label="Confirm session stop"/);
  assert.match(stop, /Stop hm-alpha-quill on Build Mac\? The broker ends the session and whatever runs in it\./);
  assert.match(stop, />Keep running<\/button><button type="button" class="btn btn-danger">Confirm stop</);
  const resume = renderToStaticMarkup(<SessionConfirm action="resume" session="hm-alpha-quill" where="" agent="Quill"
    onCancel={noop} onConfirm={noop} />);
  // It promises what Launch agent does: it looks the conversation and its account up at once, and Human checks them there.
  assert.match(resume, /Resuming stops hm-alpha-quill first, then opens Launch agent for Quill, which looks up its last conversation and the account that holds it: check them there before you launch\./);
  assert.match(resume, />Stop and resume</);
});
