// SPDX-License-Identifier: MPL-2.0
import type { SessionSummary } from "../shared/schema.js";
import { isTerminalState } from "./helpers.js";

export interface SessionGroups {
  readonly active: readonly SessionSummary[];
  readonly completed: readonly SessionSummary[];
}

export interface GroupOptions {
  /** Sessions the reader is on: selected or focused. */
  readonly held: ReadonlySet<string>;
  /** The IDs of the active group as last shown, in order. */
  readonly previousActive: readonly string[];
}

const newestFirst = (sessions: readonly SessionSummary[]) =>
  sessions.toSorted((a, b) => b.activityAt - a.activityAt);

/**
 * Latest activity first, unfinished sessions apart. A held session that just finished keeps its
 * place among the active ones, so it does not move from under the cursor or the keyboard.
 */
export function groupSessions(
  sessions: readonly SessionSummary[],
  { held, previousActive }: GroupOptions,
): SessionGroups {
  const sorted = newestFirst(sessions);
  const active = sorted.filter((session) => !isTerminalState(session.state));
  for (const [index, sessionID] of previousActive.entries()) {
    if (!held.has(sessionID)) continue;
    const pinned = sorted.find((session) => session.sessionID === sessionID);
    if (pinned && isTerminalState(pinned.state)) active.splice(index, 0, pinned);
  }
  const shown = new Set(active);
  return { active, completed: sorted.filter((session) => !shown.has(session)) };
}

/** The session to open unasked: the latest unfinished one, else the latest of all. */
export function defaultSession(
  sessions: readonly SessionSummary[],
  skip: ReadonlySet<string>,
): string | undefined {
  const sorted = newestFirst(sessions).filter((session) => !skip.has(session.sessionID));
  return (sorted.find((session) => !isTerminalState(session.state)) ?? sorted[0])?.sessionID;
}
