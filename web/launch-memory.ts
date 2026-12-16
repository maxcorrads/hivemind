import { useEffect } from "react";
import type { Agent } from "../src/shared/types.ts";
import { HOST_ID_PATTERN } from "../src/shared/hosts.ts";
import { isTemplatePermissionProfile } from "../src/shared/permission-profiles.ts";
import { ownedLiveSession } from "./agent-runtime.ts";
import { rememberPlaces, type Place } from "./launch-settings.ts";
import type { TerminalSessionInfo } from "./native-bridge.ts";
import { useTerminalState } from "./use-terminal.ts";

// Where each employee last ran (docs/remote-hosts.md#launch), kept on its Resume card whatever launched it and however
// its session ended, so Resume same employees and restart recovery start it there again: every employee seen running
// leaves its host, and a new employee's launch (hm-<project>-new-<n>, which has no name yet) leaves its host, account
// and permission profile under its session's name until the employee that joined from it reports it. The broker gives
// a name that is free again to the next new launch, while an earlier employee may still report it: only an employee of
// the launch's project that joined after the launch started takes what the launch left.

export const SESSION_PLACES_STORE = "hivemind-launch-sessions";
/** New employees' launches waiting for their employee: at most this many, for at most this long. */
const MAX_SESSION_PLACES = 64;
const SESSION_PLACE_MS = 7 * 24 * 3_600_000;

/** A new employee's launch: where it started, in which project, and when it started (Unix ms, before it was sent). */
export type SessionPlace = Place & { project: string };
type SessionPlaces = Record<string, Place & { project?: string; at: number }>;

function loadSessionPlaces(now: number): SessionPlaces {
  try {
    const parsed = JSON.parse(localStorage.getItem(SESSION_PLACES_STORE) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: SessionPlaces = {};
    for (const [session, raw] of Object.entries(parsed as Record<string, unknown>)) {
      if (session === "__proto__" || !raw || typeof raw !== "object") continue;
      const { host, account, profile, project, at } = raw as Record<string, unknown>;
      if (typeof at !== "number" || now - at > SESSION_PLACE_MS) continue;
      if (!(host === "" || (typeof host === "string" && HOST_ID_PATTERN.test(host)))) continue;
      out[session] = { host, at, ...(typeof account === "string" && account ? { account } : {}),
        ...(isTemplatePermissionProfile(profile) ? { profile } : {}), ...(typeof project === "string" && project ? { project } : {}) };
    }
    return out;
  } catch {
    return {};
  }
}

function saveSessionPlaces(places: SessionPlaces) {
  try {
    const kept = Object.entries(places).sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_SESSION_PLACES);
    if (kept.length) localStorage.setItem(SESSION_PLACES_STORE, JSON.stringify(Object.fromEntries(kept)));
    else localStorage.removeItem(SESSION_PLACES_STORE);
  } catch {
    /* quota / private mode */
  }
}

/**
 * New employees just launched, by session name: where each started, kept until its employee reports the session.
 * `startedAt`: when the launch was sent, so only an employee that joined since takes it.
 */
export function rememberSessionPlaces(places: Record<string, SessionPlace>, startedAt = Date.now()) {
  if (Object.keys(places).length === 0) return;
  const stored = loadSessionPlaces(startedAt);
  for (const [session, place] of Object.entries(places)) if (session !== "__proto__") stored[session] = { ...place, at: startedAt };
  saveSessionPlaces(stored);
}

/**
 * Moves what is known of where each employee runs onto its card: the place of a new employee's launch once it reports
 * that session, and the host of every employee seen running in a session the broker recorded for it (ownsSession).
 * A launch's place goes only to an employee that is new since it: of its project, created when the launch had started
 * or later (a new launch always joins as a new employee). An earlier employee that still reports a session name the
 * broker gave again takes nothing, and the place waits for the one that joins from it. `sessions` null: the broker's
 * list is not known, so only the launches are matched.
 */
export function adoptPlaces(agents: readonly Agent[], sessions: readonly TerminalSessionInfo[] | null, now = Date.now()) {
  const employees = agents.filter(agent => (agent.role === "brain" || agent.role === "worker") && agent.removedAt == null);
  const places: Record<string, Place> = {};
  const pending = loadSessionPlaces(now);
  let matched = false;
  for (const [session, place] of Object.entries(pending)) {
    const agent = employees.find(candidate => candidate.terminalSession === session && candidate.createdAt >= place.at &&
      (place.project === undefined || candidate.project === place.project));
    if (!agent) continue;
    places[agent.name] = { host: place.host, ...(place.account ? { account: place.account } : {}),
      ...(place.profile ? { profile: place.profile } : {}) };
    delete pending[session];
    matched = true;
  }
  if (matched) saveSessionPlaces(pending);
  for (const agent of sessions ? employees : []) {
    if (places[agent.name]) continue;
    const live = ownedLiveSession(agent, sessions!);
    if (live) places[agent.name] = { host: live.host ?? "" };
  }
  if (Object.keys(places).length) rememberPlaces(places);
}

/** Keeps the cards' places current while Hivemind.app runs (the apps only: a browser has no broker). */
export function useLaunchMemory(agents: readonly Agent[]) {
  const terminals = useTerminalState();
  const sessions = terminals.broker === "connected" ? terminals.sessions : null;
  useEffect(() => { adoptPlaces(agents, sessions ?? null); }, [agents, sessions]);
}
