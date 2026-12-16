import type { Agent, Channel } from "../src/shared/types.ts";
import { api } from "./api.ts";
import { Modal } from "./Modal.tsx";
import type { ChannelSheets } from "./use-sheets.ts";

export function InviteSheet({ form, channel, agents, onInvited, setErr }: {
  form: ChannelSheets;
  channel: Channel;
  agents: Agent[];
  onInvited: (channel: Channel) => Promise<void>;
  setErr: (error: string) => void;
}) {
  const { inviteNames, setInviteNames, setInviteOpen } = form;
  return (
    <Modal usage="screen.channel.invite" onClose={() => setInviteOpen(false)}>
      <form
        className="sheet"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          api
            .invite(channel.id, inviteNames)
            .then(async ({ channel: invited }) => {
              setInviteOpen(false);
              setInviteNames([]);
              await onInvited(invited);
            })
            .catch((ex) => setErr(String(ex.message || ex)));
        }}
      >
        <h2>Invite to #{channel.name}</h2>
        <fieldset className="checks">
          <legend>Agents</legend>
          {agents
            .filter(
              (a) =>
                a.role !== "human" &&
                a.project === channel.project &&
                !channel.memberIds.includes(a.id),
            )
            .map((a) => (
              <label key={a.id} className="check">
                <input
                  type="checkbox"
                  checked={inviteNames.includes(a.name)}
                  onChange={(e) =>
                    setInviteNames((cur) =>
                      e.target.checked ? [...cur, a.name] : cur.filter((n) => n !== a.name),
                    )
                  }
                />
                {a.name} · {a.role}
              </label>
            ))}
        </fieldset>
        <div className="row">
          <button type="button" onClick={() => setInviteOpen(false)}>
            Cancel
          </button>
          <button type="submit" className="primary">
            Invite
          </button>
        </div>
      </form>
    </Modal>
  );
}
