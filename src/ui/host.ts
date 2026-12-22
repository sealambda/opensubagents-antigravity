// SPDX-License-Identifier: MPL-2.0
// What the view and its host say to each other: the types, limits and stateless helpers of it.
import type { App, McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { PERMANENT_ERROR_TAGS, SERVER_NAME } from "../shared/constants.js";
import {
  StartOutputSchema,
  type StatusDetailOutput,
  type StatusInput,
  type StatusOutput,
  StatusOutputSchema,
  type ToolCallView,
} from "../shared/schema.js";
import { incarnationOf } from "./helpers.js";

/** The part of `App` that following a turn needs. */
export type HostApp = Pick<
  App,
  | "addEventListener"
  | "removeEventListener"
  | "callServerTool"
  | "openLink"
  | "request"
  | "sendMessage"
  | "getHostCapabilities"
  | "getHostContext"
>;

/** The permanent screen reader regions of the document. */
export interface LiveRegions {
  readonly status: HTMLElement;
  readonly alert: HTMLElement;
}

export type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;
export type Theme = NonNullable<McpUiHostContext["theme"]>;

/** The turn identity carried by the `start`, `wait` and `cancel` results. */
export const TurnResultSchema = z.object({
  sessionID: StartOutputSchema.shape.sessionID,
  messageID: StartOutputSchema.shape.messageID.nullish(),
  conversationID: StartOutputSchema.shape.conversationID,
});
export const OpenFileResultSchema = z.looseObject({ isError: z.boolean().optional() });

export const WAITING = "Waiting for OpenCode…";
/** Sent as the reader, so that the agent's `status` result scopes the side pane. */
export const SHOW_SUBAGENTS_PROMPT =
  "Show this conversation's OpenCode subagents by calling status({}).";
export const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
/** Consecutive failed reads before updates halt and offer to reconnect. */
export const MAX_READ_ATTEMPTS = 8;
/** How often the relative times of the session list are redrawn. */
export const RAIL_TICK_MS = 15_000;
/** A read that failed because the selected session no longer exists or is not ours. */
export const SESSION_GONE = /^(?:SessionAccessError|SessionNotFoundError)(?::|\b)/;
/** A read that failed because OpenCode has no such turn, as after cancelling a queued one. */
export const TURN_GONE = /^UnknownTurnError(?::|\b)/;

class PermanentError extends Error {}

/**
 * Logs an unexpected host or decode failure. The host may keep its console, so only a fixed code
 * goes there, never an error or a payload.
 */
export function report(
  code: "host_connect_failed" | "invalid_tool_result" | "invalid_status_response",
): void {
  console.error(`[${SERVER_NAME}]`, code);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function codeOf(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

/** Retrying cannot help: the read itself is refused or unreadable. */
export function isPermanent(error: unknown): boolean {
  const code = codeOf(error);
  return error instanceof PermanentError || code === METHOD_NOT_FOUND || code === INVALID_PARAMS;
}

export function toolErrorText(result: ToolResult): string {
  const text = result.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
  return text || "The OpenCode tool call failed without a message.";
}

/** A `status` call and the mode of the result it must return. */
export interface Read<Mode extends StatusOutput["mode"]> {
  readonly mode: Mode;
  readonly input: StatusInput;
}

function hasMode<Mode extends StatusOutput["mode"]>(
  output: StatusOutput,
  mode: Mode,
): output is Extract<StatusOutput, { mode: Mode }> {
  return output.mode === mode;
}

export async function fetchStatus<Mode extends StatusOutput["mode"]>(
  app: HostApp,
  { mode, input }: Read<Mode>,
  signal: AbortSignal,
): Promise<Extract<StatusOutput, { mode: Mode }>> {
  const result = await app.callServerTool({ name: "status", arguments: { ...input } }, { signal });
  if (result.isError) {
    const text = toolErrorText(result);
    const permanent = PERMANENT_ERROR_TAGS.some((tag) => text.startsWith(`${tag}:`));
    throw permanent ? new PermanentError(text) : new Error(text);
  }
  const output = StatusOutputSchema.safeParse(result.structuredContent);
  if (!output.success) {
    // A read that nobody waits for any more, as after teardown, is not worth a report.
    if (!signal.aborted) report("invalid_status_response");
    throw new PermanentError(`Unexpected status payload:\n${z.prettifyError(output.error)}`);
  }
  if (!hasMode(output.data, mode)) throw new PermanentError(`status returned no ${mode} result`);
  return output.data;
}

export function turnKey(turn: {
  readonly sessionID: string;
  readonly messageID: string | null;
  readonly incarnation: string;
}): string {
  return `${turn.sessionID}:${turn.messageID}:${turn.incarnation}`;
}

export function detailKey(detail: StatusDetailOutput): string {
  return turnKey({ ...detail, incarnation: incarnationOf(detail) });
}

/** A copy whose patches cannot be opened, for when no workspace vouches for their links. */
export function withoutPatchLinks(tool: ToolCallView): ToolCallView {
  return tool.patches
    ? { ...tool, patches: tool.patches.map((patch) => ({ ...patch, fileUri: null })) }
    : tool;
}

/** Waits `ms`, or less if `signal` aborts first. */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
