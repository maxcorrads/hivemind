import { useEffect, useRef, type ReactNode } from "react";
import { BellOff, Ellipsis, Hash, Lock, MessagesSquare } from "lucide-react";
import type { Agent, Channel } from "../src/shared/types.ts";
import { Avatar } from "./Avatar.tsx";
import { focusFirstMenuItem, menuKeyDown } from "./menu-keys.ts";

/**
 * A channel or DM row. A DM with the Human shows the other agent's avatar and presence (`peer`).
 *
 * Unread marks (docs/unread-navigation.md#badges): any unread message makes the row bold with a dot; a number shows
 * only the unread messages For you. A muted channel shows neither bold nor dot, only that number. The dot jumps to
 * the newest unread message, the number to the newest one For you (`onUnread(forYou)`).
 */
export function ChannelItem({
  ch,
  unread,
  forYou = 0,
  muted = false,
  active,
  peer,
  onClick,
  onUnread,
}: {
  ch: Channel;
  unread: number;
  forYou?: number;
  muted?: boolean;
  active: boolean;
  peer?: Agent;
  onClick: () => void;
  onUnread: (forYou: boolean) => void;
}) {
  const Icon = ch.type === "private" ? Lock : Hash;
  const bold = unread > 0 && !muted;
  const shownForYou = forYou > 99 ? "99+" : String(forYou);
  return (
    <div className={`nav ${active ? "active" : ""} ${bold ? "unread" : ""} ${muted ? "muted" : ""}`}>
      {/* A muted row is named outright: from the content Chromium would put a space before ", muted" (.sr-only is a
          block). Only channels are muted; a DM's name stays its content, which its avatar's initials are part of. */}
      <button type="button" className="nav-open" onClick={onClick} aria-current={active ? "page" : undefined}
        aria-label={muted ? `# ${ch.name}, muted` : undefined}>
        {ch.type !== "dm"
          ? <Icon className="nav-icon" size={14} aria-hidden="true" />
          : peer
            ? <span className="nav-avatar" aria-hidden="true"><Avatar name={peer.name} role={peer.role} online={peer.online} size="xs" /></span>
            : <MessagesSquare className="nav-icon" size={14} aria-hidden="true" />}
        {/* The icon replaces the visible "#", the name keeps it: "# general" stays what is announced. */}
        <span>{ch.type === "dm" ? ch.name : <><span className="sr-only"># </span>{ch.name}</>}{muted && <span className="sr-only">, muted</span>}</span>
      </button>
      {muted && <BellOff className="nav-muted" size={12} aria-hidden="true" />}
      {/* A badge's name starts with its count, so a voice user can say the number they see (WCAG 2.5.3, label in name). */}
      {forYou > 0 ? (
        <button type="button" className="unread-jump" onClick={() => onUnread(true)} title="Jump to the latest message for you"
          aria-label={`${shownForYou} for you in ${ch.name}: jump to the latest message for you`}>
          <em>{shownForYou}</em>
        </button>
      ) : bold && (
        <button type="button" className="unread-jump" onClick={() => onUnread(false)} title="Jump to last unread message"
          aria-label={`${unread} unread in ${ch.name}: jump to last unread message`}>
          <i className="unread-dot" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/** A row with a ··· menu at its end: the row's actions, one button per menu item. */
function MenuRow({ className, title, name, menuOpen, onMenu, row, children }: {
  className: string;
  /** The trigger's tooltip; with `name` it names the trigger and the menu: "Conversation actions for Ada". */
  title: string;
  name: string;
  menuOpen: boolean;
  onMenu: () => void;
  row: ReactNode;
  children: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (menuOpen) focusFirstMenuItem(menu.current);
  }, [menuOpen]);
  const label = `${title} for ${name}`;
  return (
    <div className={className}>
      {row}
      <button
        type="button"
        className={`kebab ${menuOpen ? "on" : ""}`}
        ref={trigger}
        title={title}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={onMenu}
      >
        <Ellipsis size={16} aria-hidden="true" />
      </button>
      {menuOpen && (
        <div className="person-menu" role="menu" aria-label={label} ref={menu}
          onKeyDown={(event) => menuKeyDown(event, trigger, onMenu)}>
          {children}
        </div>
      )}
    </div>
  );
}

export function DmRow({
  ch,
  unread,
  forYou,
  active,
  peer,
  menuOpen,
  onClick,
  onMenu,
  onClose,
  onUnread,
}: {
  ch: Channel;
  unread: number;
  forYou?: number;
  active: boolean;
  peer?: Agent;
  menuOpen: boolean;
  onClick: () => void;
  onMenu: () => void;
  onClose: () => void;
  onUnread: (forYou: boolean) => void;
}) {
  return (
    <MenuRow className={`dm-row ${ch.memberIds.includes("human") ? "with-human" : "between-agents"}`}
      title="Conversation actions" name={ch.name} menuOpen={menuOpen} onMenu={onMenu}
      row={<ChannelItem ch={ch} unread={unread} forYou={forYou} active={active} peer={peer} onClick={onClick} onUnread={onUnread} />}>
      <button type="button" role="menuitem" onClick={onClose}>
        Close
      </button>
    </MenuRow>
  );
}

/** A channel row with its ··· menu: Mute or Unmute (Human's preference, kept by the server). */
export function ChannelRow({ ch, unread, forYou, muted, active, menuOpen, onClick, onMenu, onMute, onUnread }: {
  ch: Channel;
  unread: number;
  forYou?: number;
  muted: boolean;
  active: boolean;
  menuOpen: boolean;
  onClick: () => void;
  onMenu: () => void;
  onMute: (muted: boolean) => void;
  onUnread: (forYou: boolean) => void;
}) {
  return (
    // `dm-row` lays the ··· out like a DM's and keeps the shared row menu open while the pointer is inside it.
    <MenuRow className="dm-row channel-row" title="Channel actions" name={ch.name} menuOpen={menuOpen} onMenu={onMenu}
      row={<ChannelItem ch={ch} unread={unread} forYou={forYou} muted={muted} active={active} onClick={onClick} onUnread={onUnread} />}>
      <button type="button" role="menuitem" onClick={() => onMute(!muted)}>
        {muted ? "Unmute channel" : "Mute channel"}
      </button>
    </MenuRow>
  );
}
