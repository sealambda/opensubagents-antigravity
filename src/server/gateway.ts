// SPDX-License-Identifier: MPL-2.0
import path from "node:path";
import {
  ClientError,
  type FormInfo,
  isLocationNotFoundError,
  isServiceUnavailableError,
  isSessionNotFoundError,
  isUnauthorizedError,
  OpenCode,
  type OpenCodeClient,
  type SessionInfo,
  type SessionMessageAssistantRetry,
  type SessionMessageAssistantTool,
  type SessionMessageCompaction,
  type SessionMessageInfo,
  type SessionStructuredError,
} from "@opencode/client";
import { type EnsureOptions, Service } from "@opencode/client/service";
import { Clock, Effect, Layer, Predicate } from "effect";
import { z } from "zod";
import {
  DEFAULT_DIFF_CONTEXT_LINES,
  MANAGED_BY_KEY,
  MAX_RETRY_MESSAGE_CHARS,
  MAX_RETRY_TYPE_CHARS,
  MAX_SESSION_ERROR_CHARS,
  PROMPT_HASH_METADATA_KEY,
  ROOT_CONVERSATION_METADATA_KEY,
  SENT_AT_METADATA_KEY,
  TERMINAL_STATES,
} from "../shared/constants.js";
import {
  type HeldPrompt,
  type ListMessagesOptions,
  OpenCodeGateway,
  type OpenCodeGatewayApi,
  type RawSession,
  type RawTurnMessage,
} from "../shared/contracts.js";
import type {
  FileDiffView,
  PendingFormView,
  RetryView,
  RunState,
  SessionSummary,
  ToolCallView,
  TurnNoticePart,
  TurnPart,
} from "../shared/schema.js";
import { cleanSessionTitle } from "../shared/title.js";
import { OpenCodeServiceError, SessionNotFoundError, UpstreamProtocolError } from "./errors.js";
import { logEvent } from "./logging.js";
import {
  belongsToConversation,
  clip,
  directoryAt,
  newestPromptIndex,
  resolveWorkspaceFileUri,
  restartedSince,
  retryOf,
  stepStoppedAt,
  summaryState,
  textOf,
  toolsOf,
  trimTool,
  turnEnd,
  userPart,
} from "./validation.js";

const SERVICE_HINT = "Ensure OpenCode v2 is installed and run `opencode` once in a terminal.";
/** Largest page the message endpoint accepts. */
const MESSAGE_PAGE_SIZE = 200;
const SESSION_PAGE_SIZE = 100;
/** Bounds the search for a conversation's sessions among all of the user's. */
const SESSION_MAX_PAGES = 10;
/** Sessions read at once while listing. */
const SESSION_CONCURRENCY = 6;
/** File paths resolved at once. */
const FILE_CONCURRENCY = 8;
const TOOL_IO_CHARS = 8_000;
const PATCH_PREVIEW_CHARS = 16_000;
const SUMMARY_CHARS = 200;
const SUMMARY_KEYS = ["command", "filePath", "path", "pattern"];
/** How much of a provider's error body explains a message that says nothing by itself. */
const ERROR_BODY_CHARS = 300;
/** Messages that only restate that a request failed, the empty one included. */
const GENERIC_ERROR =
  /^(?:(?:provider )?(?:request|api call) failed(?: with status(?: code)? \d{3})?|(?:unknown|provider|upstream|internal server) error|bad request|too many requests|(?:http |status )?(?:error )?\d{3})?[.!]?$/i;
/** Tools that report the files they changed in `metadata.files`. */
const PATCHING_TOOLS = new Set(["edit", "patch"]);

interface Connection {
  readonly url: string;
  readonly client: OpenCodeClient;
}

async function openConnection(options: EnsureOptions): Promise<Connection> {
  try {
    // No `version` requirement: a running service is reused, never replaced.
    const endpoint = await Service.ensure(options);
    const headers = Service.headers(endpoint);
    return {
      url: endpoint.url,
      client: OpenCode.make({ baseUrl: endpoint.url, ...(headers ? { headers } : {}) }),
    };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new OpenCodeServiceError({
      message: `Could not start or reach the OpenCode service: ${reason}. ${SERVICE_HINT}`,
      cause,
    });
  }
}

const isTransportFailure = (cause: unknown): boolean =>
  cause instanceof ClientError && cause.reason === "Transport";

/** A success that could not be read back: the request may have taken effect. */
const isUnreadable = (cause: unknown): boolean =>
  cause instanceof ClientError &&
  (cause.reason === "MalformedResponse" || cause.reason === "UnsupportedContentType");

/** Failures that a later attempt can get past. */
function isTransient(cause: unknown): boolean {
  if (isTransportFailure(cause) || isServiceUnavailableError(cause)) return true;
  if (!(cause instanceof ClientError)) return false;
  if (cause.reason === "SseEventTooLarge") return true;
  const status = Predicate.hasProperty(cause.cause, "status") ? cause.cause.status : undefined;
  return Predicate.isNumber(status) && status >= 500;
}

/**
 * A read can be repeated. A write cannot be assumed to be: its rejected password stays a definite
 * rejection, where a read's is retried once and then transient, since the service may have rotated it.
 */
type Access = "read" | "write";

function toDomainError(
  operation: string,
  cause: unknown,
  access: Access,
): OpenCodeServiceError | UpstreamProtocolError {
  if (cause instanceof OpenCodeServiceError) return cause;
  // Declared API errors are plain `{ _tag, message }` objects rather than Error instances.
  const reason = Predicate.hasProperty(cause, "message") ? String(cause.message) : String(cause);
  if (isTransient(cause) || (access === "read" && isUnauthorizedError(cause))) {
    return new OpenCodeServiceError({
      message: `OpenCode ${operation} failed: ${reason}. ${SERVICE_HINT}`,
      cause,
    });
  }
  return new UpstreamProtocolError({
    operation,
    message: `OpenCode ${operation} failed: ${reason}`,
    cause,
  });
}

const formatModel = (model: {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}): string =>
  `${model.providerID}/${model.id}${model.variant === undefined ? "" : `#${model.variant}`}`;

function toRawSession(info: SessionInfo): RawSession {
  const { time, tokens } = info;
  const managedBy = info.metadata?.[MANAGED_BY_KEY];
  const rootConversationID = info.metadata?.[ROOT_CONVERSATION_METADATA_KEY];
  return {
    id: info.id,
    title: cleanSessionTitle(info.title ?? "") || info.id,
    directory: info.location.directory,
    ...(info.model ? { model: formatModel(info.model) } : {}),
    ...(Predicate.isString(managedBy) ? { managedBy } : {}),
    ...(Predicate.isString(rootConversationID) ? { rootConversationID } : {}),
    ...(info.parentID ? { parentID: info.parentID } : {}),
    ...(info.fork ? { fork: true } : {}),
    ...(info.outcome ? { outcome: info.outcome } : {}),
    createdAt: time.created,
    updatedAt: time.updated,
    ...(time.busy === undefined ? {} : { busyAt: time.busy }),
    ...(time.idle === undefined ? {} : { idleAt: time.idle }),
    tokens: {
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      cacheRead: tokens.cache.read,
      cacheWrite: tokens.cache.write,
    },
    cost: info.cost,
  };
}

function toSessionSummary(
  session: RawSession,
  state: RunState,
  queuedAt: number | undefined,
): SessionSummary {
  const finished = TERMINAL_STATES.has(state);
  // A prompt can be queued before the session is busy with it, so `busyAt` may be an earlier turn's.
  const activeAt =
    queuedAt === undefined
      ? session.busyAt
      : session.busyAt === undefined
        ? queuedAt
        : Math.max(session.busyAt, queuedAt);
  return {
    sessionID: session.id,
    title: session.title,
    directory: session.directory,
    ...(session.model === undefined ? {} : { model: session.model }),
    state,
    createdAt: session.createdAt,
    activityAt: (finished ? session.idleAt : activeAt) ?? session.updatedAt,
    updatedAt: session.updatedAt,
  };
}

const byActivity = (left: SessionSummary, right: SessionSummary): number =>
  right.activityAt - left.activityAt;

/** Newest activity first, keeping every unfinished session and `limit` finished ones. */
function capFinished(summaries: readonly SessionSummary[], limit: number): SessionSummary[] {
  let finished = 0;
  return summaries
    .toSorted(byActivity)
    .filter((summary) => !TERMINAL_STATES.has(summary.state) || ++finished <= limit);
}

function summarize(input: Readonly<Record<string, unknown>>): string | undefined {
  for (const key of SUMMARY_KEYS) {
    const value = input[key];
    if (Predicate.isString(value) && value !== "") return clip(value, SUMMARY_CHARS);
  }
  return undefined;
}

/** Tool metadata is untyped in the client, so each entry is checked on its own. */
const ToolFileSchema = z.object({
  file: z.string().optional(),
  filePath: z.string().optional(),
  path: z.string().optional(),
  patch: z.string().optional(),
  diff: z.string().optional(),
  additions: z.number().catch(0),
  deletions: z.number().catch(0),
  status: z.string().catch("modified"),
});

/**
 * Adds each diff's workspace link, `null` for all when the workspace is unknown; `locate` turns its
 * `file` into a path.
 */
const linkFiles = (
  diffs: readonly FileDiffView[],
  locate: (file: string) => string,
  workspaceDir: string | undefined,
): Effect.Effect<FileDiffView[]> =>
  Effect.forEach(
    diffs,
    (diff) =>
      Effect.promise(async () => ({
        ...diff,
        fileUri:
          workspaceDir === undefined
            ? null
            : await resolveWorkspaceFileUri(locate(diff.file), workspaceDir),
      })),
    { concurrency: FILE_CONCURRENCY },
  );

/** Paths are relative to the session directory, absolute when outside it. */
const toPatches = Effect.fnUntraced(function* (files: unknown, workspaceDir: string | undefined) {
  if (!Array.isArray(files)) return [];
  const views = files.flatMap((entry): FileDiffView[] => {
    const { data } = ToolFileSchema.safeParse(entry);
    const file = data?.file ?? data?.filePath ?? data?.path;
    const patch = data?.patch ?? data?.diff;
    if (data === undefined || !file || patch === undefined) return [];
    const { status, additions, deletions } = data;
    return [{ file, status, additions, deletions, patch }];
  });
  return yield* linkFiles(views, (file) => file, workspaceDir);
});

const toToolView = Effect.fnUntraced(function* (
  { id: callID, name, state, time }: SessionMessageAssistantTool,
  assistantMessageID: string,
  workspaceDir: string | undefined,
  { fullToolIO, targetToolID }: ListMessagesOptions,
) {
  const content =
    state.status === "completed" || state.status === "error" ? (state.content ?? []) : [];
  const metadata = state.status === "streaming" ? undefined : state.metadata;
  const patches = PATCHING_TOOLS.has(name)
    ? yield* toPatches(metadata?.["files"], workspaceDir)
    : [];
  const output = content
    .map((part) => (part.type === "text" ? part.text : `[file: ${part.name ?? part.mime}]`))
    .join("\n");
  // OpenCode's call ID is unique within one assistant message only, and a turn has several.
  const id = `${assistantMessageID}:${callID}`;
  const view: ToolCallView = {
    id,
    name,
    status: state.status,
    summary: (Predicate.isString(state.input) ? undefined : summarize(state.input)) ?? name,
    input: Predicate.isString(state.input) ? state.input : JSON.stringify(state.input),
    ...(output === "" ? {} : { output }),
    ...(state.status === "error" ? { error: state.error.message } : {}),
    ...(patches.length === 0 ? {} : { patches }),
    ...(metadata?.["truncated"] ? { upstreamTruncated: true } : {}),
    startedAt: time.ran ?? time.created,
    ...(time.completed === undefined ? {} : { completedAt: time.completed }),
  };
  const full = fullToolIO && (targetToolID === undefined || targetToolID === id);
  return full ? view : trimTool(view, TOOL_IO_CHARS, PATCH_PREVIEW_CHARS);
});

/** The directories of a move; nothing for any other message. */
const moveOf = (message: SessionMessageInfo) =>
  message.type === "location-switched"
    ? {
        directory: message.location.directory,
        previousDirectory: message.previous?.location.directory,
      }
    : {};

/** The send time this plugin stored with a prompt; nothing for any other one. */
const sentAtOf = (metadata: Readonly<Record<string, unknown>> | undefined) => {
  const sentAt = metadata?.[SENT_AT_METADATA_KEY];
  return Predicate.isNumber(sentAt) ? { sentAt } : {};
};

/** A prompt's text and the hash stored with it; the client validates neither. */
const heldPromptOf = (
  text: unknown,
  metadata: Readonly<Record<string, unknown>> | undefined,
): HeldPrompt => {
  const promptHash = metadata?.[PROMPT_HASH_METADATA_KEY];
  return {
    ...(Predicate.isString(text) ? { promptText: text } : {}),
    ...(Predicate.isString(promptHash) ? { promptHash } : {}),
  };
};

/** The provider's reason, with the start of its response where the message alone gives none. */
function errorText({ message, response }: SessionStructuredError): string {
  const reason = message.trim();
  const body = response?.body.replace(/\s+/g, " ").trim();
  if (!body || !GENERIC_ERROR.test(reason)) return reason;
  const snippet = clip(body, ERROR_BODY_CHARS);
  return reason === "" ? snippet : `${reason}: ${snippet}`;
}

/** The HTTP status, if OpenCode recorded a usable one. */
const statusOf = ({ status }: SessionStructuredError): number | undefined =>
  Number.isInteger(status) ? status : undefined;

function errorOf(error: SessionStructuredError | undefined) {
  if (error === undefined) return {};
  const status = statusOf(error);
  return { error: errorText(error), ...(status === undefined ? {} : { errorStatus: status }) };
}

/** The client does not validate answers, so what the result schema requires is made sure of here. */
function toRetryView({ attempt, at, error }: SessionMessageAssistantRetry): RetryView {
  const status = statusOf(error);
  return {
    attempt: Math.max(1, Math.trunc(Number.isFinite(attempt) ? attempt : 1)),
    at: Number.isFinite(at) ? at : 0,
    message: clip(errorText(error), MAX_RETRY_MESSAGE_CHARS),
    type: clip(error.type, MAX_RETRY_TYPE_CHARS),
    ...(status === undefined ? {} : { status }),
  };
}

/** One line about an error, for a session list: at most `MAX_SESSION_ERROR_CHARS`. */
function errorSummary(message: string, status: number | undefined): string {
  const [line = ""] = message.split("\n", 1);
  const summary = status === undefined ? line : `HTTP ${status}: ${line}`;
  // One character is left for the ellipsis.
  return clip(summary, MAX_SESSION_ERROR_CHARS - 1);
}

/**
 * The summary of a session shown as running, given its newest message: it may wait on a retry or,
 * without an execution, have stopped on an error or during a retry that nothing is left to make.
 */
function withNewestStep(
  summary: SessionSummary,
  session: RawSession,
  newest: RawTurnMessage,
  active: boolean,
  now: number,
): SessionSummary {
  const at = stepStoppedAt(newest);
  const retry = retryOf(newest);
  if (at === undefined || (active && retry === undefined)) return summary;
  if (!active && restartedSince(session.busyAt, at, now)) return summary;
  const message = newest.error ?? retry?.message;
  const error =
    message === undefined
      ? {}
      : { error: errorSummary(message, newest.errorStatus ?? retry?.status) };
  return active
    ? { ...summary, ...error, state: "retrying" }
    : { ...summary, ...error, state: "failed", activityAt: at };
}

function compactionNotice(message: SessionMessageCompaction): TurnNoticePart {
  const notice: Pick<TurnNoticePart, "level" | "text"> =
    message.status === "failed"
      ? {
          level: "error",
          text: clip(
            `Context compaction failed: ${errorText(message.error)}`,
            MAX_RETRY_MESSAGE_CHARS,
          ),
        }
      : {
          level: "info",
          text: message.status === "running" ? "Compacting context…" : "Context compacted",
        };
  return { type: "notice", id: message.id, ...notice };
}

/** `withContent` false leaves an assistant message as a shell that only marks its place. */
const toTurnMessage = Effect.fnUntraced(function* (
  message: SessionMessageInfo,
  withContent: boolean,
  workspaceDir: string | undefined,
  options: ListMessagesOptions,
): Effect.fn.Return<RawTurnMessage> {
  const base = { id: message.id, type: message.type, createdAt: message.time.created };
  const empty = { parts: [], tools: [], text: "" };
  if (message.type === "assistant") {
    const parts: TurnPart[] = [];
    for (const [index, content] of (withContent ? message.content : []).entries()) {
      if (content.type === "text" && content.text !== "") {
        // Prefixed, so that it can never equal a tool's ID.
        parts.push({ type: "text", id: `text:${message.id}:${index}`, text: content.text });
      } else if (content.type === "tool") {
        const tool = yield* toToolView(content, message.id, workspaceDir, options);
        parts.push({ type: "tool", id: tool.id, tool });
      }
    }
    const tools = toolsOf(parts);
    return {
      ...base,
      parts,
      tools,
      text: textOf(parts),
      ...(message.retry ? { retry: toRetryView(message.retry) } : {}),
      ...errorOf(message.error),
      ...(message.time.completed === undefined ? {} : { completedAt: message.time.completed }),
      ...(message.finish === undefined ? {} : { finish: message.finish }),
      ...(tools.some((tool) => tool.clipped || tool.upstreamTruncated)
        ? { outputTruncated: true }
        : {}),
    };
  }
  if (message.type === "idle") {
    return { ...base, ...empty, outcome: message.outcome, ...errorOf(message.error) };
  }
  if (message.type === "compaction") {
    return {
      ...base,
      ...empty,
      parts: [compactionNotice(message)],
      compactionStatus: message.status,
      ...(message.status === "failed" ? errorOf(message.error) : {}),
    };
  }
  if (message.type === "user") {
    const sent = sentAtOf(message.metadata);
    const held = heldPromptOf(message.text, message.metadata);
    return {
      ...base,
      ...empty,
      ...sent,
      ...held,
      // Cheap, so every prompt has its part: a follow-up is shown outside its own turn too.
      parts:
        held.promptText === undefined
          ? []
          : [userPart(message.id, held.promptText, sent.sentAt ?? message.time.created)],
    };
  }
  return { ...base, ...empty, ...moveOf(message) };
});

/**
 * The messages of the turn opened by `messageID`, or of the newest delivered turn without one:
 * the only turn a caller reads content from. Without a `messageID` and without any prompt, all.
 */
function turnMessages(
  messages: readonly SessionMessageInfo[],
  outline: readonly Pick<RawTurnMessage, "type">[],
  messageID: string | undefined,
): ReadonlySet<SessionMessageInfo> {
  const start =
    messageID === undefined
      ? newestPromptIndex(outline)
      : messages.findLastIndex(({ id, type }) => type === "user" && id === messageID);
  // A named prompt that is not here is queued or unknown: no earlier turn's content is wanted.
  if (start === -1) return new Set(messageID === undefined ? messages : []);
  return new Set(messages.slice(start, turnEnd(outline, start)));
}

/** The question tool records the message that asked in `metadata.tool.messageID`. */
function toFormView({ id, title, metadata, fields }: FormInfo): PendingFormView {
  const description = fields[0]?.description;
  const tool = metadata?.["tool"];
  const messageID = Predicate.hasProperty(tool, "messageID") ? tool.messageID : undefined;
  return {
    id,
    title,
    ...(description === undefined ? {} : { description }),
    ...(Predicate.isString(messageID) ? { sourceMessageID: messageID } : {}),
  };
}

/** Events about a form nest the session inside it. */
function eventSessionID(data: unknown): string | undefined {
  const owner = Predicate.hasProperty(data, "form") ? data.form : data;
  const sessionID = Predicate.hasProperty(owner, "sessionID") ? owner.sessionID : undefined;
  return Predicate.isString(sessionID) ? sessionID : undefined;
}

async function fetchMessages(
  client: OpenCodeClient,
  sessionID: string,
  signal: AbortSignal,
): Promise<SessionMessageInfo[]> {
  let page = await client.message.list(
    { sessionID, limit: MESSAGE_PAGE_SIZE, order: "asc" },
    { signal },
  );
  const messages = [...page.data];
  // The cursor already encodes the order, and the API rejects both together.
  while (page.data.length === MESSAGE_PAGE_SIZE && page.cursor.next) {
    page = await client.message.list(
      { sessionID, limit: MESSAGE_PAGE_SIZE, cursor: page.cursor.next },
      { signal },
    );
    messages.push(...page.data);
  }
  return messages;
}

/**
 * The conversation's sessions among the newest of all, and every ID scanned to find them; the API
 * cannot filter by metadata itself.
 */
async function fetchSessions(
  client: OpenCodeClient,
  conversationID: string,
  signal: AbortSignal,
): Promise<{ readonly found: RawSession[]; readonly scanned: ReadonlySet<string> }> {
  const found: RawSession[] = [];
  const scanned = new Set<string>();
  let cursor: string | undefined;
  for (let pages = 0; pages < SESSION_MAX_PAGES; pages++) {
    const page = await client.session.list(
      { limit: SESSION_PAGE_SIZE, ...(cursor === undefined ? { order: "desc" } : { cursor }) },
      { signal },
    );
    for (const info of page.data) {
      scanned.add(info.id);
      const session = toRawSession(info);
      if (belongsToConversation(session, conversationID)) found.push(session);
    }
    cursor = page.cursor.next ?? undefined;
    if (page.data.length < SESSION_PAGE_SIZE || !cursor) break;
  }
  return { found, scanned };
}

function makeGateway(
  options: EnsureOptions,
  log: (effect: Effect.Effect<void>) => void,
): OpenCodeGatewayApi {
  let connection: Promise<Connection> | undefined;
  /** The last attempt to connect failed, so that retries are not reported as new failures. */
  let failing = false;
  /** Sessions whose missing directory was already reported: every list asks about them again. */
  const missingLocations = new Set<string>();

  const connect = (): Promise<Connection> => {
    if (connection) return connection;
    const pending = openConnection(options);
    connection = pending;
    pending.then(
      () => {
        failing = false;
        log(logEvent("Info", "service.connected"));
      },
      (error: unknown) => {
        // Never cache a failure, even when every caller has been interrupted.
        if (connection === pending) connection = undefined;
        const level = failing ? "Debug" : "Warn";
        failing = true;
        log(
          logEvent(level, "service.connect_failed", {
            errorTag: Predicate.hasProperty(error, "_tag") ? error._tag : undefined,
          }),
        );
      },
    );
    return pending;
  };

  const noteMissing = (cause: unknown, operation: string, sessionID: string): void => {
    if (!isLocationNotFoundError(cause)) return;
    const level = missingLocations.has(sessionID) ? "Debug" : "Warn";
    missingLocations.add(sessionID);
    log(logEvent(level, "location.not_found", { operation, sessionID }));
  };

  const attempt = async <A>(
    run: (connection: Connection, signal: AbortSignal) => Promise<A>,
    signal: AbortSignal,
  ): Promise<A> => {
    const current = connect();
    try {
      return await run(await current, signal);
    } catch (cause) {
      // Rediscover the service on the next attempt, e.g. after it restarted on a new port.
      // A rejected password is one of these: the service may have restarted with another.
      const lost =
        cause instanceof OpenCodeServiceError ||
        isTransportFailure(cause) ||
        isUnauthorizedError(cause) ||
        isServiceUnavailableError(cause);
      if (lost && !signal.aborted && connection === current) connection = undefined;
      throw cause;
    }
  };

  const call = <A>(
    operation: string,
    run: (connection: Connection, signal: AbortSignal) => Promise<A>,
    access: Access = "read",
  ): Effect.Effect<A, OpenCodeServiceError | UpstreamProtocolError> =>
    Effect.tryPromise({
      try: (signal) =>
        attempt(run, signal).catch((cause: unknown) => {
          if (access === "write" || signal.aborted || !isUnauthorizedError(cause)) throw cause;
          return attempt(run, signal);
        }),
      catch: (cause) => toDomainError(operation, cause, access),
    });

  /** `call` for an operation on one session, whose absence is an error of its own. */
  const callSession = <A>(
    operation: string,
    sessionID: string,
    run: (connection: Connection, signal: AbortSignal) => Promise<A>,
    access?: Access,
  ) =>
    call(operation, run, access).pipe(
      Effect.mapError((error) =>
        isSessionNotFoundError(error.cause)
          ? new SessionNotFoundError({
              sessionID,
              message: error.cause.message || "Session not found",
            })
          : error,
      ),
    );

  /**
   * Pending requests are listed per session: the global lists only cover one location. A session
   * deleted since it was listed, or whose directory is gone, such as a removed worktree, has none.
   * So unlike with `callSession`, a missing session is not an error here.
   */
  const listPending = <A>(
    operation: string,
    sessionID: string,
    run: (connection: Connection, signal: AbortSignal) => Promise<A[]>,
  ) =>
    call(operation, async (current, signal): Promise<A[]> => {
      try {
        return await run(current, signal);
      } catch (cause) {
        noteMissing(cause, operation, sessionID);
        if (isSessionNotFoundError(cause) || isLocationNotFoundError(cause)) return [];
        throw cause;
      }
    });

  const listPermissions = (sessionID: string) =>
    listPending("permission.list", sessionID, async ({ client }, signal) => {
      const requests = await client.permission.list({ sessionID }, { signal });
      return requests.map(({ id, action, resources, message, source }) => ({
        id,
        action,
        resource: resources.join(", "),
        ...(message === undefined ? {} : { message }),
        ...(source === undefined ? {} : { sourceMessageID: source.messageID }),
      }));
    });

  const listForms = (sessionID: string) =>
    listPending("session.form.list", sessionID, async ({ client }, signal) =>
      (await client.session.form.list({ sessionID }, { signal })).map(toFormView),
    );

  const listInbox = (sessionID: string) =>
    callSession("session.inbox.list", sessionID, async ({ client }, signal) => {
      const items = await client.session.inbox.list({ sessionID }, { signal });
      return items.map((item) => ({
        id: item.id,
        type: item.type,
        createdAt: item.time.created,
        // Optional for the same reason as in `sendPrompt`: the client does not validate answers.
        ...(item.type === "user"
          ? {
              ...sentAtOf(item.payload?.metadata),
              ...heldPromptOf(item.payload?.text, item.payload?.metadata),
            }
          : {}),
        ...(item.type === "move" ? { directory: item.payload?.location?.directory } : {}),
      }));
    });

  /** When the newest waiting prompt was queued; none waits for a session or directory that is gone. */
  const latestQueuedPromptAt = (sessionID: string) =>
    listInbox(sessionID).pipe(
      Effect.map((items) => {
        const queued = items.filter((item) => item.type === "user").map((item) => item.createdAt);
        return queued.length === 0 ? undefined : Math.max(...queued);
      }),
      Effect.catch((error) => {
        if (error._tag === "SessionNotFoundError") return Effect.succeed(undefined);
        noteMissing(error.cause, "session.inbox.list", sessionID);
        return isLocationNotFoundError(error.cause)
          ? Effect.succeed(undefined)
          : Effect.fail(error);
      }),
    );

  /** The session's newest message, without its content; none when that cannot be read. */
  const newestMessage = (sessionID: string) =>
    call("message.list", async ({ client }, signal) => {
      const { data } = await client.message.list(
        { sessionID, limit: 1, order: "desc" },
        { signal },
      );
      return data[0];
    }).pipe(
      Effect.flatMap((message) =>
        message === undefined
          ? Effect.succeed(undefined)
          : toTurnMessage(message, false, undefined, {}),
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );

  /** `undefined` for a session deleted since it was named. */
  const findSession = (sessionID: string) =>
    call("session.get", async ({ client }, signal) => {
      try {
        return toRawSession(await client.session.get({ sessionID }, { signal }));
      } catch (cause) {
        if (isSessionNotFoundError(cause)) return undefined;
        throw cause;
      }
    });

  const listSessions = Effect.fnUntraced(function* (
    completedLimit: number,
    conversationID: string,
  ) {
    const [{ found, scanned }, active] = yield* call("session.list", ({ client }, signal) =>
      Promise.all([
        fetchSessions(client, conversationID, signal),
        client.session.active({ signal }),
      ]),
    );
    // The scan is bounded, so a running session can lie beyond it.
    const beyond = yield* Effect.forEach(
      Object.keys(active).filter((id) => !scanned.has(id)),
      findSession,
      { concurrency: SESSION_CONCURRENCY },
    );
    const sessions = new Map(
      [
        ...found,
        ...beyond.filter(
          (session): session is RawSession =>
            session !== undefined && belongsToConversation(session, conversationID),
        ),
      ].map((session) => [session.id, session]),
    );
    const isActive = (sessionID: string) => Object.hasOwn(active, sessionID);
    // Every session is asked: one that looks finished can still be waiting for an answer, so the
    // limit applies only once that is known.
    const summaries = yield* Effect.forEach(
      sessions.values(),
      Effect.fnUntraced(function* (session) {
        // A prompt can wait behind any session, finished, running or blocked, and dates it.
        const [permissions, forms, queuedAt] = yield* Effect.all(
          [listPermissions(session.id), listForms(session.id), latestQueuedPromptAt(session.id)],
          { concurrency: "unbounded" },
        );
        const blocked = permissions.length > 0 || forms.length > 0;
        const now = yield* Clock.currentTimeMillis;
        const active = isActive(session.id);
        const state = summaryState(session, blocked, active, queuedAt, now);
        const summary = toSessionSummary(session, state, queuedAt);
        // Only a session shown as running is asked: the others have recorded how they ended.
        const newest = state === "running" ? yield* newestMessage(session.id) : undefined;
        return newest === undefined
          ? summary
          : withNewestStep(summary, session, newest, active, now);
      }),
      { concurrency: SESSION_CONCURRENCY },
    );
    return capFinished(summaries, completedLimit);
  });

  return {
    defaultModel: (directory) =>
      call("model.default", async ({ client }, signal) => {
        const { data } = await client.model.default({ location: { directory } }, { signal });
        return data ? formatModel({ providerID: data.providerID, id: data.id }) : null;
      }),

    listSessions,

    getSession: (sessionID) =>
      callSession("session.get", sessionID, async ({ client }, signal) =>
        toRawSession(await client.session.get({ sessionID }, { signal })),
      ),

    isSessionActive: (sessionID) =>
      call("session.active", async ({ client }, signal) =>
        Object.hasOwn(await client.session.active({ signal }), sessionID),
      ),

    createSession: ({ id, directory, agent, model, title, permissions, metadata }) =>
      call(
        "session.create",
        async ({ client }, signal) => {
          const cleanedTitle = title === undefined ? "" : cleanSessionTitle(title);
          return toRawSession(
            await client.session.create(
              {
                id,
                // Omit title when unset so OpenCode's native auto-title generator names the session.
                ...(cleanedTitle === "" ? {} : { title: cleanedTitle }),
                agent,
                model,
                location: { directory },
                permissions,
                metadata,
              },
              { signal },
            ),
          );
        },
        "write",
      ),

    // `OpenCodeServiceError` alone means that the prompt may have been delivered.
    sendPrompt: (input) =>
      callSession(
        "session.prompt",
        input.sessionID,
        async ({ client }, signal) => {
          const admitted = await client.session
            .prompt(input, { signal })
            .catch((cause: unknown) => {
              // The client unwraps `data` unchecked, so a `null` body throws while being read.
              throw cause instanceof TypeError
                ? new ClientError("MalformedResponse", { cause })
                : cause;
            });
          // The answer is not validated by the client: without the prompt's ID, nothing says that
          // it is about this prompt.
          const id: unknown = admitted?.id;
          if (!Predicate.isString(id) || id === "" || (input.id !== undefined && id !== input.id)) {
            throw new ClientError("MalformedResponse", { detail: "no matching prompt ID" });
          }
          // Without the admitted text, a reused ID could not be told from a new prompt.
          const { promptText, promptHash } = heldPromptOf(
            admitted.payload?.text,
            admitted.payload?.metadata,
          );
          if (promptText === undefined) {
            throw new ClientError("MalformedResponse", { detail: "no admitted prompt text" });
          }
          return {
            messageID: id,
            promptText,
            ...(promptHash === undefined ? {} : { promptHash }),
            ...sentAtOf(admitted.payload.metadata),
          };
        },
        "write",
      ).pipe(
        Effect.mapError((error) =>
          error._tag === "UpstreamProtocolError" && isUnreadable(error.cause)
            ? new OpenCodeServiceError({ message: error.message, cause: error.cause })
            : error,
        ),
      ),

    listMessages: (sessionID, workspaceDir, readOptions = {}) =>
      callSession("message.list", sessionID, ({ client }, signal) =>
        fetchMessages(client, sessionID, signal),
      ).pipe(
        Effect.flatMap((messages) => {
          const outline = messages.map((message) => ({
            type: message.type,
            ...moveOf(message),
            ...(message.type === "user" ? sentAtOf(message.metadata) : {}),
          }));
          const wanted = turnMessages(messages, outline, readOptions.targetMessageID);
          return Effect.forEach(messages, (message, index) => {
            const withContent = wanted.has(message);
            // A reply's files are where it ran, which the session may have left since.
            const ranIn = withContent ? directoryAt(outline, index, workspaceDir) : undefined;
            return toTurnMessage(message, withContent, ranIn, readOptions);
          });
        }),
      ),

    listInbox,

    cancelInbox: (sessionID, inboxID) =>
      callSession(
        "session.inbox.cancel",
        sessionID,
        async ({ client }, signal) => {
          await client.session.inbox.cancel({ sessionID, inboxID }, { signal });
        },
        "write",
      ),

    listPermissions,

    listForms,

    getDiff: (sessionID, workspaceDir, fromMessageID, contextLines = DEFAULT_DIFF_CONTEXT_LINES) =>
      callSession("session.diff", sessionID, async ({ client }, signal) => {
        const diffs = await client.session.diff(
          {
            sessionID,
            ...(fromMessageID === undefined ? {} : { from: fromMessageID }),
            context: contextLines,
          },
          { signal },
        );
        // No root is needed for diffs that get no link.
        if (diffs.length === 0 || workspaceDir === undefined) return { diffs, root: "" };
        // Diff paths are relative to the project root, which can be above the session directory.
        const location = await client.location.get(
          { location: { directory: workspaceDir } },
          { signal },
        );
        return { diffs, root: location.project.directory };
      }).pipe(
        Effect.flatMap(({ diffs, root }) =>
          linkFiles(
            diffs.map(({ file, status, additions, deletions, patch }) => ({
              file,
              status,
              additions,
              deletions,
              patch,
            })),
            (file) => path.resolve(root, file),
            workspaceDir,
          ),
        ),
      ),

    interruptSession: (sessionID) =>
      callSession(
        "session.interrupt",
        sessionID,
        async ({ client }, signal) => {
          const { interrupted } = await client.session.interrupt({ sessionID }, { signal });
          return { interrupted };
        },
        "write",
      ),

    subscribeEvents: (types, signal, onEvent) =>
      call("event.subscribe", async ({ client }, interrupted) => {
        const aborted = AbortSignal.any([signal, interrupted]);
        // One shared stream per client: it takes a single options argument and replays
        // `server.connected` to late subscribers.
        const stream = client.event.subscribe({ types: [...types], signal: aborted });
        try {
          for await (const event of stream) {
            const sessionID = eventSessionID(event.data);
            onEvent({ type: event.type, ...(sessionID === undefined ? {} : { sessionID }) });
          }
        } catch (cause) {
          if (!aborted.aborted) throw cause;
        }
      }),
  };
}

/** The gateway backed by the local OpenCode service, discovered or started as `options` say. */
export const openCodeGatewayLayer = (options: EnsureOptions = {}): Layer.Layer<OpenCodeGateway> =>
  Layer.effect(
    OpenCodeGateway,
    // The layer's context carries the logger into the promise callbacks.
    Effect.map(Effect.context<never>(), (context) =>
      makeGateway(options, Effect.runSyncWith(context)),
    ),
  );
