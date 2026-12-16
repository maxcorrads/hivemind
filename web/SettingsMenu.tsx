import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import { Settings } from "lucide-react";
import type { DesktopNotifications } from "./desktop-notifications.ts";
import type { Layout } from "./use-layout.ts";
import { trackUi } from "./ui-usage.ts";

export type SettingsMenuProps = {
  theme: "light" | "dark";
  onToggleTheme: () => void;
  layout: Layout;
  onLayout: (layout: Layout) => void;
  notifications: DesktopNotifications;
  onAccounts: () => void;
  onHelp: () => void;
  /** Server-side policy shared by every Human session; absent until the snapshot loads. */
  autoArchive?: { enabled: boolean; onToggle: () => void };
  /** The local UI usage counter (docs/ui-usage.md), a server-side setting; absent until the snapshot loads. */
  uiUsage?: { enabled: boolean; onToggle: () => void };
  /** Bumped by the macOS app's Settings… command to open this menu. */
  openRequest?: number;
};

const LAYOUTS: Array<[Layout, string]> = [["rail", "Project rail"], ["unified", "Single sidebar"]];

// Switching layout moves this menu between the sidebar and the top bar, so the new copy reopens on the
// choice the Human just made instead of dropping keyboard focus on <body>.
let reopenAfterSwitch = 0;

/**
 * The Settings and tools menu, in two groups: This device (layout, theme, this browser's notifications) and Hive
 * (settings every Human session shares, accounts and help). Launch agent is in the sidebar, not here.
 */
export function SettingsMenu({ theme, onToggleTheme, layout, onLayout, notifications,
  onAccounts, onHelp, autoArchive, uiUsage, openRequest, iconOnly }: SettingsMenuProps & { iconOnly?: boolean }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const layoutLabel = useId();
  const deviceLabel = useId();
  const hiveLabel = useId();
  useEffect(() => {
    if (!menu.current || Date.now() - reopenAfterSwitch > 1000) return;
    reopenAfterSwitch = 0;
    menu.current.open = true;
    menu.current.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus();
  }, []);
  // Without a remount (phones keep one layout) arrow keys still move focus onto the new choice.
  useEffect(() => {
    const group = menu.current?.querySelector('[role="radiogroup"]');
    if (group?.contains(document.activeElement)) group.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [layout]);
  // A copy mounted after a layout switch must not replay an old request.
  const seenRequest = useRef(openRequest);
  useEffect(() => {
    if (openRequest === seenRequest.current || !menu.current) return;
    seenRequest.current = openRequest;
    menu.current.open = true;
    menu.current.querySelector<HTMLElement>('.tools-popover button:not([tabindex="-1"])')?.focus();
  }, [openRequest]);
  const pick = (next: Layout) => {
    if (next === layout) return;
    reopenAfterSwitch = Date.now();
    onLayout(next);
  };
  const onRadioKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const index = LAYOUTS.findIndex(([value]) => value === layout);
    const step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
    pick(LAYOUTS[(index + step + LAYOUTS.length) % LAYOUTS.length]![0]);
  };
  return (
    <details className="tools-menu" ref={menu} onClick={event => {
      const button = (event.target as HTMLElement).closest("button");
      if (button && button.getAttribute("role") !== "radio") event.currentTarget.open = false;
    }} onToggle={event => { if (event.currentTarget.open) trackUi("screen.settings"); }}>
      <summary title="Settings and tools" className={iconOnly ? "icon-btn" : undefined} aria-label={iconOnly ? "Settings" : undefined}>
        {iconOnly ? <Settings size={16} aria-hidden="true" /> : "Settings"}
      </summary>
      <div className="tools-popover">
        <div className="tool-section" role="group" aria-labelledby={deviceLabel}>
        <span className="tool-section-label" id={deviceLabel}>This device</span>
        <div className="tool-group">
          <span className="tool-group-label" id={layoutLabel}>Layout</span>
          <div className="seg" role="radiogroup" aria-labelledby={layoutLabel}>
            {LAYOUTS.map(([value, label]) => (
              <button key={value} type="button" role="radio" aria-checked={layout === value} tabIndex={layout === value ? 0 : -1}
                onClick={() => pick(value)} onKeyDown={onRadioKey}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className="tool-action" title={theme === "dark" ? "Light" : "Dark"} onClick={onToggleTheme}>
          {theme === "dark" ? "Light theme" : "Dark theme"}
        </button>
        {/* In the macOS app the OS permission stands in for this opt-in. */}
        {notifications.supported && !notifications.native && (
          <button type="button" className="tool-action" aria-pressed={notifications.enabled}
            title="Notify mentions and direct messages while Hivemind is in the background"
            onClick={() => { trackUi("action.settings.desktop-notifications"); void notifications.toggle(); }}>
            {notifications.blocked ? "Notifications blocked by the browser"
              : `Desktop notifications: ${notifications.enabled ? "on" : "off"}`}
          </button>
        )}
        </div>
        <div className="tool-section" role="group" aria-labelledby={hiveLabel}>
        <span className="tool-section-label" id={hiveLabel}>Hive</span>
        {autoArchive && (
          <button type="button" className="tool-action" aria-pressed={autoArchive.enabled}
            title="Archive a task-bound worker's channel as soon as its task is accepted or cancelled"
            onClick={autoArchive.onToggle}>
            Auto-archive task channels: {autoArchive.enabled ? "on" : "off"}
          </button>
        )}
        {uiUsage && (
          <button type="button" className="tool-action" aria-pressed={uiUsage.enabled}
            title="Count which screens and actions you use, by name only and on this Mac only; hivemind usage lists the counts"
            onClick={uiUsage.onToggle}>
            Count UI usage: {uiUsage.enabled ? "on" : "off"}
          </button>
        )}
        <button type="button" className="tool-action" title="Accounts" onClick={onAccounts}>
          Accounts
        </button>
        <button type="button" className="tool-action" title="How to join" onClick={onHelp}>
          Help
        </button>
        </div>
      </div>
    </details>
  );
}
