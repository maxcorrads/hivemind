// Every launch carries what keeps its agent listening (#463, docs/agent-connection.md#keeping-agents-listening): a Claude
// launch writes its settings file first (`claude-settings`) and passes it to `--settings`, and a Codex launch passes its
// `notify`. src/shared/launch-prompt.test.ts checks those parts word for word; tests about other flags leave them out.

/** `command` without a Claude launch's settings step and flag, and without a Codex launch's `notify`. */
export function withoutListeningHooks(command: string): string {
  return command
    .replace(/hivemind_claude_settings="\$\([^\n]*? claude-settings(?: [a-z-]+)?(?: --merge '[^'\n]*')?\)" && /g, "")
    .replace(/ --settings "\$hivemind_claude_settings"/g, "")
    .replace(/ -c 'notify=\[.*?, "hivemind"\]'/g, "");
}
