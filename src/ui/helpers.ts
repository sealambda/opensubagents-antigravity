// SPDX-License-Identifier: MPL-2.0
import { TERMINAL_STATES } from "../shared/constants.js";
import type {
  RunState,
  StatusDetailOutput,
  ToolCallStatus,
  ToolCallView,
} from "../shared/schema.js";

/**
 * Which prompt a turn shows: a `messageID` can be used again. `turnToken` comes first because it
 * changes only when another prompt takes the ID, while `startedAt` also changes when a prompt sent
 * from outside is delivered, from the time it was queued to the time of its message.
 */
export function incarnationOf({
  turnToken,
  startedAt,
}: Pick<StatusDetailOutput, "turnToken" | "startedAt">): string {
  return turnToken ?? String(startedAt);
}

export const STATE_LABELS: Record<RunState, string> = {
  running: "Running",
  retrying: "Retrying",
  succeeded: "Done",
  failed: "Failed",
  interrupted: "Stopped",
  needs_input: "Needs input",
};

export const TOOL_STATUS_LABELS: Record<ToolCallStatus, string> = {
  pending: "Pending",
  streaming: "Streaming",
  running: "Running",
  completed: "Done",
  error: "Failed",
};

/** A `..` segment as written, which URL parsing would silently resolve. */
const TRAVERSAL = /[/\\](?:\.|%2e){2}(?=[/\\?#]|$)/i;

/** The decoded path of a local `file:` URL without traversal or null bytes, else null. */
function localPath(uri: string): { readonly href: string; readonly path: string } | null {
  const url = URL.parse(uri);
  if (url?.protocol !== "file:" || (url.hostname !== "" && url.hostname !== "localhost")) {
    return null;
  }
  if (TRAVERSAL.test(uri)) return null;
  try {
    const path = decodeURIComponent(url.pathname);
    // An encoded slash can hide a `..` that only appears once decoded.
    if (path.includes("\0") || path.split("/").includes("..")) return null;
    return { href: url.href, path };
  } catch {
    return null;
  }
}

/**
 * The URI the host may be asked to open: the server's `file:` URI, normalized, and inside the
 * `workspaceUri` the server named. Without one nothing vouches for the file, so none is opened.
 * The view never builds a URI from a path itself.
 */
export function validateFileUri(
  uri: string | null | undefined,
  workspaceUri: string | undefined,
): string | null {
  const file = uri ? localPath(uri) : null;
  if (!file || workspaceUri === undefined) return null;
  const workspace = localPath(workspaceUri)?.path.replace(/\/+$/, "");
  if (workspace === undefined) return null;
  // Matching a whole segment keeps `/work/app-evil` outside `/work/app`.
  return file.path === workspace || file.path.startsWith(`${workspace}/`) ? file.href : null;
}

/** The normalized URL if the host may be asked to open it: absolute `http:` or `https:` only. */
export function externalUrl(href: string): string | null {
  const url = URL.parse(href);
  return url?.protocol === "http:" || url?.protocol === "https:" ? url.href : null;
}

/** A `file:` path below the workspace shortened to it; anything else as it is. */
export function workspaceRelative(path: string, workspaceUri: string | undefined): string {
  if (workspaceUri === undefined) return path;
  const workspace = localPath(workspaceUri)?.path.replace(/\/+$/, "");
  return workspace !== undefined && path.startsWith(`${workspace}/`)
    ? path.slice(workspace.length + 1)
    : path;
}

/** When the turn last showed a sign of life, as far as its snapshot tells. */
export function lastActivityAt({
  startedAt,
  updatedAt,
  parts,
}: Pick<StatusDetailOutput, "startedAt" | "updatedAt" | "parts">): number {
  let latest = Math.max(startedAt, updatedAt);
  for (const part of parts) {
    if (part.type === "user") latest = Math.max(latest, part.createdAt ?? 0);
    if (part.type !== "tool") continue;
    latest = Math.max(latest, part.tool.startedAt ?? 0, part.tool.completedAt ?? 0);
  }
  return latest;
}

const costFormat = new Intl.NumberFormat("en", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});

/** Null when OpenCode reports no cost, as with a subscription. */
export function formatCost(cost: number): string | null {
  return Number.isFinite(cost) && cost > 0 ? costFormat.format(cost) : null;
}

const tokenFormat = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function formatTokens(count: number): string {
  return tokenFormat.format(count).replace("K", "k");
}

export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  if (safe < 1000) return `${(safe / 1000).toFixed(1)}s`;
  const seconds = Math.floor(safe / 1000);
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export interface ParsedModel {
  readonly provider: string | null;
  readonly model: string;
  readonly effort: string | null;
}

/** Splits `provider/model#effort` into structured dashboard fields. */
export function parseModel(raw: string | undefined): ParsedModel {
  if (!raw) return { provider: null, model: "Default", effort: null };
  const hash = raw.indexOf("#");
  const head = hash === -1 ? raw : raw.slice(0, hash);
  const effort = hash === -1 ? null : raw.slice(hash + 1) || null;
  const slash = head.indexOf("/");
  if (slash === -1) return { provider: null, model: head || "Default", effort };
  const provider = head.slice(0, slash) || null;
  const model = head.slice(slash + 1) || head;
  return { provider, model, effort };
}

/** The final path segment of a directory path for compact display. */
export function basenameOf(directory: string): string {
  return directory.split("/").filter(Boolean).at(-1) ?? directory;
}

/** A finished tool call's input and output no longer change. */
export function isFinishedTool(status: ToolCallStatus): boolean {
  return status === "completed" || status === "error";
}

/** A loaded copy of a running call is no use once a newer view of it shows it has moved on. */
export function isCurrentCopy(copy: ToolCallView, latest: ToolCallView): boolean {
  return isFinishedTool(copy.status) || copy.status === latest.status;
}

export function isTerminalState(state: RunState): boolean {
  return TERMINAL_STATES.has(state);
}

/**
 * Nothing more can happen to the turn. A prompt the session stopped before is still in OpenCode's
 * inbox: it can be withdrawn, and can still run.
 */
export function isSettledTurn(turn: {
  readonly state: RunState;
  readonly queued?: boolean | undefined;
}): boolean {
  return isTerminalState(turn.state) && !turn.queued;
}
