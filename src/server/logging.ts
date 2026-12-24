// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { Effect, Layer, Logger, type LogLevel, Predicate, References } from "effect";
import { LOG_LEVEL_ENV_KEY } from "../shared/constants.js";

const LEVELS: ReadonlyMap<string, LogLevel.LogLevel> = new Map([
  ["", "Info"],
  ["error", "Error"],
  ["warn", "Warn"],
  ["info", "Info"],
  ["debug", "Debug"],
  ["none", "None"],
]);

/** An unrecognized value falls back to `Info`; it is never repeated anywhere. */
export function parseLogLevel(raw: string | undefined): {
  readonly level: LogLevel.LogLevel;
  readonly invalid: boolean;
} {
  const level = LEVELS.get(raw?.trim().toLowerCase() ?? "");
  return level === undefined ? { level: "Info", invalid: true } : { level, invalid: false };
}

const EVENT_NAMES = [
  "server.ready",
  "server.stopping",
  "server.stop_failed",
  "log.invalid_level",
  "service.connected",
  "service.connect_failed",
  "events.dropped",
  "location.not_found",
  "session.archive_failed",
  "session.scan_truncated",
  "tool.completed",
  "tool.interrupted",
  "tool.failed",
  "tool.defect",
  "cache.hit",
  "cache.miss",
  "budget.trimmed",
  "unrecognized",
] as const;

type EventName = (typeof EVENT_NAMES)[number];

const isEventName = (value: unknown): value is EventName =>
  (EVENT_NAMES as readonly unknown[]).includes(value);

type Validator = (value: unknown) => boolean;

const matching =
  (pattern: RegExp): Validator =>
  (value) =>
    Predicate.isString(value) && pattern.test(value);

const oneOf =
  (...allowed: readonly string[]): Validator =>
  (value) =>
    Predicate.isString(value) && allowed.includes(value);

const isCount: Validator = (value) => Number.isSafeInteger(value) && Number(value) >= 0;

const isID = matching(/^[a-z]+_[A-Za-z0-9_-]{1,64}$/);
/** The gateway's `<assistant message ID>:<call ID>`, whose second half a model provider chooses. */
const isToolID = matching(/^[a-z]+_[A-Za-z0-9_-]{1,64}(?::[!-~]{1,128})?$/);
const isName = matching(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

/**
 * The only fields a log line can carry, each with the shape its value must have. Anything else is
 * dropped, so prompts, titles, paths and error messages cannot reach stderr.
 */
const FIELDS = {
  tool: oneOf("start", "status", "wait", "cancel"),
  mode: oneOf("detail", "list", "watch", "tool"),
  scoped: Predicate.isBoolean,
  hasConversationMeta: Predicate.isBoolean,
  timedOut: Predicate.isBoolean,
  truncated: Predicate.isBoolean,
  diffFailed: Predicate.isBoolean,
  cacheHit: Predicate.isBoolean,
  sessionID: isID,
  messageID: isID,
  toolID: isToolID,
  state: oneOf("running", "succeeded", "failed", "interrupted", "needs_input"),
  outcome: oneOf("interrupted", "interrupt_requested", "already_completed", "stale_turn"),
  omittedPermissionCount: isCount,
  omittedFormCount: isCount,
  omittedDiffCount: isCount,
  durationMs: isCount,
  errorTag: isName,
  errorName: isName,
  operation: matching(/^[a-zA-Z0-9._-]{1,64}$/),
  reason: matching(/^[a-z0-9_-]{1,32}$/),
  signal: oneOf("SIGINT", "SIGTERM", "stdin_eof"),
  version: matching(/^[0-9A-Za-z._-]{1,32}$/),
  node: matching(/^v[0-9.]{1,32}$/),
} satisfies Record<string, Validator>;

export type LogFields = { readonly [Key in keyof typeof FIELDS]?: unknown };

/**
 * A caller chooses its IDs, so an ID can spell anything, prefix included: each is written as the
 * field's own prefix and a digest, which still matches the lines about one session, turn or tool.
 */
const ID_PREFIXES: ReadonlyMap<string, string> = new Map([
  ["sessionID", "ses"],
  ["messageID", "msg"],
  ["toolID", "tool"],
]);

const redact = (key: string, value: unknown): unknown => {
  const prefix = ID_PREFIXES.get(key);
  return prefix === undefined
    ? value
    : `${prefix}_${createHash("sha256").update(String(value)).digest("hex").slice(0, 12)}`;
};

const pickSafeFields = (annotations: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(FIELDS).flatMap(([key, isSafe]) =>
      Object.hasOwn(annotations, key) && isSafe(annotations[key])
        ? [[key, redact(key, annotations[key])]]
        : [],
    ),
  );

/**
 * One JSON object per line on stderr; stdout belongs to JSON-RPC. It is the privacy boundary: it
 * never reads the cause, and only a known event name and the allowed fields are written.
 */
const stderrLogger = Logger.withConsoleError(
  Logger.make(({ message, logLevel, date, fiber }) => {
    const parts: readonly unknown[] = Array.isArray(message) ? message : [message];
    const [event] = parts;
    return JSON.stringify({
      ts: date.toISOString(),
      level: logLevel.toLowerCase(),
      event: parts.length === 1 && isEventName(event) ? event : "unrecognized",
      ...pickSafeFields(fiber.getRef(References.CurrentLogAnnotations)),
    });
  }),
);

export const makeLoggingLayer = (rawLevel?: string) =>
  Layer.mergeAll(
    Logger.layer([stderrLogger]),
    Layer.succeed(References.MinimumLogLevel, parseLogLevel(rawLevel).level),
    // Effect would otherwise log the whole cause of a failure nobody handled.
    Layer.succeed(References.UnhandledLogLevel, undefined),
  );

/** Reads the level from the environment each time the layer is built. */
export const loggingLayer = Layer.unwrap(
  Effect.sync(() => makeLoggingLayer(process.env[LOG_LEVEL_ENV_KEY])),
);

export const logEvent = (
  level: LogLevel.Severity,
  event: EventName,
  fields: LogFields = {},
): Effect.Effect<void> =>
  Effect.logWithLevel(level)(event).pipe(Effect.annotateLogs({ ...fields }));

/** `logEvent` for code that runs outside a runtime. */
export const logEventNow = (...args: Parameters<typeof logEvent>): void =>
  Effect.runSync(logEvent(...args).pipe(Effect.provide(loggingLayer)));
