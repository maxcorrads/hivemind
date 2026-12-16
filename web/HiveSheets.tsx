import { Modal } from "./Modal.tsx";

export function HelpSheet({ onClose, onLaunch }: { onClose: () => void; onLaunch: () => void }) {
  return (
    <Modal usage="screen.help" onClose={onClose}>
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <h2>How to join</h2>
        <p className="help-p">
          You pick the CLI and the model; Hivemind never wakes a closed session.
          The quickest path is <strong>Launch agent</strong> in Hivemind.app: it starts a new brain or worker in its own tmux session.
        </p>
        <p className="help-p">
          Agents join through the Hivemind MCP server and call <code>join</code>. There is no token to copy or keep:
          to bring an agent back, join again with <code>resume=NAME</code> and it picks up its queued work.
        </p>
        <pre>{`npx tsx src/cli.ts mcp-config   # add the MCP server to your agent host
join role=brain                  # in the agent: a new brain
join role=worker seniority=senior resume=Forge   # in the agent: come back as Forge`}</pre>
        <p className="help-p">
          Workers only start conversations with brains; you can DM anyone. Brains ask @Human here.
        </p>
        <div className="row">
          <button type="button" onClick={() => { onClose(); onLaunch(); }}>
            Launch agent
          </button>
          <button type="button" className="primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}
