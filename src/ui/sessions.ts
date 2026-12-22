// SPDX-License-Identifier: MPL-2.0
import type { SessionSummary } from "../shared/schema.js";
import { isTerminalState } from "./helpers.js";

export type SessionSort = "activity" | "created";

export interface SessionGroups {
  readonly active: readonly SessionSummary[];
  readonly completed: readonly SessionSummary[];
}

export interface GroupOptions {
  readonly sort: SessionSort;
  /** Sessions the reader is on: selected or focused. */
  readonly held: ReadonlySet<string>;
  /** The IDs of the active group as last shown, in order. */
  readonly previousActive: readonly string[];
}

/**
 * Newest first, unfinished sessions apart. A held session that just finished keeps its place
 * among the active ones, so it does not move from under the cursor or the keyboard.
 */
export function groupSessions(
  sessions: readonly SessionSummary[],
  { sort, held, previousActive }: GroupOptions,
): SessionGroups {
  const time = sort === "activity" ? "activityAt" : "createdAt";
  const sorted = sessions.toSorted((a, b) => b[time] - a[time]);
  const active = sorted.filter((session) => !isTerminalState(session.state));
  for (const [index, sessionID] of previousActive.entries()) {
    if (!held.has(sessionID)) continue;
    const pinned = sorted.find((session) => session.sessionID === sessionID);
    if (pinned && isTerminalState(pinned.state)) active.splice(index, 0, pinned);
  }
  const shown = new Set(active);
  return { active, completed: sorted.filter((session) => !shown.has(session)) };
}
