// SPDX-License-Identifier: MPL-2.0
/** The four tools: `start`, `status`, `wait` and `cancel`. */
import { createHash } from "node:crypto";
import { SessionMessage } from "@opencode/client/effect";
import { Clock, Duration, Effect, Option, Semaphore } from "effect";
import {
  DEFAULT_AGENT,
  DEFAULT_SUBAGENT_PERMISSIONS,
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  MANAGED_BY_KEY,
  MANAGED_BY_VALUE,
  MAX_WAIT_MS,
  MAX_WAIT_TIMEOUT_SECONDS,
  OPENCODE_DOORBELL_EVENTS,
  PROMPT_HASH_METADATA_KEY,
  ROOT_CONVERSATION_METADATA_KEY,
  SENT_AT_METADATA_KEY,
  STALLED_RETRY_ATTEMPTS,
  STALLED_RETRY_WAIT_MS,
  TERMINAL_STATES,
  WAIT_FALLBACK_POLL_MS,
  WAIT_STOP_STATES,
} from "../shared/constants.js";
import {
  type HeldPrompt,
  OpenCodeGateway,
  type RawInboxItem,
  type RawSession,
  type RawTurnMessage,
} from "../shared/contracts.js";
import type {
  CancelInput,
  CancelOutcome,
  CancelOutput,
  RetryView,
  RunState,
  StartInput,
  StartOutput,
  StatusDetailOutput,
  StatusInput,
  StatusListOutput,
  StatusOutput,
  WaitInput,
  WaitOutput,
} from "../shared/schema.js";
import {
  InvalidModelError,
  OpenCodeServiceError,
  PromptMismatchError,
  SessionAccessError,
  type SessionNotFoundError,
  UnknownTurnError,
  type UpstreamProtocolError,
} from "./errors.js";
import {
  canonicalDirectory,
  DIFF_TIMEOUT_MS,
  type HandlerError,
  identityOf,
  isPrompt,
  logTrimmed,
  lostOnlyDiff,
  readBlockers,
  readDiffs,
  readSnapshot,
  readTool,
  replacedMessage,
  requireSession,
  resolveTurn,
  sentAfter,
  stateOf,
  type Turn,
  tokenOf,
  turnOptions,
} from "./turn-snapshot.js";
import { parseModelSpec, truncateStatusPayload, validateDirectory } from "./validation.js";
import {
  concerns,
  detailReader,
  invalidateList,
  LAST_LOOK_TIMEOUT_MS,
  listDoorbell,
  longPoll,
  readSessionList,
  readUntil,
  UNSCOPED_VERSION,
  watchPane,
} from "./watch.js";

export { computeSnapshotVersion } from "./turn-snapshot.js";
export type { HandlerError };

/** Refused credentials or payment, which no retry gets past. */
const HOPELESS_STATUSES: ReadonlySet<number> = new Set([401, 402, 403]);
/** As long as the suffix of OpenCode's own session IDs. */
const SESSION_ID_CHARS = 26;
/** How long `cancel` waits for OpenCode to record how an interrupted turn ended. */
const SETTLE_TIMEOUT_MS = 5_000;
const SETTLE_POLL_MS = 250;
/** The part of the settlement time kept for reading what blocks a turn that did not stop. */
const SETTLE_BLOCKERS_MS = 1_000;
/** How long `start` waits to read back a turn that was sent under the caller's ID. */
const START_READBACK_TIMEOUT_MS = 2_000;

/** Serializes what this plugin does to one session, forgetting the lock once nobody holds it. */
const sessionLocks = new Map<string, { readonly mutex: Semaphore.Semaphore; users: number }>();

const withSessionLock =
  (sessionID: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        const lock = sessionLocks.get(sessionID) ?? { mutex: Semaphore.makeUnsafe(1), users: 0 };
        lock.users += 1;
        sessionLocks.set(sessionID, lock);
        return lock;
      }),
      (lock) => lock.mutex.withPermit(effect),
      (lock) =>
        Effect.sync(() => {
          lock.users -= 1;
          if (lock.users === 0) sessionLocks.delete(sessionID);
        }),
    );

/** Gives `effect` what is left until `deadline`, and none as its result when that runs out. */
const before =
  (deadline: number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      effect.pipe(Effect.timeoutOption(Duration.millis(Math.max(0, deadline - now)))),
    );

/**
 * A prompt whose delivery failed without an answer may still have been accepted, so the failure
 * names the turn and says to look for it before sending it again. A rejection stands as it is.
 */
const namingTurn =
  (sessionID: string, turnID: string) =>
  (error: OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError) =>
    error._tag === "OpenCodeServiceError"
      ? new OpenCodeServiceError({
          message: `${error.message} Session ${sessionID} may have accepted the prompt as turn ${turnID}. First call status({ sessionID: "${sessionID}", messageID: "${turnID}" }). Only if it reports no such turn, call start again with sessionID "${sessionID}" and clientTurnID "${turnID}".`,
          cause: error.cause,
        })
      : error;

/**
 * Fails unless the prompt OpenCode holds under this turn is the one just sent. An OpenCode plugin
 * may rewrite the admitted text, so the hash stored with the prompt decides; the text does only for
 * a prompt without one.
 */
const requireSamePrompt = (
  sessionID: string,
  admitted: HeldPrompt & { readonly messageID: string },
  prompt: string,
  promptHash: string,
): Effect.Effect<void, PromptMismatchError> => {
  const { messageID } = admitted;
  const same =
    admitted.promptHash === undefined
      ? admitted.promptText === prompt
      : admitted.promptHash === promptHash;
  if (same) return Effect.void;
  const message =
    admitted.promptHash === undefined
      ? `Turn ${messageID} in session ${sessionID} has different persisted text (an OpenCode prompt hook may have rewritten it, or the clientTurnID was reused). Inspect status({ sessionID: "${sessionID}", messageID: "${messageID}" }) before retrying.`
      : `Turn ${messageID} in session ${sessionID} was already created for a different prompt; the new prompt was not sent. Send it under another clientTurnID, or without one.`;
  return Effect.fail(new PromptMismatchError({ sessionID, messageID, message }));
};

let lastSentAt = 0;

/** `now`, moved past the previous send time, so that no two prompts of this process share one. */
const nextSentAt = (now: number): number => {
  lastSentAt = Math.max(now, lastSentAt + 1);
  return lastSentAt;
};

/**
 * The ID of the session a new turn opens, so that a retry gets the same one. It depends on the turn
 * ID alone, which OpenCode accepts in one session only.
 */
const sessionIDFor = (turnID: string): string =>
  `ses_${createHash("sha256").update(turnID).digest("hex").slice(0, SESSION_ID_CHARS)}`;

const requireDirectory = Effect.fnUntraced(function* (session: RawSession, directory: string) {
  if ((yield* canonicalDirectory(session.directory)) !== directory) {
    return yield* new SessionAccessError({
      sessionID: session.id,
      message: `Session ${session.id} belongs to ${session.directory}, not ${directory}. Pass its directory, or omit sessionID and clientTurnID for a new session.`,
    });
  }
});

/** The prompt OpenCode already holds under `turnID`: waiting in `inbox`, or delivered. */
const findPrompt = Effect.fnUntraced(function* (
  sessionID: string,
  inbox: readonly RawInboxItem[],
  turnID: string,
) {
  const waiting = inbox.find(isPrompt(turnID));
  if (waiting) return waiting;
  const gateway = yield* OpenCodeGateway;
  const options = { targetMessageID: turnID };
  return (yield* gateway.listMessages(sessionID, undefined, options)).find(isPrompt(turnID));
});

/** The session with this ID, `undefined` when there is none. */
const findSession = Effect.fnUntraced(function* (sessionID: string) {
  const gateway = yield* OpenCodeGateway;
  return yield* gateway
    .getSession(sessionID)
    .pipe(Effect.catchTag("SessionNotFoundError", () => Effect.succeed(undefined)));
});

/**
 * Fails if a waiting `move` would take the session out of `directory` before a prompt sent now
 * runs. A move that names no directory counts as leaving it.
 */
const requireNoMoveAway = Effect.fnUntraced(function* (
  sessionID: string,
  inbox: readonly RawInboxItem[],
  directory: string,
) {
  for (const item of inbox) {
    if (item.type !== "move") continue;
    const target = item.directory;
    if (target !== undefined && (yield* canonicalDirectory(target)) === directory) continue;
    return yield* new SessionAccessError({
      sessionID,
      message: `Session ${sessionID} has a pending workspace move to ${target ?? "an unnamed directory"}; cannot safely admit a prompt for ${directory}. Omit sessionID and clientTurnID for a new session.`,
    });
  }
});

export const startTurn = Effect.fn("startTurn")(function* (
  input: StartInput,
  rootConversationID?: string,
  fallbackConversationID?: string,
): Effect.fn.Return<StartOutput, HandlerError, OpenCodeGateway> {
  const conversationID = rootConversationID ?? fallbackConversationID;
  const gateway = yield* OpenCodeGateway;
  const directory = yield* validateDirectory(input.directory);
  // Chosen before sending, so that a lost response still leaves a turn to look for and a retry
  // under the same ID is not run twice. OpenCode's own generator, since its TUI orders by ID.
  const turnID = input.clientTurnID ?? SessionMessage.ID.create();
  const promptHash = createHash("sha256").update(input.prompt).digest("hex");
  /**
   * The turn as OpenCode has it now, or a failure naming it: its state is never guessed, nor taken
   * from another prompt that an external client has since sent under its ID.
   */
  const readBack = Effect.fnUntraced(function* (
    sessionID: string,
    messageID: string,
    expected: string,
  ) {
    const unread = (cause?: unknown) =>
      new OpenCodeServiceError({
        message: `Session ${sessionID} accepted turn ${messageID}, but its state could not be read back. Call status({ sessionID: "${sessionID}", messageID: "${messageID}" }) to inspect it.`,
        cause,
      });
    const snapshot = yield* readSnapshot(sessionID, { includeDiff: false, messageID }).pipe(
      Effect.timeoutOption(Duration.millis(START_READBACK_TIMEOUT_MS)),
      // A prompt cancelled since it was found is reported as that, not as unreadable.
      Effect.mapError((error) => (error._tag === "UnknownTurnError" ? error : unread(error))),
    );
    if (Option.isNone(snapshot)) return yield* unread();
    if (snapshot.value.prompt !== expected) {
      return yield* new PromptMismatchError({
        sessionID,
        messageID,
        message: `${replacedMessage(sessionID, messageID)} Inspect status({ sessionID: "${sessionID}", messageID: "${messageID}" }) before retrying.`,
      });
    }
    return snapshot.value.detail;
  });
  /**
   * Sends the prompt, deciding under the session's lock on what the session is by then. A prompt
   * OpenCode already holds under the caller's ID is only looked at: sending it again could admit it
   * anew, had it been cancelled meanwhile. A turn under the caller's ID is read back before the lock
   * is released, so that no `cancel` and `start` of this process can replace it in between.
   */
  const send = (sessionID: string) =>
    Effect.gen(function* () {
      // Inbox first: a move that OpenCode applies between the two reads then shows in one of them.
      const inbox = yield* gateway.listInbox(sessionID);
      const session = yield* requireSession(sessionID);
      const held =
        input.clientTurnID === undefined
          ? undefined
          : yield* findPrompt(sessionID, inbox, input.clientTurnID);
      if (held !== undefined) {
        const admitted = { ...held, messageID: held.id };
        yield* requireSamePrompt(sessionID, admitted, input.prompt, promptHash);
        const turn = yield* readBack(sessionID, held.id, identityOf(held));
        return { session, messageID: held.id, turn };
      }
      yield* requireDirectory(session, directory);
      yield* requireNoMoveAway(sessionID, inbox, directory);
      // Stamped under the lock, so that send times follow the order of admission.
      const sentAt = nextSentAt(yield* Clock.currentTimeMillis);
      const admitted = yield* gateway
        .sendPrompt({
          sessionID,
          text: input.prompt,
          id: turnID,
          metadata: { [PROMPT_HASH_METADATA_KEY]: promptHash, [SENT_AT_METADATA_KEY]: sentAt },
        })
        .pipe(
          Effect.mapError(namingTurn(sessionID, turnID)),
          // Only a caller's own ID can name an earlier prompt, which OpenCode returns unchanged.
          Effect.tap((value) =>
            input.clientTurnID === undefined
              ? Effect.void
              : requireSamePrompt(sessionID, value, input.prompt, promptHash),
          ),
          Effect.ensuring(invalidateList(session.rootConversationID)),
        );
      const { messageID } = admitted;
      // Only a caller's own ID can name a turn that has moved on since it was sent, or that ran in
      // another directory than the one named now.
      const turn =
        input.clientTurnID === undefined
          ? {
              state: "running" as const,
              startedAt: admitted.sentAt ?? sentAt,
              directory,
              queued: false,
            }
          : yield* readBack(sessionID, messageID, identityOf(admitted));
      return { session, messageID, turn };
    }).pipe(withSessionLock(sessionID));
  const started = Effect.fnUntraced(function* (
    { session, messageID, turn }: Effect.Success<ReturnType<typeof send>>,
    model: string,
  ) {
    const owner = session.rootConversationID;
    return {
      sessionID: session.id,
      messageID,
      state: turn.state,
      ...(turn.queued ? { queued: true } : {}),
      model,
      directory: yield* canonicalDirectory(turn.directory),
      startedAt: turn.startedAt,
      ...(conversationID === undefined ? {} : { conversationID }),
      ...(owner === undefined ? {} : { ownerConversationID: owner }),
    } satisfies StartOutput;
  });

  // A retry without a `sessionID` goes back to the session of its first attempt, which needs no
  // model any more.
  const sessionID =
    input.sessionID ??
    (input.clientTurnID === undefined
      ? undefined
      : (yield* findSession(sessionIDFor(input.clientTurnID)))?.id);
  if (sessionID !== undefined) {
    const sent = yield* send(sessionID);
    // An existing session keeps the model and the owner it already has.
    return yield* started(sent, sent.session.model ?? "session default");
  }

  const requested = input.model ?? (yield* gateway.defaultModel(directory));
  if (requested === null) {
    return yield* new InvalidModelError({
      model: "",
      message: "OpenCode has no default model here. Pass `model` as provider/model[#variant].",
    });
  }
  const session = yield* gateway.createSession({
    ...(input.clientTurnID === undefined ? {} : { id: sessionIDFor(input.clientTurnID) }),
    directory,
    agent: input.agent ?? DEFAULT_AGENT,
    model: yield* parseModelSpec(requested),
    ...(input.title === undefined ? {} : { title: input.title }),
    permissions: DEFAULT_SUBAGENT_PERMISSIONS,
    metadata: {
      [MANAGED_BY_KEY]: MANAGED_BY_VALUE,
      ...(conversationID === undefined ? {} : { [ROOT_CONVERSATION_METADATA_KEY]: conversationID }),
    },
  });
  // A concurrent attempt may have created it first: `send` checks what it has by now.
  const sent = yield* send(session.id);
  return yield* started(sent, sent.session.model ?? requested);
});

export const getStatus = Effect.fn("getStatus")(function* (
  input: StatusInput,
  rootConversationID?: string,
  fallbackConversationID?: string,
): Effect.fn.Return<StatusOutput, HandlerError, OpenCodeGateway> {
  const { sessionID, toolID } = input;
  // The root the host names wins over what the view echoes. The echo wins over the host's
  // immediate conversation, which in a view opened inside a subagent is the subagent's.
  const conversationID =
    rootConversationID ?? (input.conversationID?.trim() || undefined) ?? fallbackConversationID;
  if (toolID !== undefined) return yield* readTool(input, toolID, conversationID);
  const deadline = (yield* Clock.currentTimeMillis) + Math.min(input.waitMs ?? 0, MAX_WAIT_MS);
  if (input.watch) return yield* watchPane(input, conversationID, deadline);
  if (sessionID === undefined) {
    // Without a conversation there is no telling whose sessions are whose, so list none.
    if (conversationID === undefined) {
      return {
        mode: "list",
        scoped: false,
        version: UNSCOPED_VERSION,
        unchanged: false,
        sessions: [],
      } satisfies StatusListOutput;
    }
    const read = readSessionList(conversationID).pipe(
      Effect.map(
        (list): StatusListOutput => ({
          mode: "list",
          scoped: true,
          conversationID,
          unchanged: false,
          ...list,
        }),
      ),
    );
    return yield* longPoll(yield* read, input, {
      deadline,
      ...(yield* listDoorbell(conversationID)),
      read,
      isSettled: () => false,
    });
  }
  const { read, isRelevant, forgetDiff } = detailReader(sessionID, { ...input, conversationID });
  const initial = yield* read;
  const detail = yield* longPoll(initial, input, {
    deadline,
    events: OPENCODE_DOORBELL_EVENTS,
    isRelevant,
    read,
    // A file can change without any event, so the diff is read again.
    lastRead: Effect.suspend(() => {
      forgetDiff();
      return read;
    }).pipe(Effect.map((last) => (lostOnlyDiff(initial, last) ? initial : last))),
    // A turn that needs input can still move on once the user answers.
    isSettled: (snapshot) => TERMINAL_STATES.has(snapshot.state),
  });
  yield* logTrimmed(sessionID, !detail.unchanged && detail.truncated);
  return detail;
});

/**
 * Whether a retry is worth handing back to the caller, which may rather cancel than wait: a long
 * delay, repeated failures or a refusal. `afterRetryAt` skips the retries it has already seen.
 */
const isStalledRetry = (
  retry: RetryView | undefined,
  now: number,
  afterRetryAt: number | undefined,
): boolean =>
  retry !== undefined &&
  (afterRetryAt === undefined || retry.at > afterRetryAt) &&
  (retry.at - now >= STALLED_RETRY_WAIT_MS ||
    retry.attempt >= STALLED_RETRY_ATTEMPTS ||
    (retry.status !== undefined && HOPELESS_STATUSES.has(retry.status)));

export const waitForTurn = Effect.fn("waitForTurn")(function* (
  input: WaitInput,
): Effect.fn.Return<WaitOutput, HandlerError, OpenCodeGateway> {
  const { sessionID } = input;
  const timeoutSeconds = Math.max(
    1,
    Math.min(input.timeoutSeconds ?? DEFAULT_WAIT_TIMEOUT_SECONDS, MAX_WAIT_TIMEOUT_SECONDS),
  );
  const timeoutMs = timeoutSeconds * 1_000;
  /**
   * The event loop stops here. A last look and the diff read can follow, bounded by
   * `LAST_LOOK_TIMEOUT_MS` and by at most `DIFF_TIMEOUT_MS`.
   */
  const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;

  // Diffs are costly to compute, so they are read once, after the loop.
  const first = yield* readSnapshot(sessionID, {
    includeDiff: false,
    messageID: input.messageID,
  }).pipe(before(deadline));
  if (Option.isNone(first)) {
    return yield* new OpenCodeServiceError({
      message: `OpenCode did not answer within ${timeoutSeconds} s while session ${sessionID} was being read. Call wait again.`,
    });
  }
  let latest: StatusDetailOutput = first.value.detail;
  let stopped = false;
  /** Keeps `detail` as the latest, and says whether the wait ends on it. */
  const observe = (detail: StatusDetailOutput) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      latest = detail;
      stopped =
        WAIT_STOP_STATES.has(detail.state) || isStalledRetry(detail.retry, now, input.afterRetryAt);
      return stopped;
    });
  // Without a `messageID`, stay on the turn seen first even if another prompt arrives.
  const messageID = latest.messageID ?? undefined;
  if (!(yield* observe(latest))) {
    // A restarting service must not end a long wait; the next wakeup reads again.
    const probe = readSnapshot(sessionID, { includeDiff: false, messageID }).pipe(
      // Another prompt's result must never be returned as this turn's.
      Effect.tap(({ prompt }) =>
        messageID !== undefined && prompt !== first.value.prompt
          ? Effect.fail(
              new UnknownTurnError({
                sessionID,
                messageID,
                message: replacedMessage(sessionID, messageID),
              }),
            )
          : Effect.void,
      ),
      Effect.flatMap(({ detail }) => observe(detail)),
      Effect.catchTag("OpenCodeServiceError", () => Effect.sync(() => stopped)),
    );
    const woken = yield* readUntil({
      events: OPENCODE_DOORBELL_EVENTS,
      isRelevant: concerns(sessionID),
      read: probe,
      done: Boolean,
      fallbackMs: WAIT_FALLBACK_POLL_MS,
    }).pipe(before(deadline));
    // The turn may have finished without its event arriving, so look once more.
    if (Option.isNone(woken)) {
      yield* probe.pipe(Effect.timeoutOption(Duration.millis(LAST_LOOK_TIMEOUT_MS)));
    }
  }

  // A diff that is too slow must not withhold the turn's result.
  let changes = {};
  if (input.includeDiff !== false && messageID !== undefined && !latest.queued) {
    const left = deadline - (yield* Clock.currentTimeMillis);
    const budgetMs = Math.min(DIFF_TIMEOUT_MS, Math.max(left, LAST_LOOK_TIMEOUT_MS));
    const directory = latest.workspaceUri === undefined ? undefined : latest.directory;
    changes = yield* readDiffs(sessionID, directory, messageID, budgetMs);
  }
  const {
    mode,
    turnToken,
    version,
    unchanged,
    startedAt,
    completedAt,
    updatedAt,
    title,
    conversationID,
    ownerConversationID,
    workspaceUri,
    parts,
    turns,
    omittedTurnCount,
    ...output
  } = latest;
  const result = yield* truncateStatusPayload<WaitOutput>({
    ...output,
    ...changes,
    timedOut: !stopped,
  });
  yield* logTrimmed(sessionID, result.truncated);
  return result;
});

/** Stops one turn. Run it under the session's lock: it decides on what it reads first. */
const interruptTurn = Effect.fnUntraced(function* ({
  sessionID,
  messageID,
  expectedTurnToken,
}: CancelInput): Effect.fn.Return<CancelOutput, HandlerError, OpenCodeGateway> {
  const gateway = yield* OpenCodeGateway;
  const result = (outcome: CancelOutcome, state: RunState): CancelOutput => ({
    sessionID,
    messageID,
    outcome,
    state,
  });
  const reread = resolveTurn(
    sessionID,
    messageID,
    gateway.listMessages(sessionID, undefined, turnOptions(messageID)),
  );
  // Inbox first: a prompt delivered between the two reads then shows up in the messages.
  const read = Effect.gen(function* () {
    const inbox = yield* gateway.listInbox(sessionID);
    return { inbox, turn: yield* reread };
  });

  /** The turn's state, with whatever blocks it now. */
  const readState = (turn: Turn) =>
    readBlockers(sessionID).pipe(Effect.map((blockers) => blockers(turn).state));
  const leaveStale = (turn: Turn) =>
    readState(turn).pipe(Effect.map((state) => result("stale_turn", state)));

  let current = yield* read;
  const baselinePrompt = current.turn.prompt;
  /**
   * Whether this is not the turn the caller meant, or not the one first read here, but one sent
   * under its ID since.
   */
  const isReplaced = ({ prompt }: Turn): boolean =>
    (expectedTurnToken !== undefined && tokenOf(prompt) !== expectedTurnToken) ||
    prompt !== baselinePrompt;
  if (isReplaced(current.turn)) return yield* leaveStale(current.turn);
  if (current.turn.queued) {
    const failure = yield* gateway
      .cancelInbox(sessionID, messageID)
      .pipe(Effect.as(undefined), Effect.catch(Effect.succeed));
    // OpenCode also reports success when the prompt had already left the inbox, so look again.
    const after = yield* read.pipe(
      // Only a prompt that is gone was cancelled; a replaced one fails the call.
      Effect.catchIf(
        (error) => error._tag === "UnknownTurnError" && !error.replaced,
        () => Effect.succeed(undefined),
      ),
    );
    if (after === undefined) return result("interrupted", "interrupted");
    if (isReplaced(after.turn)) return yield* leaveStale(after.turn);
    if (after.turn.queued) {
      return yield* failure ??
        new OpenCodeServiceError({
          message: `OpenCode kept turn ${messageID} queued. Call cancel again.`,
        });
    }
    current = after;
  }

  // Interrupting acts on the whole session, so it must not reach a newer turn. Prompts already in
  // `turn.history` are judged by `turn.latest`, not by a stale inbox snapshot taken before delivery.
  const isSuperseded = ({ turn, inbox }: typeof current) => {
    if (!turn.latest || isReplaced(turn)) return true;
    const delivered = new Set(
      turn.history.flatMap((message) => (message.type === "user" ? [message.id] : [])),
    );
    return inbox.some(
      (item) =>
        item.type === "user" &&
        item.id !== messageID &&
        !delivered.has(item.id) &&
        sentAfter(item, turn),
    );
  };
  // Read once more right before interrupting, for a prompt sent or delivered since.
  if (!current.turn.idle && !isSuperseded(current)) current = yield* read;
  const { turn } = current;
  if (isSuperseded(current)) return yield* leaveStale(turn);
  if (turn.idle || turn.halted) return result("already_completed", yield* readState(turn));
  const { interrupted } = yield* gateway.interruptSession(sessionID);
  // OpenCode accepts an interrupt before it records how the turn ended, and the turn may have
  // finished on its own first, so report the record rather than the request.
  let ended: Turn = turn;
  const probe = reread.pipe(Effect.tap((value) => Effect.sync(() => (ended = value))));
  const recorded = ({ outcome = "succeeded" }: RawTurnMessage) =>
    result(outcome === "interrupted" ? "interrupted" : "already_completed", outcome);
  // One deadline for everything read after the interrupt, so that no hung read can outlast it.
  const deadline = (yield* Clock.currentTimeMillis) + SETTLE_TIMEOUT_MS;
  if (!interrupted) {
    yield* probe.pipe(before(deadline));
    if (ended.idle) return recorded(ended.idle);
    return yield* new OpenCodeServiceError({
      message: `OpenCode had nothing running to interrupt for turn ${messageID}, and no recorded outcome could be read for it. Check status.`,
    });
  }

  // An accepted interrupt stays accepted even if the service cannot be read back.
  const tolerant = probe.pipe(
    Effect.catchTag("OpenCodeServiceError", () => Effect.sync(() => ended)),
  );
  const settle = Effect.gen(function* () {
    if (!(yield* tolerant).idle) {
      yield* readUntil({
        events: OPENCODE_DOORBELL_EVENTS,
        isRelevant: concerns(sessionID),
        read: tolerant,
        done: (value) => value.idle !== undefined,
        fallbackMs: SETTLE_POLL_MS,
      });
    }
  });
  // Stops short of the deadline, which leaves time to see what still blocks an unfinished turn.
  yield* settle.pipe(before(deadline - SETTLE_BLOCKERS_MS));
  if (ended.idle) return recorded(ended.idle);
  const state = yield* readState(ended).pipe(
    Effect.catchTag("OpenCodeServiceError", () => Effect.succeed(stateOf(ended, [], []))),
    before(deadline),
  );
  return result(
    "interrupt_requested",
    Option.getOrElse(state, () => stateOf(ended, [], [])),
  );
});

export const cancelTurn = Effect.fn("cancelTurn")(function* (
  input: CancelInput,
): Effect.fn.Return<CancelOutput, HandlerError, OpenCodeGateway> {
  return yield* Effect.gen(function* () {
    // Read under the lock: ownership can change while this waits for it.
    const { rootConversationID } = yield* requireSession(input.sessionID);
    return yield* interruptTurn(input).pipe(Effect.ensuring(invalidateList(rootConversationID)));
  }).pipe(withSessionLock(input.sessionID));
});
