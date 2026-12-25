// SPDX-License-Identifier: MPL-2.0
/** Holds a response until something changes: the session list, one turn, or the side pane's both. */
import { Clock, Duration, Effect, Option, Queue } from "effect";
import {
  type DoorbellEventType,
  MAX_COMPLETED_SESSIONS,
  OPENCODE_DOORBELL_EVENTS,
  OPENCODE_LIST_DOORBELL_EVENTS,
  OPENCODE_RETRY_END_EVENTS,
  TERMINAL_STATES,
} from "../shared/constants.js";
import {
  OpenCodeGateway,
  type OpenCodeGatewayApi,
  type RawGatewayEvent,
} from "../shared/contracts.js";
import type {
  SessionSummary,
  StatusDetailOutput,
  StatusInput,
  StatusWatchOutput,
} from "../shared/schema.js";
import { logEvent } from "./logging.js";
import {
  computeSnapshotVersion,
  type DetailInput,
  type DiffCache,
  type HandlerError,
  logTrimmed,
  lostOnlyDiff,
  readDetail,
} from "./turn-snapshot.js";

/** Version of the list a caller without a conversation gets, which never changes. */
export const UNSCOPED_VERSION = "unscoped";
const RECONNECT_BASE_MS = 250;
const RECONNECT_MAX_MS = 5_000;
/** Lets a burst of events cause few reads: the first is immediate, the rest are coalesced. */
const EVENT_DEBOUNCE_MS = 50;
/** How long a last read gets once the time waited for is over. */
export const LAST_LOOK_TIMEOUT_MS = 250;
/** How long a side-pane watch may answer from the last session list it read. */
const LIST_CACHE_TTL_MS = 3_000;
const LIST_CACHE_MAX_ENTRIES = 32;
const LIST_EVENTS: ReadonlySet<string> = new Set(OPENCODE_LIST_DOORBELL_EVENTS);
const RETRY_END_EVENTS: ReadonlySet<string> = new Set(OPENCODE_RETRY_END_EVENTS);
/** What a wait for a session list subscribes to. */
const LIST_SUBSCRIPTION: readonly DoorbellEventType[] = [
  ...OPENCODE_LIST_DOORBELL_EVENTS,
  ...OPENCODE_RETRY_END_EVENTS,
];
/** Events after which a turn's files may differ: lifecycle ones but a retry's, and ended tools. */
const DIFF_EVENTS: ReadonlySet<string> = new Set([
  ...OPENCODE_LIST_DOORBELL_EVENTS.filter((event) => event !== "session.retry.scheduled"),
  "session.tool.success",
  "session.tool.failed",
]);

interface SessionList {
  readonly sessions: SessionSummary[];
  readonly version: string;
}

/** Each conversation's last session list. It never stands in for an ownership check. */
interface ListCache {
  /** Moves on every invalidation, so that a read which overlapped one is not kept. */
  epoch: number;
  readonly entries: Map<string, SessionList & { readonly fetchedAt: number }>;
}

/** One per gateway, so that a list lives no longer than the connection it was read through. */
const listCaches = new WeakMap<OpenCodeGatewayApi, ListCache>();

function listCacheOf(gateway: OpenCodeGatewayApi): ListCache {
  const cache = listCaches.get(gateway) ?? { epoch: 0, entries: new Map() };
  listCaches.set(gateway, cache);
  return cache;
}

function forgetList(cache: ListCache, conversationID: string): void {
  cache.epoch += 1;
  cache.entries.delete(conversationID);
}

/**
 * Whether an event can have changed a conversation's list, whose cached copy is then forgotten. A
 * step starts or ends all the time, so it counts only for a session the list shows as retrying.
 */
function changedList(
  cache: ListCache,
  conversationID: string,
  { type, sessionID }: RawGatewayEvent,
): boolean {
  const showsRetry = () =>
    cache.entries
      .get(conversationID)
      ?.sessions.some(
        (session) => session.sessionID === sessionID && session.state === "retrying",
      ) === true;
  const changed = LIST_EVENTS.has(type) || (RETRY_END_EVENTS.has(type) && showsRetry());
  if (changed) forgetList(cache, conversationID);
  return changed;
}

/** What wakes a wait for a conversation's session list. */
export const listDoorbell = Effect.fnUntraced(function* (conversationID: string) {
  const cache = listCacheOf(yield* OpenCodeGateway);
  return {
    events: LIST_SUBSCRIPTION,
    // `server.connected` covers what may have been missed.
    isRelevant: (event: RawGatewayEvent): boolean =>
      changedList(cache, conversationID, event) || event.type === "server.connected",
  };
});

export const invalidateList = Effect.fnUntraced(function* (conversationID: string | undefined) {
  const gateway = yield* OpenCodeGateway;
  if (conversationID !== undefined) forgetList(listCacheOf(gateway), conversationID);
});

export const readSessionList = Effect.fnUntraced(function* (conversationID: string) {
  const gateway = yield* OpenCodeGateway;
  const cache = listCacheOf(gateway);
  const { epoch } = cache;
  const fetchedAt = yield* Clock.currentTimeMillis;
  const sessions = [...(yield* gateway.listSessions(MAX_COMPLETED_SESSIONS, conversationID))];
  const list: SessionList = { sessions, version: computeSnapshotVersion(sessions) };
  if (cache.epoch === epoch) {
    // Deleting first moves the entry to the end, so the first one is the least recently read.
    cache.entries.delete(conversationID);
    cache.entries.set(conversationID, { ...list, fetchedAt });
    const [oldest] = cache.entries.keys();
    if (cache.entries.size > LIST_CACHE_MAX_ENTRIES && oldest !== undefined) {
      cache.entries.delete(oldest);
    }
  }
  return list;
});

/** The last list read for this conversation, while it is still fresh. */
const recentSessionList = Effect.fnUntraced(function* (conversationID: string) {
  const entry = listCacheOf(yield* OpenCodeGateway).entries.get(conversationID);
  const now = yield* Clock.currentTimeMillis;
  return entry !== undefined && now - entry.fetchedAt < LIST_CACHE_TTL_MS ? entry : undefined;
});

/**
 * Re-reads authoritative state on every doorbell until `done` accepts it. SSE events only wake
 * the loop, their data is never used. Runs until interrupted, which closes the stream.
 */
export const readUntil = Effect.fnUntraced(function* <A>(options: {
  readonly events: readonly DoorbellEventType[];
  /** Ignore the events this rejects. */
  readonly isRelevant: (event: RawGatewayEvent) => boolean;
  readonly read: Effect.Effect<A, HandlerError, OpenCodeGateway>;
  readonly done: (value: A) => boolean;
  /** Also re-read after this long without any event. */
  readonly fallbackMs?: number;
}) {
  const gateway = yield* OpenCodeGateway;
  const doorbell = yield* Queue.sliding<void>(1);
  let failures = 0;

  const subscribe = Effect.suspend(() => {
    const controller = new AbortController();
    return gateway
      .subscribeEvents(options.events, controller.signal, (event) => {
        if (event.type === "server.connected") failures = 0;
        if (options.isRelevant(event)) Queue.offerUnsafe(doorbell, undefined);
      })
      .pipe(Effect.ensuring(Effect.sync(() => controller.abort())));
  });

  // Reconnects with full jitter after a lost service; a protocol error ends the whole read.
  const listen = Effect.gen(function* () {
    let level: "Warn" | "Debug" = "Warn";
    while (true) {
      yield* subscribe.pipe(Effect.catchTag("OpenCodeServiceError", () => Effect.void));
      // The stream ended on its own, so events may be missed until it is back.
      yield* logEvent(level, "events.dropped");
      level = "Debug";
      const ceiling = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** failures);
      failures += 1;
      yield* Effect.sleep(Duration.millis(Math.random() * ceiling));
    }
  });

  const consume = Effect.gen(function* () {
    const wakeup =
      options.fallbackMs === undefined
        ? Queue.take(doorbell)
        : Queue.take(doorbell).pipe(Effect.timeoutOption(Duration.millis(options.fallbackMs)));
    while (true) {
      yield* wakeup;
      // This read covers what has rung so far; later events ring again.
      yield* Queue.clear(doorbell);
      const value = yield* options.read;
      if (options.done(value)) return value;
      yield* Effect.sleep(Duration.millis(EVENT_DEBOUNCE_MS));
    }
  });

  return yield* Effect.raceFirst(consume, listen);
});

/** Events of this session, plus those without one, which cover anything missed. */
export const concerns =
  (sessionID: string) =>
  (event: RawGatewayEvent): boolean =>
    event.sessionID === undefined || event.sessionID === sessionID;

/** Re-reads one turn, keeping its diff until an event or finished work can have changed it. */
export const detailReader = (sessionID: string, input: DetailInput) => {
  const cache: DiffCache = { generation: 0 };
  return {
    read: readDetail(sessionID, input, cache),
    /** Makes the next read ask for the diff again. */
    forgetDiff: (): void => {
      cache.generation += 1;
    },
    isRelevant: (event: RawGatewayEvent): boolean => {
      if (!concerns(sessionID)(event)) return false;
      if (DIFF_EVENTS.has(event.type)) cache.generation += 1;
      return true;
    },
  };
};

/** Holds the response until `deadline` while the caller already has this version. */
export const longPoll = Effect.fnUntraced(function* <
  A extends { readonly version: string; readonly unchanged: boolean },
>(
  initial: A,
  input: StatusInput,
  options: {
    readonly deadline: number;
    readonly events: readonly DoorbellEventType[];
    readonly isRelevant: (event: RawGatewayEvent) => boolean;
    readonly read: Effect.Effect<A, HandlerError, OpenCodeGateway>;
    /** The read before a heartbeat, when it has to trust less than `read` does. */
    readonly lastRead?: Effect.Effect<A, HandlerError, OpenCodeGateway>;
    readonly isSettled: (value: A) => boolean;
  },
) {
  if (initial.version !== input.afterVersion) return initial;
  const unchanged = { ...initial, unchanged: true };
  const remaining = options.deadline - (yield* Clock.currentTimeMillis);
  if (remaining <= 0 || options.isSettled(initial)) return unchanged;
  const changed = yield* readUntil({
    events: options.events,
    isRelevant: options.isRelevant,
    read: options.read,
    done: (value) => value.version !== input.afterVersion || options.isSettled(value),
  }).pipe(Effect.timeoutOption(Duration.millis(remaining)));
  if (Option.isSome(changed)) return changed.value;
  // The stream may have missed the change or never connected, so look once more. What a slow read
  // would have found, the caller's next poll reads.
  const last = yield* (options.lastRead ?? options.read).pipe(
    Effect.timeoutOption(Duration.millis(LAST_LOOK_TIMEOUT_MS)),
  );
  return Option.isNone(last) || last.value.version === input.afterVersion ? unchanged : last.value;
});

/**
 * The side pane's combined long poll: the conversation's sessions and the selected turn, each
 * returned only when it differs from the version the caller has.
 */
export const watchPane = Effect.fnUntraced(function* (
  input: StatusInput,
  conversationID: string | undefined,
  deadline: number,
) {
  const { sessionID, afterVersion, afterListVersion } = input;
  const scoped = conversationID !== undefined;
  if (!scoped && sessionID === undefined) {
    return {
      mode: "watch",
      scoped,
      listVersion: UNSCOPED_VERSION,
      listChanged: false,
      detailChanged: false,
      unchanged: true,
      sessions: [],
    } satisfies StatusWatchOutput;
  }

  const cache = listCacheOf(yield* OpenCodeGateway);
  /** The conversation's list, from the cache when it is recent and `reusable` accepts it. */
  const readList = Effect.fnUntraced(function* (
    reusable: (recent: SessionList) => boolean,
  ): Effect.fn.Return<SessionList, HandlerError, OpenCodeGateway> {
    if (conversationID === undefined) return { sessions: [], version: UNSCOPED_VERSION };
    const recent = yield* recentSessionList(conversationID);
    const hit = recent !== undefined && reusable(recent) ? recent : undefined;
    yield* logEvent("Debug", hit ? "cache.hit" : "cache.miss", { cacheHit: hit !== undefined });
    return hit ?? (yield* readSessionList(conversationID));
  });
  // A selected turn wakes the watch far more often than the list changes. Without one, the list
  // is all there is to watch, so it is always read.
  const rereadList = readList(() => sessionID !== undefined);
  const selected =
    sessionID === undefined ? undefined : detailReader(sessionID, { ...input, conversationID });
  const readSelected: Effect.Effect<StatusDetailOutput | undefined, HandlerError, OpenCodeGateway> =
    selected?.read ?? Effect.succeed(undefined);

  let [list, detail] = yield* Effect.all(
    [
      readList((recent) => sessionID !== undefined && recent.version === afterListVersion),
      readSelected,
    ],
    { concurrency: "unbounded" },
  );
  const compare = () => ({
    list,
    detail,
    listChanged: scoped && list.version !== afterListVersion,
    detailChanged: detail !== undefined && detail.version !== afterVersion,
  });
  const changed = (value: ReturnType<typeof compare>) => value.listChanged || value.detailChanged;

  let current = compare();
  const remaining = deadline - (yield* Clock.currentTimeMillis);
  if (!changed(current) && remaining > 0) {
    // Which of the two the events since the last read could have changed.
    let staleList = false;
    let staleDetail = false;
    const look = Effect.fnUntraced(function* (
      nextList: typeof rereadList,
      nextDetail: typeof readSelected,
    ) {
      [list, detail] = yield* Effect.all([nextList, nextDetail], { concurrency: "unbounded" });
      return compare();
    });
    const reread = Effect.suspend(() => {
      const nextList = staleList ? rereadList : Effect.succeed(list);
      const nextDetail = staleDetail ? readSelected : Effect.succeed(detail);
      staleList = false;
      staleDetail = false;
      return look(nextList, nextDetail);
    });
    const woken = yield* readUntil({
      // A finished turn only moves again through a lifecycle event.
      events:
        detail !== undefined && !TERMINAL_STATES.has(detail.state)
          ? OPENCODE_DOORBELL_EVENTS
          : LIST_SUBSCRIPTION,
      isRelevant: (event) => {
        const changesList =
          conversationID !== undefined && changedList(cache, conversationID, event);
        // `server.connected` changes nothing by itself: it only covers what may have been missed.
        const forList = changesList || (scoped && event.type === "server.connected");
        const forDetail = selected?.isRelevant(event) ?? false;
        staleList ||= forList;
        staleDetail ||= forDetail;
        return forList || forDetail;
      },
      read: reread,
      done: changed,
    }).pipe(Effect.timeoutOption(Duration.millis(remaining)));
    if (Option.isSome(woken)) {
      current = woken.value;
    } else {
      // The stream may have missed the change or never connected, so look once more, reusing
      // neither the recent list nor the diff. A restarting or slow service leaves the heartbeat as
      // it was.
      selected?.forgetDiff();
      const seen = current;
      current = yield* look(
        readList(() => false),
        readSelected,
      ).pipe(
        Effect.timeoutOption(Duration.millis(LAST_LOOK_TIMEOUT_MS)),
        Effect.map(Option.getOrElse(() => seen)),
        Effect.catchTag("OpenCodeServiceError", () => Effect.succeed(seen)),
      );
      // When nothing else changed, the detail read before stands. A response that reports a new
      // list anyway says that the diff failed too.
      if (!current.listChanged && lostOnlyDiff(seen.detail, detail)) {
        detail = seen.detail;
        current = compare();
      }
    }
  }

  const { listChanged, detailChanged } = current;
  if (detailChanged && current.detail !== undefined) {
    yield* logTrimmed(current.detail.sessionID, current.detail.truncated);
  }
  return {
    mode: "watch",
    scoped,
    ...(conversationID === undefined ? {} : { conversationID }),
    listVersion: current.list.version,
    ...(current.detail === undefined ? {} : { detailVersion: current.detail.version }),
    listChanged,
    detailChanged,
    unchanged: !changed(current),
    ...(listChanged || !scoped ? { sessions: current.list.sessions } : {}),
    ...(detailChanged && current.detail !== undefined ? { detail: current.detail } : {}),
  } satisfies StatusWatchOutput;
});
