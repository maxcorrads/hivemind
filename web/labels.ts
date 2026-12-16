import type { Agent, Channel, Seniority } from "../src/shared/types.ts";

const SENIORITY_LABELS: Record<Seniority, string> = { senior: "Senior", mid: "Mid", junior: "Junior" };

/** A worker's seniority as every screen writes it: "Senior", "Mid", "Junior" (the sidebar's mono role tag aside). */
export function seniorityLabel(seniority: Seniority): string {
  return SENIORITY_LABELS[seniority];
}

export function seniorityBars(agent: Agent): number {
  if (agent.role !== "worker") return 0;
  if (agent.seniority === "senior") return 3;
  if (agent.seniority === "mid") return 2;
  return 1;
}

export function channelTitle(ch: Channel): string {
  return ch.type === "dm" ? ch.name : `#${ch.name}`;
}

export function memberNames(ch: Channel, agents: Agent[]): string {
  const names = ch.memberIds
    .map((id) => agents.find((a) => a.id === id)?.name)
    .filter(Boolean);
  if (names.length === 0) return "No members";
  return names.join(", ");
}

/** The design's avatar hue: the name's char codes summed, spread by 37 degrees so similar names differ. */
export function avatarHue(name: string): number {
  return ([...name].reduce((n, ch) => n + ch.charCodeAt(0), 0) * 37) % 360;
}

export function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  if (list.some((x) => x.id === item.id)) return list.map((x) => (x.id === item.id ? item : x));
  return [...list, item];
}

/** SQLite's BINARY collation: UTF-8 bytes, which is code point order (UTF-16 `<` differs past U+FFFF). */
function binaryOrder(a: string, b: string): number {
  const left = Array.from(a, (ch) => ch.codePointAt(0)!), right = Array.from(b, (ch) => ch.codePointAt(0)!);
  for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i]! - right[i]!;
  return left.length - right.length;
}

/**
 * A channel added or updated where the server lists it (by type, then name, see `listChannels`): one just created or
 * opened sits in the sidebar where the next snapshot puts it, not last.
 */
export function upsertChannel(list: Channel[], channel: Channel): Channel[] {
  const held = list.find((x) => x.id === channel.id);
  if (held && held.type === channel.type && held.name === channel.name) return list.map((x) => (x.id === channel.id ? channel : x));
  const rest = held ? list.filter((x) => x.id !== channel.id) : list;
  const at = rest.findIndex((x) => (binaryOrder(channel.type, x.type) || binaryOrder(channel.name, x.name)) < 0);
  return at < 0 ? [...rest, channel] : [...rest.slice(0, at), channel, ...rest.slice(at)];
}
