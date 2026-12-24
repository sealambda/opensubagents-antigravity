// SPDX-License-Identifier: MPL-2.0
/** Reads from OpenCode what one turn is doing: which turn it is, what blocks it, and its result. */
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Clock, Duration, Effect, Option } from "effect";
import { MAX_TURN_OUTLINES, TERMINAL_STATES } from "../shared/constants.js";
import {
  type HeldPrompt,
  type ListMessagesOptions,
  OpenCodeGateway,
  type RawInboxItem,
  type RawTurnMessage,
} from "../shared/contracts.js";
import type {
  FileDiffView,
  RunState,
  StatusDetailOutput,
  StatusInput,
  TurnOutline,
  TurnPart,
} from "../shared/schema.js";
import { cleanSessionTitle } from "../shared/title.js";
import {
  type PluginDomainError,
  SessionAccessError,
  type SessionNotFoundError,
  UnknownToolError,
  UnknownTurnError,
} from "./errors.js";
import { logEvent } from "./logging.js";
import {
  directoryAt,
  isAccessibleSession,
  isStep,
  leavesPromptsWaiting,
  newestPromptIndex,
  type ResultTooLargeError,
  restartedSince,
  retryOf,
  stepStoppedAt,
  textOf,
  toolsOf,
  truncateStatusPayload,
  truncateToolPayload,
  turnEnd,
  userPart,
} from "./validation.js";

/** Every failure a tool can report. */
export type HandlerError = PluginDomainError | SessionNotFoundError | ResultTooLargeError;

const VERSION_CHARS = 16;
const PREVIEW_CHARS = 160;
/** The longest a turn's result is held back for its diff. */
export const DIFF_TIMEOUT_MS = 5_000;

export function computeSnapshotVersion(payload: unknown): string {
  // `JSON.stringify` omits undefined properties, which drops both volatile fields.
  const content =
    typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? { ...payload, version: undefined, unchanged: undefined }
      : payload;
  return createHash("sha256")
    .update(JSON.stringify(content) ?? "")
    .digest("hex")
    .slice(0, VERSION_CHARS);
}

/** The session, if this plugin may touch it. */
export const requireSession = Effect.fnUntraced(function* (sessionID: string) {
  const gateway = yield* OpenCodeGateway;
  const session = yield* gateway.getSession(sessionID);
  if (!isAccessibleSession(session)) {
    return yield* new SessionAccessError({
      sessionID: session.id,
      message: `Session ${session.id} was not created by this plugin. Set OPENCODE_ALLOW_UNMANAGED_SESSIONS=1 to allow it.`,
    });
  }
  return session;
});

/** A session directory that no longer exists still has to compare equal to itself. */
export const canonicalDirectory = (directory: string) =>
  Effect.promise(() => realpath(directory).catch(() => path.resolve(directory)));

/** The `file://` URI of the directory a turn ran in, unknown when the directory is. */
const workspaceUriOf = Effect.fnUntraced(function* (directory: string | undefined) {
  if (directory === undefined) return undefined;
  return pathToFileURL(yield* canonicalDirectory(directory)).href;
});

/** One prompt and what OpenCode did about it. */
export interface Turn {
  readonly messageID: string | null;
  readonly startedAt?: number | undefined;
  /** When the prompt was sent, if known: it orders the turn against the inbox. */
  readonly sentAt?: number | undefined;
  /** `identityOf` the prompt, absent without one. */
  readonly prompt?: string | undefined;
  /**
   * The messages read, and the position among them of the turn's first reply, or of its prompt
   * without one: together they say where the turn ran.
   */
  readonly history: readonly RawTurnMessage[];
  readonly ranAt: number;
  /** Still waiting in the inbox. */
  readonly queued: boolean;
  /** The turn's own messages after the prompt, as `turnEnd` bounds them. */
  readonly replies: readonly RawTurnMessage[];
  /** The prompt as parts shown before the replies. */
  readonly opening: readonly TurnPart[];
  /** Prompts shown after the replies: steered into the execution, or waiting behind it. */
  readonly followUps: readonly TurnPart[];
  /**
   * The newest assistant or compaction message of an execution that has no end marker yet: for a
   * queued prompt, the execution it waits behind.
   */
  readonly step?: RawTurnMessage | undefined;
  /** The execution stopped on an error or during a retry, without recording an end marker. */
  readonly halted?: boolean;
  /** The same for the newest execution, when this turn ended before it. */
  readonly tailHalted?: boolean;
  /** The marker that ended the turn, or the one that left its prompt waiting. */
  readonly idle?: RawTurnMessage | undefined;
  /** No later prompt, and nothing has run since the turn's end marker. */
  readonly latest: boolean;
  /**
   * Messages since the end marker before the prompt: while the turn has no end marker of its own,
   * they all belong to one execution, shared with the prompts steered into it, so whatever one of
   * them asks for blocks this turn too.
   */
  readonly execution: ReadonlySet<string>;
}

/** When a waiting prompt was sent: another client's was queued as it was sent. */
const sendTime = (item: RawInboxItem): number => item.sentAt ?? item.createdAt;

/**
 * Tells a prompt from one that replaced it under the same ID: what OpenCode keeps of it from the
 * inbox to its message. Its creation time is not kept, so `startedAt` changes on delivery for a
 * prompt this plugin did not send. A hash is tagged apart from a text that spells it.
 */
export const identityOf = ({
  sentAt,
  promptHash,
  promptText,
}: HeldPrompt & { readonly sentAt?: number | undefined }): string =>
  JSON.stringify([sentAt, promptHash !== undefined ? "h" : "t", promptHash ?? promptText]);

/** A prompt's identity as callers hold it, which does not carry its text. */
export const tokenOf = (prompt: string | undefined): string | undefined =>
  prompt === undefined ? undefined : createHash("sha256").update(prompt).digest("hex").slice(0, 32);

/** What a turn that was cancelled and sent again under its ID is reported as. */
export const replacedMessage = (sessionID: string, messageID: string): string =>
  `Turn ${messageID} in session ${sessionID} was cancelled and replaced by a newer prompt with the same ID.`;

/** Picks the prompt of this turn, in the inbox or among the messages. */
export const isPrompt =
  (turnID: string) =>
  (entry: { readonly id: string; readonly type: string }): boolean =>
    entry.type === "user" && entry.id === turnID;

/** The messages that show an execution, its end marker included. */
const EXECUTION_MESSAGES: ReadonlySet<string> = new Set(["user", "synthetic", "assistant", "idle"]);

/**
 * The marker of the failure or interrupt that left a waiting prompt behind: written after it was
 * queued, with nothing run since.
 */
function stoppedOn(
  item: RawInboxItem,
  messages: readonly RawTurnMessage[],
): RawTurnMessage | undefined {
  const last = messages.findLast(({ type }) => EXECUTION_MESSAGES.has(type));
  return last?.type === "idle" &&
    leavesPromptsWaiting(last.outcome) &&
    (last.createdAt ?? 0) >= item.createdAt
    ? last
    : undefined;
}

const queuedPart = (item: RawInboxItem): TurnPart =>
  userPart(item.id, item.promptText ?? "", sendTime(item), true);

const queuedTurn = (item: RawInboxItem, messages: readonly RawTurnMessage[]): Turn => ({
  messageID: item.id,
  startedAt: sendTime(item),
  sentAt: sendTime(item),
  prompt: identityOf(item),
  history: messages,
  ranAt: messages.length - 1,
  queued: true,
  replies: [],
  opening: [queuedPart(item)],
  followUps: [],
  step: messages.slice(messages.findLastIndex(({ type }) => type === "idle") + 1).findLast(isStep),
  idle: stoppedOn(item, messages),
  latest: false,
  execution: new Set(),
});

function deliveredTurn(messages: readonly RawTurnMessage[], start: number): Turn {
  const prompt = messages[start];
  const after = messages.slice(start + 1);
  const replies = messages.slice(start + 1, turnEnd(messages, start));
  // OpenCode writes one marker per busy period, so the first one also closes a turn that another
  // prompt joined before it.
  const end = after.findIndex((message) => message.type === "idle");
  const opened = messages.findLastIndex(({ type }, index) => index < start && type === "idle");
  return {
    messageID: prompt?.id ?? null,
    startedAt: prompt?.sentAt ?? prompt?.createdAt,
    sentAt: prompt?.sentAt,
    prompt: prompt && identityOf(prompt),
    history: messages,
    ranAt: start + 1 + replies.findIndex((message) => message.type === "assistant"),
    queued: false,
    replies,
    opening: prompt?.parts ?? [],
    followUps: after
      .slice(0, end === -1 ? after.length : end)
      .flatMap((message) => (message.type === "user" ? message.parts : [])),
    step: end === -1 ? after.findLast(isStep) : undefined,
    idle: after[end],
    latest: !after.some(
      ({ type }, index) =>
        type === "user" ||
        (end !== -1 && index > end && (type === "synthetic" || type === "assistant")),
    ),
    execution: new Set(messages.slice(opened + 1).map((message) => message.id)),
  };
}

function newestDeliveredTurn(messages: readonly RawTurnMessage[]): Turn {
  const start = newestPromptIndex(messages);
  return start === -1
    ? {
        messageID: null,
        history: messages,
        ranAt: messages.length - 1,
        queued: false,
        replies: [],
        opening: [],
        followUps: [],
        latest: true,
        execution: new Set(),
      }
    : deliveredTurn(messages, start);
}

/**
 * Whether a waiting prompt was sent at or after the turn's. OpenCode can deliver a newer steered
 * prompt ahead of an older queued one, so a waiting prompt is compared by send time. A tie, which
 * two processes can produce, or an unknown send time counts as newer, so that no turn is
 * interrupted past it.
 */
export const sentAfter = (item: RawInboxItem, { messageID, sentAt }: Turn): boolean =>
  messageID === null || sentAt === undefined || sendTime(item) >= sentAt;

/** Only the named turn's messages are needed in full. */
export const turnOptions = (messageID: string | undefined): ListMessagesOptions =>
  messageID === undefined ? {} : { targetMessageID: messageID };

/** The turn opened by `messageID`, or by the newest prompt, as one look at the session has it. */
const readTurn = Effect.fnUntraced(function* (
  sessionID: string,
  messageID: string | undefined,
  readMessages: Effect.Effect<readonly RawTurnMessage[], HandlerError>,
) {
  const gateway = yield* OpenCodeGateway;
  // Inbox first: a prompt delivered between the two reads then shows up in the messages.
  const inbox = yield* gateway.listInbox(sessionID);
  const messages = yield* readMessages;
  // OpenCode can deliver several waiting prompts between the two reads.
  const deliveredIDs = new Set(messages.filter(({ type }) => type === "user").map(({ id }) => id));
  const waiting = inbox.filter((item) => item.type === "user" && !deliveredIDs.has(item.id));
  /** A turn still under way stays in view, with what waits behind it. */
  const withWaiting = (turn: Turn): Turn => ({
    ...turn,
    followUps: [...turn.followUps, ...waiting.map(queuedPart)],
  });
  if (messageID === undefined) {
    const delivered = newestDeliveredTurn(messages);
    if (delivered.messageID !== null && delivered.idle === undefined) return withWaiting(delivered);
    let queued: RawInboxItem | undefined;
    for (const item of waiting) {
      // On a tie the one further back in the queue counts as newer.
      if (queued === undefined || sendTime(item) >= sendTime(queued)) queued = item;
    }
    return queued && sentAfter(queued, delivered) ? queuedTurn(queued, messages) : delivered;
  }
  const start = messages.findIndex(isPrompt(messageID));
  if (start !== -1) {
    const delivered = deliveredTurn(messages, start);
    const held = inbox.find(isPrompt(messageID));
    // Another prompt under the same ID was delivered between the two reads.
    if (held !== undefined && identityOf(held) !== delivered.prompt) {
      return yield* new UnknownTurnError({
        sessionID,
        messageID,
        message: replacedMessage(sessionID, messageID),
        replaced: true,
      });
    }
    return delivered.idle === undefined && delivered.latest ? withWaiting(delivered) : delivered;
  }
  const queued = waiting.find(isPrompt(messageID));
  if (queued) return queuedTurn(queued, messages);
  return yield* new UnknownTurnError({
    sessionID,
    messageID,
    message: `Session ${sessionID} has no turn ${messageID}. It was never sent or was cancelled while queued; pass the messageID returned by start.`,
  });
});

/** When the turn's execution stopped, or may have, without an end marker to say so. */
const stoppedAt = ({ queued, idle, step }: Turn): number | undefined =>
  queued && idle ? idle.createdAt : stepStoppedAt(step);

/** Whose execution needs checking: the turn's own or, once that has ended, the newest one. */
const unsettled = (turn: Turn): Turn =>
  turn.idle && !turn.queued ? newestDeliveredTurn(turn.history) : turn;

/**
 * The turn opened by `messageID`, or by the newest prompt, looking in the inbox too. A waiting
 * prompt counts as left behind, and an execution that ends in an error or a retry without an end
 * marker as halted, only once the session is found inactive and a second look still finds it so,
 * with nothing run since.
 */
export const resolveTurn = Effect.fnUntraced(function* (
  sessionID: string,
  messageID: string | undefined,
  readMessages: Effect.Effect<readonly RawTurnMessage[], HandlerError>,
) {
  const gateway = yield* OpenCodeGateway;
  const first = yield* readTurn(sessionID, messageID, readMessages);
  if (stoppedAt(unsettled(first)) === undefined) return first;
  // A session stays active while it hands over from a failed turn to a waiting one.
  if (yield* gateway.isSessionActive(sessionID)) {
    return first.queued ? { ...first, idle: undefined } : first;
  }
  // The prompt may have been delivered, and even have finished, since the first look.
  const turn = yield* readTurn(sessionID, messageID, readMessages);
  // A caller would otherwise take the replacement for the turn it named.
  if (messageID !== undefined && turn.prompt !== first.prompt) {
    return yield* new UnknownTurnError({
      sessionID,
      messageID,
      message: replacedMessage(sessionID, messageID),
      replaced: true,
    });
  }
  const at = stoppedAt(unsettled(turn));
  if (at === undefined) return turn;
  // OpenCode can start another execution, which shows no message at first, and in the same
  // millisecond as the last one ended.
  const { busyAt } = yield* gateway.getSession(sessionID);
  const now = yield* Clock.currentTimeMillis;
  if (restartedSince(busyAt, at, now)) {
    return turn.queued ? { ...turn, idle: undefined, step: undefined } : turn;
  }
  if (turn.idle) return turn.queued ? turn : { ...turn, tailHalted: true };
  return { ...turn, halted: true };
});

/** The pending requests that block this turn, not a finished or a queued one. */
function blockersOf<A extends { readonly sourceMessageID?: string | undefined }>(
  turn: Turn,
  requests: readonly A[],
): A[] {
  // A queued prompt cannot start until whatever blocks the running turn is answered.
  if (turn.queued) return [...requests];
  if (turn.idle) return [];
  return requests.filter(
    ({ sourceMessageID }) => sourceMessageID === undefined || turn.execution.has(sourceMessageID),
  );
}

export function stateOf(
  turn: Turn,
  permissions: readonly unknown[],
  forms: readonly unknown[],
): RunState {
  if (permissions.length > 0 || forms.length > 0) return "needs_input";
  if (turn.idle) return turn.idle.outcome ?? "succeeded";
  // A session that never received a prompt has nothing left to run.
  if (turn.messageID === null) return "succeeded";
  if (turn.halted) return "failed";
  return retryOf(turn.step) === undefined ? "running" : "retrying";
}

/** The permissions and forms blocking this turn. */
export const readBlockers = Effect.fnUntraced(function* (sessionID: string) {
  const gateway = yield* OpenCodeGateway;
  const [permissions, forms] = yield* Effect.all(
    [gateway.listPermissions(sessionID), gateway.listForms(sessionID)],
    { concurrency: "unbounded" },
  );
  return (turn: Turn) => {
    const pendingPermissions = blockersOf(turn, permissions);
    const pendingForms = blockersOf(turn, forms);
    return {
      pendingPermissions,
      pendingForms,
      state: stateOf(turn, pendingPermissions, pendingForms),
    };
  };
});

/**
 * The changes of the turn opened by `messageID`. When OpenCode cannot produce them, e.g. for a
 * turn that switched location, or not within `timeoutMs`, the rest of the result still stands.
 */
export const readDiffs = Effect.fnUntraced(function* (
  sessionID: string,
  directory: string | undefined,
  messageID: string,
  timeoutMs = DIFF_TIMEOUT_MS,
) {
  const gateway = yield* OpenCodeGateway;
  const failed = { diffs: [] as FileDiffView[], diffFailed: true };
  // No `to`: OpenCode includes the whole turn of `to`, so the next prompt would add its changes.
  // A prompt steered into a running turn still shares that turn's diff.
  return yield* gateway.getDiff(sessionID, directory, messageID).pipe(
    Effect.map((diffs) => ({ diffs: [...diffs], diffFailed: false })),
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.map(Option.getOrElse(() => failed)),
    Effect.catch(() => Effect.succeed(failed)),
  );
});

export type DetailInput = Pick<
  StatusInput,
  "messageID" | "includeDiff" | "maxBytes" | "conversationID"
>;

/** The last diff read for one turn, so that a repeated read can skip it. */
export interface DiffCache {
  /** Moves on every event after which the files may differ. */
  generation: number;
  last?: { readonly key: string; readonly diffs: FileDiffView[]; readonly diffFailed: boolean };
}

/** Changes whenever the turn may have changed files: a tool call finishes or the turn ends. */
const finishedWork = ({ messageID, idle, replies }: Turn): string =>
  [
    messageID,
    idle?.id,
    ...replies
      .flatMap((message) => message.tools)
      .filter(({ status }) => status === "completed" || status === "error")
      .map(({ id }) => id),
  ].join(" ");

/** The session's delivered turns, oldest first, as far back as the outline goes. */
function outlineOf(
  messages: readonly RawTurnMessage[],
  stateAt: (turn: Turn) => RunState,
  fallbackStart: number,
): Pick<StatusDetailOutput, "turns" | "omittedTurnCount"> {
  const prompts = messages.flatMap(({ type }, index) => (type === "user" ? [index] : []));
  if (prompts.length === 0) return {};
  const omitted = prompts.length - MAX_TURN_OUTLINES;
  const turns = prompts.slice(-MAX_TURN_OUTLINES).map((start): TurnOutline => {
    const turn = deliveredTurn(messages, start);
    return {
      messageID: messages[start]?.id ?? "",
      preview: cleanSessionTitle(messages[start]?.promptText ?? "", PREVIEW_CHARS),
      startedAt: turn.startedAt ?? fallbackStart,
      state: stateAt(turn),
    };
  });
  return { turns, ...(omitted > 0 ? { omittedTurnCount: omitted } : {}) };
}

/**
 * A turn's full state, before it is cut to a byte budget and versioned, and the identity of the
 * prompt it was read from.
 */
export const readSnapshot = Effect.fnUntraced(function* (
  sessionID: string,
  input: DetailInput,
  cache?: DiffCache,
) {
  const gateway = yield* OpenCodeGateway;
  const session = yield* requireSession(sessionID);
  // Taken before the reads, so that an event arriving during them is not lost.
  const generation = cache?.generation;
  const [turn, blockers] = yield* Effect.all(
    [
      resolveTurn(
        sessionID,
        input.messageID,
        gateway.listMessages(sessionID, session.directory, turnOptions(input.messageID)),
      ),
      readBlockers(sessionID),
    ],
    { concurrency: "unbounded" },
  );
  // Where the turn ran: links into the workspace of a session moved since would name other files.
  const directory = directoryAt(turn.history, turn.ranAt, session.directory);
  const workspaceUri = yield* workspaceUriOf(directory);
  let changes = { diffs: [] as FileDiffView[], diffFailed: false };
  if (input.includeDiff !== false && !turn.queued && turn.messageID !== null) {
    // The workspace is part of the key: a moved session must not keep its old one's diffs.
    const key = JSON.stringify([generation, workspaceUri, finishedWork(turn)]);
    if (cache?.last?.key === key) {
      changes = cache.last;
    } else {
      changes = yield* readDiffs(sessionID, directory, turn.messageID);
      if (cache && !changes.diffFailed) cache.last = { key, ...changes };
    }
  }
  const { diffs, diffFailed } = changes;
  const { pendingPermissions, pendingForms, state } = blockers(turn);
  const { replies, idle, halted, step } = turn;
  const retry = state === "retrying" ? retryOf(step) : undefined;
  // A crash during a retry's backoff leaves only the retry to say why.
  const cause = retry ?? (state === "failed" && halted ? step?.retry : undefined);
  // The message that says why: the end marker, else what failed before it or without one.
  const failure =
    idle?.error !== undefined
      ? idle
      : state !== "failed"
        ? undefined
        : halted
          ? step
          : replies.findLast((message) => message.error);
  const errorStatus = failure?.errorStatus ?? cause?.status;
  const endedAt = halted ? stoppedAt(turn) : (idle?.createdAt ?? session.idleAt);
  const completedAt = TERMINAL_STATES.has(state) ? endedAt : undefined;
  const { conversationID } = input;
  const owner = session.rootConversationID;
  const parts = [
    ...turn.opening,
    ...replies.flatMap((message) => message.parts),
    ...turn.followUps,
  ];
  const detail = {
    mode: "detail",
    sessionID,
    messageID: turn.messageID,
    ...(turn.prompt === undefined ? {} : { turnToken: tokenOf(turn.prompt) }),
    title: session.title,
    ...(conversationID === undefined ? {} : { conversationID }),
    ...(owner === undefined ? {} : { ownerConversationID: owner }),
    // Sized like the real hash so that truncation accounts for it.
    version: "0".repeat(VERSION_CHARS),
    unchanged: false,
    state,
    queued: turn.queued,
    ...(session.model === undefined ? {} : { model: session.model }),
    // Unknown after a move that names no origin: then only the session's own is left to show.
    directory: directory ?? session.directory,
    ...(workspaceUri === undefined ? {} : { workspaceUri }),
    startedAt: turn.startedAt ?? session.createdAt,
    ...(completedAt === undefined ? {} : { completedAt }),
    updatedAt: session.updatedAt,
    parts,
    tools: toolsOf(parts),
    diffs,
    diffFailed,
    text: textOf(parts),
    pendingPermissions,
    pendingForms,
    tokens: session.tokens,
    cost: session.cost,
    ...(retry === undefined ? {} : { retry }),
    error: failure?.error ?? cause?.message ?? null,
    ...(errorStatus === undefined ? {} : { errorStatus }),
    ...outlineOf(
      turn.history,
      // A halted execution is over for every turn that shares it.
      (listed) =>
        blockers((halted || turn.tailHalted) && !listed.idle ? { ...listed, halted: true } : listed)
          .state,
      session.createdAt,
    ),
    truncated: replies.some((message) => message.outputTruncated),
  } satisfies StatusDetailOutput;
  return { detail, prompt: turn.prompt };
});

/**
 * Versions of each detail without its changed files, taken before the cut to a byte budget, which
 * losing the diffs alone would change.
 */
const versionsBesidesDiffs = new WeakMap<StatusDetailOutput, string>();

/**
 * Whether `next` differs from `seen` only by a diff that could not be read, which says nothing about
 * the files.
 */
export const lostOnlyDiff = (
  seen: StatusDetailOutput | undefined,
  next: StatusDetailOutput | undefined,
): boolean =>
  next?.diffFailed === true &&
  seen?.diffFailed === false &&
  versionsBesidesDiffs.get(next) === versionsBesidesDiffs.get(seen);

/** A turn's state as `status` reports it: cut to the byte budget, then versioned. */
export const readDetail = Effect.fnUntraced(function* (
  sessionID: string,
  input: DetailInput,
  cache?: DiffCache,
) {
  const { detail: full } = yield* readSnapshot(sessionID, input, cache);
  const snapshot: StatusDetailOutput = yield* truncateStatusPayload<StatusDetailOutput>(
    full,
    input.maxBytes,
  );
  const detail = { ...snapshot, version: computeSnapshotVersion(snapshot) };
  versionsBesidesDiffs.set(
    detail,
    computeSnapshotVersion({ ...full, diffs: undefined, diffFailed: undefined }),
  );
  return detail;
});

/** Says at debug level that an output was cut to fit; once per tool call, not per re-read. */
export const logTrimmed = (
  sessionID: string,
  truncated: boolean | undefined,
): Effect.Effect<void> =>
  truncated ? logEvent("Debug", "budget.trimmed", { sessionID, truncated }) : Effect.void;

/** One tool call of a turn, with the input and output that previews cut off. */
export const readTool = Effect.fnUntraced(function* (
  input: StatusInput,
  toolID: string,
  conversationID: string | undefined,
) {
  const gateway = yield* OpenCodeGateway;
  const { sessionID, messageID } = input;
  if (sessionID === undefined) {
    return yield* new SessionAccessError({
      sessionID: "",
      message: "`toolID` needs the `sessionID` of the session that ran it. Pass both.",
    });
  }
  const session = yield* requireSession(sessionID);
  const read = gateway.listMessages(sessionID, session.directory, {
    fullToolIO: true,
    targetToolID: toolID,
    ...turnOptions(messageID),
  });
  // Without a `messageID`, skip queued prompts: they have not run any tool yet.
  const turn =
    messageID === undefined
      ? newestDeliveredTurn(yield* read)
      : yield* resolveTurn(sessionID, messageID, read);
  const tool = turn.replies.flatMap((message) => message.tools).find((t) => t.id === toolID);
  if (tool === undefined) {
    return yield* new UnknownToolError({
      sessionID,
      toolID,
      message: `Turn ${turn.messageID} of session ${sessionID} has no tool call ${toolID}. Pass an id from status and the messageID of its turn.`,
    });
  }
  const workspaceUri = yield* workspaceUriOf(
    directoryAt(turn.history, turn.ranAt, session.directory),
  );
  const output = yield* truncateToolPayload(
    {
      mode: "tool" as const,
      sessionID,
      messageID: turn.messageID,
      ...(conversationID === undefined ? {} : { conversationID }),
      ...(workspaceUri === undefined ? {} : { workspaceUri }),
      tool,
    },
    input.maxBytes,
  );
  yield* logTrimmed(sessionID, output.tool.clipped);
  return output;
});
