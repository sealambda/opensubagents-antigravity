// SPDX-License-Identifier: MPL-2.0
import { readFile } from "node:fs/promises";
import path from "node:path";
import { registerAppResource, registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  Cause,
  Clock,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Option,
  Predicate,
  Result,
} from "effect";
import {
  APP_MIME_TYPE,
  APP_URI,
  AUX_PANE_TITLE,
  CONVERSATION_META_KEY,
  LOG_LEVEL_ENV_KEY,
  MAX_CALL_TOOL_RESULT_BYTES,
  MAX_RESULT_BYTES,
  MAX_TOOL_SUMMARY_CHARS,
  PANE_URI,
  ROOT_CONVERSATION_META_KEY,
  SERVER_NAME,
  SERVER_VERSION,
  TERMINAL_STATES,
} from "../shared/constants.js";
import type { OpenCodeGateway } from "../shared/contracts.js";
import {
  CancelInputSchema,
  type CancelOutput,
  type SessionSummary,
  type StartInput,
  StartInputSchema,
  type StartOutput,
  type StatusDetailOutput,
  type StatusInput,
  StatusInputSchema,
  type StatusOutput,
  type ToolCallView,
  WaitInputSchema,
  type WaitOutput,
} from "../shared/schema.js";
import { cancelTurn, getStatus, type HandlerError, startTurn, waitForTurn } from "./handlers.js";
import { type LogFields, logEvent, logEventNow, loggingLayer, parseLogLevel } from "./logging.js";
import { byteLength, clip, headAndTail, largestFitting } from "./validation.js";

const STATUS_TEXT_CHARS = 2_000;
const SUMMARY_MAX_FILES = 50;
// At `MAX_TOOL_SUMMARY_CHARS`, these leave room for the changed files, so that only prose is cut.
const SUMMARY_PENDING_CHARS = MAX_TOOL_SUMMARY_CHARS / 2;
const SUMMARY_REQUEST_CHARS = 400;
const SUMMARY_PATH_CHARS = 200;
const SUMMARY_ERROR_CHARS = 2_000;
/** What an error keeps however little room there is. */
const SUMMARY_MIN_ERROR_CHARS = 200;
const OVERSIZE_EXCERPT_CHARS = 500;

/**
 * The plain text of a result: a string is cut in the middle, while a function chooses what to give
 * up to take about `maxChars` characters.
 */
type Summary = string | ((maxChars: number) => string);

/** A tool result whose whole serialized form stays within the envelope budget. */
function boundedResult(summary: Summary, rest: Omit<CallToolResult, "content">): CallToolResult {
  const render =
    typeof summary === "string" ? (keep: number) => headAndTail(summary, keep) : summary;
  const most =
    typeof summary === "string"
      ? Math.min(summary.length, MAX_TOOL_SUMMARY_CHARS)
      : MAX_TOOL_SUMMARY_CHARS;
  const build = (keep: number): CallToolResult => ({
    ...rest,
    content: [{ type: "text", text: render(keep) }],
  });
  const fits = (result: CallToolResult) => byteLength(result) <= MAX_CALL_TOOL_RESULT_BYTES;
  const result = largestFitting(most, build, fits);
  if (fits(result)) return result;
  const excerpt = render(OVERSIZE_EXCERPT_CHARS);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `ResultTooLarge: call status with a smaller maxBytes or includeDiff false.\n${excerpt}`,
      },
    ],
  };
}

const UNSCOPED_NOTICE =
  "scoped: false — the host sent no conversation ID, so no sessions are listed. Pass sessionID to read one.";

/** The characters `lines` take, counting a line break each. */
const sizeOf = (lines: readonly string[]): number =>
  lines.reduce((total, line) => total + line.length + 1, 0);

/** The leading lines that fit in `room` characters. */
function fittingLines(lines: readonly string[], room: number): readonly string[] {
  let count = 0;
  while (count < lines.length && sizeOf(lines.slice(0, count + 1)) <= room) count++;
  return lines.slice(0, count);
}

/** Says how many entries of a kind the text summary leaves out. */
const omitted = (count: number, what: string): string[] =>
  count > 0 ? [`${count} more ${what} omitted from text summary.`] : [];

/**
 * The requests that block the turn, one entry each, as many whole ones as fit in `room`, and how
 * many of each are not shown.
 */
function describePending(turn: WaitOutput | StatusDetailOutput, room: number): string[] {
  const line = (head: string, detail: string | undefined) =>
    clip([head, detail].filter(Boolean).join(" — "), SUMMARY_REQUEST_CHARS);
  const permissions = turn.pendingPermissions.map(({ action, resource, message }) =>
    line(`Needs permission: ${action} ${resource}`, message),
  );
  const forms = turn.pendingForms.map(({ title, description }) =>
    line(`Needs an answer: ${title}`, description),
  );
  // Each kind is promised half of the room, and takes what the other leaves.
  const reserved = sizeOf(fittingLines(forms, room / 2));
  const shownPermissions = fittingLines(permissions, room - reserved);
  const shownForms = fittingLines(forms, room - sizeOf(shownPermissions));
  return [
    ...shownPermissions,
    ...shownForms,
    ...omitted(
      permissions.length - shownPermissions.length + (turn.omittedPermissionCount ?? 0),
      "permission request(s)",
    ),
    ...omitted(forms.length - shownForms.length + (turn.omittedFormCount ?? 0), "question(s)"),
  ];
}

interface TurnContext {
  /** Lines that open the summary and are never cut. */
  readonly notices?: readonly string[];
  /** A session list under its heading, cut from its end. */
  readonly sessions?: readonly string[];
  /** Lines that follow the turn and are never cut. */
  readonly trailer?: readonly string[];
  readonly prose: string;
}

/**
 * A turn's summary. Identity and state are always said. Pending requests get room first, as whole
 * entries, then the error, the changed files, the sessions and last the prose.
 */
function describeTurn(
  turn: WaitOutput | StatusDetailOutput,
  { notices = [], sessions = [], trailer = [], prose }: TurnContext,
): (maxChars: number) => string {
  return (maxChars) => {
    const title = "title" in turn && turn.title !== "" ? ` (${turn.title})` : "";
    const [heading, ...rows] = sessions;
    const opening = [...notices, ...(heading === undefined ? [] : [heading])];
    // Named in full: a caller that asked without a `messageID` has no other way to learn it.
    const removal =
      turn.messageID === null
        ? "cancel removes it."
        : `Call cancel({ sessionID: "${turn.sessionID}", messageID: "${turn.messageID}" }) to remove it.`;
    const identity = [
      `Session ${turn.sessionID}${title}: ${turn.state}`,
      ...(turn.retry === undefined
        ? []
        : [
            `Provider retry: attempt ${turn.retry.attempt}, next at ${new Date(turn.retry.at).toISOString()} (afterRetryAt: ${turn.retry.at}).`,
          ]),
      ...(turn.queued
        ? [
            TERMINAL_STATES.has(turn.state)
              ? `Still queued and not run: the session stopped first. ${removal}`
              : "Queued behind an earlier turn.",
          ]
        : []),
    ];
    const omittedTools = turn.omittedToolCount ?? 0;
    const totalTools = turn.tools.length + omittedTools;
    const calls =
      omittedTools > 0
        ? `${totalTools} tool call(s) (${omittedTools} omitted)`
        : `${totalTools} tool call(s)`;
    const fileCount = turn.diffs.length + (turn.omittedDiffCount ?? 0);
    const moreFiles = (shown: number) =>
      fileCount > shown ? [`...and ${fileCount - shown} more files`] : [];
    const notes = [
      ...(turn.diffFailed
        ? [
            "Changed files could not be read in time or failed; retry status({ sessionID, messageID }) or check git diff in the directory.",
          ]
        : []),
      ...(turn.truncated ? ["Some output was omitted; call status for more."] : []),
      ...trailer,
    ];
    let room =
      maxChars -
      sizeOf([
        ...opening,
        ...omitted(rows.length, "session(s)"),
        ...identity,
        calls,
        ...moreFiles(0),
        ...notes,
      ]);
    /** Takes `lines` out of the room left. */
    const take = <A extends readonly string[]>(lines: A): A => {
      room -= sizeOf(lines);
      return lines;
    };
    const pendingRoom = Math.min(SUMMARY_PENDING_CHARS, room - sizeOf(describePending(turn, 0)));
    const pending = take(describePending(turn, pendingRoom));
    // 24: the label, its HTTP status and what `headAndTail` adds.
    const errorChars = Math.max(SUMMARY_MIN_ERROR_CHARS, Math.min(SUMMARY_ERROR_CHARS, room - 24));
    const label = turn.errorStatus === undefined ? "Error" : `Error (HTTP ${turn.errorStatus})`;
    const error = take(
      turn.error === null ? [] : [`${label}: ${headAndTail(turn.error, errorChars)}`],
    );
    const files = take(
      fittingLines(
        turn.diffs
          .slice(0, SUMMARY_MAX_FILES)
          .map(
            (diff) =>
              `${diff.status} ${clip(diff.file, SUMMARY_PATH_CHARS)} +${diff.additions} -${diff.deletions}`,
          ),
        room,
      ),
    );
    const shownRows = fittingLines(rows, room);
    const header = [
      ...opening,
      ...shownRows,
      ...omitted(rows.length - shownRows.length, "session(s)"),
      ...identity,
      ...pending,
      calls,
      ...files,
      ...moreFiles(files.length),
      ...error,
      ...notes,
    ].join("\n");
    // 4: the line break before the prose, and the three characters `headAndTail` adds.
    const tail = headAndTail(prose, Math.max(0, maxChars - header.length - 4));
    return [header, tail].filter(Boolean).join("\n");
  };
}

const describeWait = (turn: WaitOutput): Summary =>
  describeTurn(turn, {
    notices: [
      ...(turn.timedOut ? ["Timed out; call wait again."] : []),
      ...(!turn.timedOut && turn.state === "retrying" && turn.retry !== undefined
        ? [
            `The provider retry is stalled. Call cancel to ${turn.queued ? "withdraw the queued prompt" : "stop the turn"}, or wait with afterRetryAt: ${turn.retry.at} to keep waiting.`,
          ]
        : []),
    ],
    prose: turn.text,
  });

function describeStart({
  messageID,
  sessionID,
  state,
  queued,
  model,
  directory,
}: StartOutput): string {
  if (queued && TERMINAL_STATES.has(state)) {
    return `Turn ${messageID} in session ${sessionID} is still queued and has not run (session ${state}). Call cancel before resending.`;
  }
  switch (state) {
    case "running":
      if (queued) {
        return `Turn ${messageID} in session ${sessionID} is queued behind an earlier turn in ${directory}. Call wait with this messageID.`;
      }
      return `Started turn ${messageID} in session ${sessionID} with ${model} in ${directory}.`;
    case "retrying":
      if (queued) {
        return `Turn ${messageID} in session ${sessionID} is queued behind a retrying turn in ${directory}. Call wait or status with this messageID.`;
      }
      return `Turn ${messageID} in session ${sessionID} is retrying after a provider error in ${directory}. Call wait or status with this messageID.`;
    case "needs_input":
      return `Turn ${messageID} in session ${sessionID} is waiting for user input (needs_input) in ${directory}. Call wait or status for pending requests.`;
    default:
      return `Turn ${messageID} in session ${sessionID} has already ended (${state}). Call status({ sessionID: "${sessionID}", messageID: "${messageID}" }) to inspect it.`;
  }
}

function describeSessions(sessions: readonly SessionSummary[]): string[] {
  return [
    `${sessions.length} session(s)`,
    ...sessions.map(({ sessionID, state, title, directory, error }) => {
      const line = `${sessionID} ${state} ${title} (${directory})`;
      return error === undefined ? line : `${line}: ${error}`;
    }),
  ];
}

function describeDetail(
  detail: StatusDetailOutput,
  notices: readonly string[] = [],
  sessions: readonly string[] = [],
): Summary {
  return describeTurn(detail, {
    notices,
    sessions,
    trailer: [`Version ${detail.version}${detail.unchanged ? " (unchanged)" : ""}`],
    prose: detail.text.slice(-STATUS_TEXT_CHARS).toWellFormed(),
  });
}

function describeStatus(status: StatusOutput): Summary {
  switch (status.mode) {
    case "list":
      return status.scoped
        ? [...describeSessions(status.sessions), `Version ${status.version}`].join("\n")
        : UNSCOPED_NOTICE;
    case "watch": {
      const notices = [
        ...(status.scoped ? [] : [UNSCOPED_NOTICE]),
        ...(status.unchanged ? ["Unchanged."] : []),
      ];
      const sessions =
        status.listChanged && status.sessions ? describeSessions(status.sessions) : [];
      return status.detail
        ? describeDetail(status.detail, notices, sessions)
        : [...notices, ...sessions].join("\n");
    }
    case "tool":
      return describeTool(status.tool);
    case "detail":
      return describeDetail(status);
  }
}

function describeTool({ name, id, status, clipped, upstreamTruncated }: ToolCallView): string {
  const tool = `Tool ${name} (${id}) [${status}]`;
  if (clipped && upstreamTruncated) {
    return `${tool}: truncated upstream by OpenCode and clipped to fit response budget.`;
  }
  if (clipped) {
    return `${tool}: output clipped to fit response budget; pass a larger maxBytes (up to ${MAX_RESULT_BYTES}) or inspect in OpenCode.`;
  }
  if (upstreamTruncated) {
    return `${tool}: output was truncated upstream by OpenCode (exceeded tool output limit).`;
  }
  return `${tool}: full output attached in structuredContent.`;
}

function describeCancel({ messageID, outcome, state }: CancelOutput): string {
  const summary = `Turn ${messageID}: ${outcome} (${state}).`;
  return outcome === "interrupt_requested"
    ? `${summary} OpenCode accepted the interrupt but has not recorded that the turn stopped; call wait or status to confirm.`
    : summary;
}

/** The conversations the host says this call belongs to. */
function conversationsOf({ _meta }: { readonly _meta?: Record<string, unknown> | undefined }) {
  const read = (key: string) => {
    const value = _meta?.[key];
    return typeof value === "string" ? value.trim() || undefined : undefined;
  };
  return {
    rootConversationID: read(ROOT_CONVERSATION_META_KEY),
    fallbackConversationID: read(CONVERSATION_META_KEY),
  };
}

interface ToolExtra {
  readonly signal: AbortSignal;
  readonly _meta?: Record<string, unknown> | undefined;
}

type ToolName = "start" | "status" | "wait" | "cancel";

/** A tool's output and the MCP result made from it, which is an error if the output did not fit. */
interface Delivered {
  readonly value: Record<string, unknown>;
  readonly result: CallToolResult;
}

/** Candidates for the log line; the logger drops whatever is not a safe value. */
function outputFields(value: Record<string, unknown>): LogFields {
  // A watch carries the turn it reports on one level down.
  const turn = Predicate.isObject(value["detail"]) ? { ...value, ...value["detail"] } : value;
  const toolCall = turn["tool"];
  return {
    mode: value["mode"],
    scoped: turn["scoped"],
    sessionID: turn["sessionID"],
    messageID: turn["messageID"],
    toolID: Predicate.isObject(toolCall) ? toolCall["id"] : undefined,
    state: turn["state"],
    errorStatus: turn["errorStatus"],
    outcome: turn["outcome"],
    timedOut: turn["timedOut"],
    truncated: turn["truncated"],
    diffFailed: turn["diffFailed"],
    omittedPermissionCount: turn["omittedPermissionCount"],
    omittedFormCount: turn["omittedFormCount"],
    omittedDiffCount: turn["omittedDiffCount"],
  };
}

type CallFields = { readonly tool: ToolName; readonly durationMs: number };

function logSuccess(
  tool: ToolName,
  { value, result }: Delivered,
  common: CallFields & { readonly hasConversationMeta: boolean },
) {
  const fields = outputFields(value);
  const tooLarge = result.isError === true;
  const degraded =
    tooLarge ||
    fields.outcome === "interrupt_requested" ||
    fields.diffFailed === true ||
    Number(fields.omittedPermissionCount ?? 0) > 0 ||
    Number(fields.omittedFormCount ?? 0) > 0;
  // `status` is polled, so its routine reads stay out of the default level.
  const routine = tool === "status" ? "Debug" : "Info";
  return logEvent(degraded ? "Warn" : routine, "tool.completed", {
    ...fields,
    ...common,
    ...(tooLarge ? { errorTag: "ResultTooLarge" } : {}),
  });
}

function logFailure(tool: ToolName, cause: Cause.Cause<HandlerError>, common: CallFields) {
  if (Cause.hasInterruptsOnly(cause)) {
    return logEvent(tool === "status" ? "Debug" : "Info", "tool.interrupted", common);
  }
  const error = Cause.findErrorOption(cause);
  if (!Cause.hasDies(cause) && Option.isSome(error)) {
    return logEvent("Warn", "tool.failed", { ...common, errorTag: error.value._tag });
  }
  const defect = Cause.findDefect(cause);
  const errorName =
    Result.isSuccess(defect) && defect.success instanceof Error ? defect.success.name : undefined;
  return logEvent("Error", "tool.defect", { ...common, errorName });
}

/** Logs how a tool call ended, once, while its failure is still typed. */
const logged =
  (tool: ToolName, hasConversationMeta: boolean) =>
  <A extends Delivered, R>(effect: Effect.Effect<A, HandlerError, R>) =>
    Effect.flatMap(Clock.currentTimeMillis, (startedAt) =>
      effect.pipe(
        Effect.onExit((exit) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) => {
            const common = { tool, durationMs: Math.max(0, now - startedAt) };
            return Exit.isSuccess(exit)
              ? logSuccess(tool, exit.value, { ...common, hasConversationMeta })
              : logFailure(tool, exit.cause, common);
          }),
        ),
      ),
    );

export interface OpenCodeMcpServer {
  readonly server: McpServer;
  /** Closes the transport and releases the gateway; safe to call more than once. */
  readonly dispose: () => Promise<void>;
}

export function createMcpServer(
  gatewayLayer: Layer.Layer<OpenCodeGateway>,
  appHtmlPath?: string,
): OpenCodeMcpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  // `provideMerge`, so that the gateway is built and run with the stderr logger.
  const runtime = ManagedRuntime.make(gatewayLayer.pipe(Layer.provideMerge(loggingLayer)));
  if (parseLogLevel(process.env[LOG_LEVEL_ENV_KEY]).invalid) {
    logEventNow("Warn", "log.invalid_level");
  }

  const run = <A extends Record<string, unknown>>(
    tool: ToolName,
    effect: Effect.Effect<A, HandlerError, OpenCodeGateway>,
    summarize: (value: A) => Summary,
    extra: ToolExtra,
  ): Promise<CallToolResult> => {
    const { rootConversationID, fallbackConversationID } = conversationsOf(extra);
    return runtime.runPromise(
      effect.pipe(
        Effect.map((value) => ({
          value,
          result: boundedResult(summarize(value), { structuredContent: value }),
        })),
        logged(tool, (rootConversationID ?? fallbackConversationID) !== undefined),
        Effect.map(({ result }) => result),
        Effect.catch((error) =>
          Effect.succeed(boundedResult(`${error._tag}: ${error.message}`, { isError: true })),
        ),
        Effect.catchDefect((defect) =>
          Effect.succeed(boundedResult(`Internal error: ${String(defect)}`, { isError: true })),
        ),
      ),
      { signal: extra.signal },
    );
  };

  // Hosts read this from the content item and fall back to the listing, so both carry it.
  // Inline cards ask the host for a single outer frame and grow in the chat flow; the side pane
  // fills its container without an extra frame.
  const cardResourceMeta = {
    ui: { permissions: { clipboardWrite: {} }, prefersBorder: true },
    "com.google.antigravity/ui": { scrollable: false },
  };
  const paneResourceMeta = {
    ui: { permissions: { clipboardWrite: {} }, prefersBorder: false },
  };
  const readAppHtml = () =>
    readFile(appHtmlPath ?? path.resolve(import.meta.dirname, "app.html"), "utf8");
  for (const [name, uri, meta] of [
    ["OpenCode subagent card", APP_URI, cardResourceMeta],
    ["OpenCode subagents pane", PANE_URI, paneResourceMeta],
  ] as const) {
    registerAppResource(server, name, uri, { _meta: meta }, async () => ({
      contents: [{ uri, mimeType: APP_MIME_TYPE, text: await readAppHtml(), _meta: meta }],
    }));
  }

  registerAppTool(
    server,
    "start",
    {
      title: "Delegate to OpenCode",
      description:
        "Start an OpenCode subagent turn and return at once. Keep the returned sessionID and messageID for wait, status and cancel.",
      inputSchema: StartInputSchema,
      _meta: { ui: { resourceUri: APP_URI } },
    },
    (input: StartInput, extra: ToolExtra) => {
      const { rootConversationID, fallbackConversationID } = conversationsOf(extra);
      return run(
        "start",
        startTurn(input, rootConversationID, fallbackConversationID),
        describeStart,
        extra,
      );
    },
  );

  registerAppTool(
    server,
    "status",
    {
      title: AUX_PANE_TITLE,
      description:
        "Show a turn's progress, or list this conversation's sessions when sessionID is omitted. Pass messageID to scope to one turn, and toolID to read one tool call in full.",
      inputSchema: StatusInputSchema,
      annotations: { readOnlyHint: true },
      _meta: {
        ui: { resourceUri: PANE_URI },
        "com.google.antigravity/ui": {
          entrypoints: [{ type: "aux_pane", title: AUX_PANE_TITLE }],
        },
      },
    },
    (input: StatusInput, extra: ToolExtra) => {
      const { rootConversationID, fallbackConversationID } = conversationsOf(extra);
      return run(
        "status",
        getStatus(input, rootConversationID, fallbackConversationID),
        describeStatus,
        extra,
      );
    },
  );

  server.registerTool(
    "wait",
    {
      title: "Wait for OpenCode",
      description:
        "Block until a turn finishes, needs input or stalls on provider retries, then return its result. Always pass the messageID from start: without it, a call made right after start can report the previous turn.",
      inputSchema: WaitInputSchema,
      annotations: { readOnlyHint: true },
    },
    (input, extra) => run("wait", waitForTurn(input), describeWait, extra),
  );

  server.registerTool(
    "cancel",
    {
      title: "Cancel OpenCode turn",
      description:
        "Cancel one turn. A messageID still queued is removed from the queue, without interrupting the running turn or touching other queued prompts. Otherwise the session is interrupted only if messageID is still the active turn: nothing happens if a later turn or execution was delivered after it, or a waiting prompt was sent at or after it (stale_turn), or else if the turn already finished (already_completed). Calls to start and cancel are serialized per session within this MCP server process only, and the turn is checked again right before interrupting. OpenCode interrupts a whole session, though, so a turn started in that instant by another plugin process or an external OpenCode client such as the TUI can be stopped instead. interrupt_requested means OpenCode accepted the request but has not recorded a stop. Optionally pass expectedTurnToken, the turnToken status returned for the turn: if a different prompt holds the messageID by now, nothing is cancelled or interrupted (stale_turn).",
      inputSchema: CancelInputSchema,
    },
    (input, extra) => run("cancel", cancelTurn(input), describeCancel, extra),
  );

  let disposed: Promise<void> | undefined;
  const dispose = () => {
    disposed ??= server.close().finally(() => runtime.dispose());
    return disposed;
  };

  return { server, dispose };
}
