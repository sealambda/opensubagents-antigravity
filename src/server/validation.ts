// SPDX-License-Identifier: MPL-2.0
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Data, Effect } from "effect";
import {
  DEFAULT_MAX_BYTES,
  MANAGED_BY_VALUE,
  MAX_RESULT_BYTES,
  MAX_USER_PART_CHARS,
  MIN_RESULT_BYTES,
  SAME_MS_RESTART_GRACE_MS,
} from "../shared/constants.js";
import type { ModelSpec, RawSession, RawTurnMessage } from "../shared/contracts.js";
import type {
  FileDiffView,
  PendingFormView,
  PendingPermissionView,
  RetryView,
  RunState,
  StatusToolOutput,
  ToolCallView,
  TurnOutline,
  TurnPart,
  TurnUserPart,
} from "../shared/schema.js";
import { InvalidDirectoryError, InvalidModelError } from "./errors.js";

const TRIMMED_PATCH_CHARS = 2_000;
const TRIMMED_TOOL_IO_CHARS = 500;
const TRIMMED_TEXT_CHARS = 2_000;
const TRIMMED_PENDING_CHARS = 2_000;
/** Turns the outline keeps before any of a turn's own text is cut. */
const TRIMMED_TURN_OUTLINES = 10;
const MINIMAL_FIELD_CHARS = 100;
const MODEL_SPEC = /^([^\s/#]+)\/([^\s#]+)(?:#([^\s#]+))?$/;

/** A result whose identifiers alone exceed the budget: cutting one would name something else. */
export class ResultTooLargeError extends Data.TaggedError("ResultTooLarge")<{
  readonly message: string;
}> {}

export function validateDirectory(directory: string): Effect.Effect<string, InvalidDirectoryError> {
  const invalid = (reason: string) =>
    new InvalidDirectoryError({
      directory,
      message: `Invalid directory ${JSON.stringify(directory)}: ${reason}. Pass the absolute path of an existing directory.`,
    });

  if (directory === "" || directory.includes("\0") || !path.isAbsolute(directory)) {
    return Effect.fail(invalid("not an absolute path"));
  }
  return Effect.tryPromise({
    try: async () => {
      const resolved = await realpath(directory);
      return { resolved, isDirectory: (await stat(resolved)).isDirectory() };
    },
    catch: () => invalid("it does not exist or cannot be read"),
  }).pipe(
    Effect.flatMap(({ resolved, isDirectory }) =>
      isDirectory ? Effect.succeed(resolved) : Effect.fail(invalid("not a directory")),
    ),
  );
}

export function parseModelSpec(raw: string): Effect.Effect<ModelSpec, InvalidModelError> {
  const [, providerID, id, variant] = MODEL_SPEC.exec(raw) ?? [];
  if (providerID === undefined || id === undefined) {
    return Effect.fail(
      new InvalidModelError({
        model: raw,
        message: `Invalid model ${JSON.stringify(raw)}: expected provider/model or provider/model#variant.`,
      }),
    );
  }
  return Effect.succeed({ providerID, id, ...(variant === undefined ? {} : { variant }) });
}

type Ownership = Pick<RawSession, "managedBy" | "parentID" | "fork">;

/** Whether this plugin created a session. Children and forks only inherit its metadata. */
const isOwnedSession = (session: Ownership): boolean =>
  session.managedBy === MANAGED_BY_VALUE && !session.parentID && !session.fork;

/** Whether this plugin may read or act on a session: it created it, or the user opted out. */
export const isAccessibleSession = (session: Ownership): boolean =>
  isOwnedSession(session) || process.env["OPENCODE_ALLOW_UNMANAGED_SESSIONS"] === "1";

/** Whether a session may be listed in a conversation. The unmanaged opt-in never widens this. */
export const belongsToConversation = (
  session: Ownership & Pick<RawSession, "rootConversationID">,
  conversationID: string,
): boolean => isOwnedSession(session) && session.rootConversationID === conversationID;

/** Busy since it was last idle, so any recorded outcome belongs to an earlier execution. */
const isBusy = ({ busyAt, idleAt }: Pick<RawSession, "busyAt" | "idleAt">): boolean =>
  busyAt !== undefined && busyAt > (idleAt ?? 0);

/**
 * Whether execution restarted at or after `idleAt`, so a queued prompt is no longer parked. A tie
 * counts only for `SAME_MS_RESTART_GRACE_MS`: OpenCode can restart in the millisecond the last
 * execution ended, and an execution can also start and fail within one.
 */
export const restartedSince = (
  busyAt: number | undefined,
  idleAt: number | undefined,
  now: number,
): boolean =>
  busyAt !== undefined &&
  idleAt !== undefined &&
  (busyAt > idleAt || (busyAt === idleAt && now - idleAt < SAME_MS_RESTART_GRACE_MS));

/** Whether an execution that ended like this can leave prompts waiting in the inbox. */
export const leavesPromptsWaiting = (outcome: RawSession["outcome"]): boolean =>
  outcome === "failed" || outcome === "interrupted";

/** A listed session's state; `queuedAt` is when its newest waiting prompt was queued. */
export function summaryState(
  session: RawSession,
  blocked: boolean,
  active: boolean,
  queuedAt: number | undefined,
  now: number,
): RunState {
  if (blocked) return "needs_input";
  // A session that stopped on a failure or an interrupt after a prompt was queued left it waiting.
  const pending =
    queuedAt !== undefined &&
    (restartedSince(session.busyAt, session.idleAt, now) ||
      !(
        leavesPromptsWaiting(session.outcome) &&
        session.idleAt !== undefined &&
        session.idleAt >= queuedAt
      ));
  if (active || pending || isBusy(session)) return "running";
  return session.outcome ?? "succeeded";
}

/**
 * The directory the session was in at `messages[index]`: the one its next move left, else the one
 * its last move went to, which is newer than a `current` read before it, else `current`.
 * `undefined` when the next move does not name where it left.
 */
export function directoryAt(
  messages: readonly Pick<RawTurnMessage, "type" | "directory" | "previousDirectory">[],
  index: number,
  current: string | undefined,
): string | undefined {
  const isMove = ({ type }: Pick<RawTurnMessage, "type">) => type === "location-switched";
  const next = messages.slice(index + 1).find(isMove);
  if (next !== undefined) return next.previousDirectory;
  const last = messages.slice(0, index + 1).findLast(isMove);
  return last === undefined ? current : last.directory;
}

/**
 * The position of the last delivered prompt, or -1 without one. Delivery order decides, not send
 * time: the prompt delivered last is the one an interrupt would reach.
 */
export const newestPromptIndex = (messages: readonly Pick<RawTurnMessage, "type">[]): number =>
  messages.findLastIndex(({ type }) => type === "user");

/**
 * Where the replies to the prompt at `start` end, exclusive: before the next prompt, or right after
 * the marker that ends the execution. A synthetic message before that marker continues the turn, as
 * after an output limit or a restart, or for a finished background shell.
 */
export function turnEnd(messages: readonly Pick<RawTurnMessage, "type">[], start: number): number {
  const end = messages.findIndex(
    ({ type }, index) => index > start && (type === "user" || type === "idle"),
  );
  if (end === -1) return messages.length;
  return messages[end]?.type === "idle" ? end + 1 : end;
}

/** Whether a message records work of an execution, which can fail or wait on a retry. */
export const isStep = ({ type }: Pick<RawTurnMessage, "type">): boolean =>
  type === "assistant" || type === "compaction";

/** The provider retry an unfinished step waits on. */
export const retryOf = (step: RawTurnMessage | undefined): RetryView | undefined =>
  step?.type === "assistant" && step.completedAt === undefined ? step.retry : undefined;

/**
 * When a step that left its execution without an end marker was written: one that failed, or that
 * waits on a retry, which only an active session still will. `undefined` for any other message.
 */
export function stepStoppedAt(step: RawTurnMessage | undefined): number | undefined {
  if (step === undefined || !isStep(step)) return undefined;
  const retry = retryOf(step);
  if (retry !== undefined) return step.createdAt ?? retry.at;
  const failed =
    step.error !== undefined || step.finish === "error" || step.compactionStatus === "failed";
  return failed ? (step.completedAt ?? step.createdAt) : undefined;
}

/**
 * A `file://` URI for an existing path whose real location is inside the workspace, following
 * symlinks on both sides; `null` for anything missing or outside.
 */
export async function resolveWorkspaceFileUri(
  filePath: string,
  workspaceDir: string,
): Promise<string | null> {
  try {
    const workspace = await realpath(workspaceDir);
    const target = await realpath(path.resolve(workspace, filePath));
    const inside = target === workspace || target.startsWith(workspace + path.sep);
    return inside ? pathToFileURL(target).href : null;
  } catch {
    return null;
  }
}

export const byteLength = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

export const clip = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars).toWellFormed()}…`;

/** Keeps about `keep` characters, split between the start and the end of the text. */
export const headAndTail = (text: string, keep: number): string => {
  if (keep >= text.length) return text;
  if (keep === 0) return "";
  const head = text.slice(0, Math.ceil(keep / 2));
  const tail = text.slice(text.length - Math.floor(keep / 2));
  return `${head}\n…\n${tail}`.toWellFormed();
};

/** Largest `keep` in `[0, max]` whose candidate fits, or the `keep = 0` candidate if none does. */
export function largestFitting<A>(
  max: number,
  build: (keep: number) => A,
  fits: (value: A) => boolean,
): A {
  let low = 0;
  let high = max;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(build(middle))) low = middle;
    else high = middle - 1;
  }
  return build(low);
}

/** The same object when the patch already fits, so callers can tell whether it was cut. */
const trimPatch = (diff: FileDiffView, maxChars: number): FileDiffView =>
  diff.patch.length <= maxChars
    ? diff
    : { ...diff, patch: maxChars === 0 ? "" : clip(diff.patch, maxChars), clipped: true };

/** Cuts a tool call's text fields and patches, marking it `clipped` only if something was cut. */
export function trimTool(
  tool: ToolCallView,
  ioChars: number,
  patchChars: number,
  cut: (text: string, keep: number) => string = clip,
): ToolCallView {
  let clipped = false;
  const short = (text: string) => {
    if (text.length <= ioChars) return text;
    clipped = true;
    return cut(text, ioChars);
  };
  const { summary, input, output, error, patches, ...rest } = tool;
  const trimmed: ToolCallView = {
    ...rest,
    summary: short(summary),
    ...(input === undefined ? {} : { input: short(input) }),
    ...(output === undefined ? {} : { output: short(output) }),
    ...(error === undefined ? {} : { error: short(error) }),
    ...(patches === undefined
      ? {}
      : {
          patches: patches.map((patch) => {
            const next = trimPatch(patch, patchChars);
            if (next !== patch) clipped = true;
            return next;
          }),
        }),
  };
  return clipped ? { ...trimmed, clipped: true } : trimmed;
}

/** A prompt as a part of its turn. */
export function userPart(
  id: string,
  text: string,
  createdAt: number | undefined,
  queued = false,
): TurnUserPart {
  return {
    type: "user",
    id,
    text: clip(text, MAX_USER_PART_CHARS),
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(queued ? { queued } : {}),
    ...(text.length > MAX_USER_PART_CHARS ? { clipped: true } : {}),
  };
}

/** A turn's `tools` and `text` are views of its `parts`, so the three cannot disagree. */
export const toolsOf = (parts: readonly TurnPart[]): ToolCallView[] =>
  parts.flatMap((part) => (part.type === "tool" ? [part.tool] : []));

export const textOf = (parts: readonly TurnPart[]): string =>
  parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");

/** What a status or wait result can give up. Only the status detail carries `parts`. */
interface BudgetedPayload {
  readonly sessionID: string;
  readonly messageID: string | null;
  readonly directory: string;
  readonly workspaceUri?: string | undefined;
  readonly model?: string | undefined;
  readonly title?: string;
  readonly conversationID?: string | undefined;
  readonly ownerConversationID?: string | undefined;
  readonly tools: ToolCallView[];
  readonly omittedToolCount?: number | undefined;
  readonly parts?: TurnPart[];
  readonly diffs: FileDiffView[];
  readonly omittedDiffCount?: number | undefined;
  readonly text: string;
  readonly textClipped?: boolean | undefined;
  readonly retry?: RetryView | undefined;
  readonly turns?: TurnOutline[] | undefined;
  readonly omittedTurnCount?: number | undefined;
  readonly error: string | null;
  readonly pendingPermissions: PendingPermissionView[];
  readonly omittedPermissionCount?: number | undefined;
  readonly pendingForms: PendingFormView[];
  readonly omittedFormCount?: number | undefined;
  readonly truncated: boolean;
}

function withParts<A extends BudgetedPayload>(value: A, parts: TurnPart[]): A {
  const text = textOf(parts);
  return {
    ...value,
    parts,
    tools: toolsOf(parts),
    text,
    ...(text === value.text ? {} : { textClipped: true }),
  };
}

/**
 * Replaces the tool calls: the n-th tool part is the n-th tool call, and a shorter list means the
 * oldest calls were dropped, and counted, along with what was written before them. Prompts stay.
 */
function withTools<A extends BudgetedPayload>(value: A, tools: ToolCallView[]): A {
  const dropped = value.tools.length - tools.length;
  const counted: A =
    dropped > 0 ? { ...value, omittedToolCount: (value.omittedToolCount ?? 0) + dropped } : value;
  if (value.parts === undefined) return { ...counted, tools };
  const calls = value.parts.flatMap((part, index) => (part.type === "tool" ? [index] : []));
  const start = dropped > 0 ? (calls[dropped - 1] ?? -1) + 1 : 0;
  let next = 0;
  const parts = value.parts.flatMap((part, index): TurnPart[] => {
    if (part.type === "user") return [part];
    if (index < start) return [];
    if (part.type !== "tool") return [part];
    const tool = tools[next++];
    return tool === undefined ? [] : [{ ...part, tool }];
  });
  // The newest prose outlives the calls around it: it goes only when text itself is cut.
  const newestText = value.parts.findLast((part) => part.type === "text");
  if (newestText !== undefined && !parts.some((part) => part.type === "text")) {
    // After the prompt that opens the turn.
    parts.splice(parts[0]?.type === "user" ? 1 : 0, 0, newestText);
  }
  return withParts(counted, parts);
}

/** Cuts the text to about `keep` characters; its newest parts get them first. */
function withText<A extends BudgetedPayload>(value: A, keep: number): A {
  if (keep >= value.text.length) return value;
  if (value.parts === undefined) return { ...value, text: headAndTail(value.text, keep) };
  let left = keep;
  const newestFirst = value.parts.toReversed().flatMap((part): TurnPart[] => {
    if (part.type !== "text") return [part];
    const share = Math.min(part.text.length, left);
    left -= share;
    if (share === part.text.length) return [part];
    return share === 0 ? [] : [{ ...part, text: headAndTail(part.text, share), clipped: true }];
  });
  return withParts(value, newestFirst.toReversed());
}

function trimPatches<A extends BudgetedPayload>(value: A, maxChars: number): A {
  return withTools(
    { ...value, diffs: value.diffs.map((diff) => trimPatch(diff, maxChars)) },
    value.tools.map((tool) => trimTool(tool, Number.POSITIVE_INFINITY, maxChars)),
  );
}

function trimToolIO<A extends BudgetedPayload>(value: A): A {
  return withTools(
    {
      ...value,
      error: value.error === null ? null : clip(value.error, TRIMMED_TOOL_IO_CHARS),
    },
    value.tools.map((tool) => trimTool(tool, TRIMMED_TOOL_IO_CHARS, 0)),
  );
}

function dropToolIO<A extends BudgetedPayload>(value: A): A {
  return withTools(
    value,
    value.tools.map((tool) => {
      const { input, output, patches, ...rest } = tool;
      return input === undefined && output === undefined && patches === undefined
        ? tool
        : { ...rest, clipped: true };
    }),
  );
}

/** Shortens pending requests without dropping any: the user has to answer every one. */
function trimPending<A extends BudgetedPayload>(value: A, maxChars: number): A {
  const short = (text: string) => clip(text, maxChars);
  return {
    ...value,
    pendingPermissions: value.pendingPermissions.map((permission) => ({
      ...permission,
      action: short(permission.action),
      resource: short(permission.resource),
      ...(permission.message === undefined ? {} : { message: short(permission.message) }),
    })),
    pendingForms: value.pendingForms.map((form) => ({
      ...form,
      title: short(form.title),
      ...(form.description === undefined ? {} : { description: short(form.description) }),
    })),
  };
}

/** Shortens what surrounds the reply: the prompts, the notices and a retry's reason. */
function trimProse<A extends BudgetedPayload>(value: A, promptChars: number): A {
  const noticeChars = Math.min(promptChars, TRIMMED_TOOL_IO_CHARS);
  return {
    ...value,
    ...(value.retry === undefined
      ? {}
      : { retry: { ...value.retry, message: clip(value.retry.message, noticeChars) } }),
    ...(value.parts === undefined
      ? {}
      : {
          parts: value.parts.map((part): TurnPart => {
            if (part.type === "user" && part.text.length > promptChars) {
              return { ...part, text: clip(part.text, promptChars), clipped: true };
            }
            return part.type === "notice" ? { ...part, text: clip(part.text, noticeChars) } : part;
          }),
        }),
  };
}

/** The newest `keep` turns of the outline, counting the ones left out. */
function newestTurns<A extends BudgetedPayload>(value: A, keep: number): A {
  const { turns, omittedTurnCount = 0 } = value;
  if (turns === undefined || turns.length <= keep) return value;
  return {
    ...value,
    turns: turns.slice(turns.length - keep),
    omittedTurnCount: omittedTurnCount + turns.length - keep,
  };
}

/** Keeps the newest `keep` of the prompts that followed the turn's own, which stays. */
function newestFollowUps<A extends BudgetedPayload>(value: A, keep: number): A {
  const { parts = [], messageID } = value;
  const followUps = parts.filter((part) => part.type === "user" && part.id !== messageID);
  if (followUps.length <= keep) return value;
  const dropped = new Set(followUps.slice(0, followUps.length - keep));
  return { ...value, parts: parts.filter((part) => !dropped.has(part)) };
}

/** Only identity, state, totals and pending requests: what is left when nothing else fits. */
function minimalPayload<A extends BudgetedPayload>(value: A): A {
  const short = (text: string) => clip(text, MINIMAL_FIELD_CHARS);
  return {
    ...value,
    directory: short(value.directory),
    // A cut URI would name another place, and there are no links left to check against it.
    workspaceUri: undefined,
    ...(value.model === undefined ? {} : { model: short(value.model) }),
    ...(value.title === undefined ? {} : { title: short(value.title) }),
    ...(value.retry === undefined
      ? {}
      : { retry: { ...value.retry, type: short(value.retry.type) } }),
    tools: [],
    ...(value.parts === undefined ? {} : { parts: [] }),
    diffs: [],
    omittedDiffCount: (value.omittedDiffCount ?? 0) + value.diffs.length,
    text: "",
    error: null,
  };
}

/** Gives up what only describes the turn. */
function withoutDisplay<A extends BudgetedPayload>(value: A): A {
  return {
    ...value,
    directory: "",
    model: undefined,
    ...(value.title === undefined ? {} : { title: "" }),
  };
}

/** What identifies each request, without the optional prose about it. */
function compactPending<A extends BudgetedPayload>(value: A): A {
  return {
    ...value,
    pendingPermissions: value.pendingPermissions.map(({ id, action, resource }) => ({
      id,
      action,
      resource,
    })),
    pendingForms: value.pendingForms.map(({ id, title }) => ({ id, title })),
  };
}

/** The newest `keep` requests of each kind, counting the ones left out. */
function newestPending<A extends BudgetedPayload>(value: A, keep: number): A {
  const newest = <B>(items: B[]) => items.slice(Math.max(0, items.length - keep));
  const pendingPermissions = newest(value.pendingPermissions);
  const pendingForms = newest(value.pendingForms);
  const permissions = value.pendingPermissions.length - pendingPermissions.length;
  const forms = value.pendingForms.length - pendingForms.length;
  return {
    ...value,
    pendingPermissions,
    pendingForms,
    ...(permissions === 0
      ? {}
      : { omittedPermissionCount: (value.omittedPermissionCount ?? 0) + permissions }),
    ...(forms === 0 ? {} : { omittedFormCount: (value.omittedFormCount ?? 0) + forms }),
  };
}

const byteLimit = (maxBytes: number): number =>
  Math.max(MIN_RESULT_BYTES, Math.min(maxBytes, MAX_RESULT_BYTES));

/** `value`, unless it is still over budget after everything that may be cut was. */
const withinLimit = <A>(value: A, limit: number): Effect.Effect<A, ResultTooLargeError> =>
  byteLength(value) <= limit
    ? Effect.succeed(value)
    : Effect.fail(
        new ResultTooLargeError({
          message: `The identifiers of this result do not fit ${limit} bytes. Call status with a larger maxBytes.`,
        }),
      );

/**
 * Shrinks a payload to its byte budget, giving up bulk before facts: patches, tool input and
 * output, long prompts, old turns of the outline, old follow-up prompts, old text, old tool calls,
 * and only then changed files. Pending requests go last, and any that have to go are counted.
 * Identifiers are never cut. Never mutates.
 */
export function truncateStatusPayload<A extends BudgetedPayload>(
  payload: A,
  maxBytes: number = DEFAULT_MAX_BYTES,
): Effect.Effect<A, ResultTooLargeError> {
  const limit = byteLimit(maxBytes);
  return withinLimit(shrinkStatus(payload, limit), limit);
}

function shrinkStatus<A extends BudgetedPayload>(payload: A, limit: number): A {
  const fits = (value: A) => byteLength(value) <= limit;
  if (fits(payload)) return payload;

  let result: A = { ...payload, truncated: true };
  const promptChars = Math.min(TRIMMED_TEXT_CHARS, Math.floor(limit / 8));
  for (const shrink of [
    (value: A) => trimPatches(value, TRIMMED_PATCH_CHARS),
    (value: A) => trimPatches(value, 0),
    (value: A) => trimToolIO(value),
    (value: A) => dropToolIO(value),
    (value: A) => trimPending(value, TRIMMED_PENDING_CHARS),
    (value: A) => trimProse(value, promptChars),
    (value: A) => newestTurns(value, TRIMMED_TURN_OUTLINES),
  ]) {
    result = shrink(result);
    if (fits(result)) return result;
  }

  const summaryChars = Math.min(result.text.length, TRIMMED_TEXT_CHARS, Math.floor(limit / 8));
  // Follow-ups go before they would cost the turn its text or a changed file.
  const base = largestFitting(
    result.parts?.filter((part) => part.type === "user").length ?? 0,
    (keep) => newestFollowUps(result, keep),
    (value) => fits(withTools(withText(value, summaryChars), [])),
  );
  const longerText = largestFitting(
    base.text.length - summaryChars,
    (extra) => withText(base, summaryChars + extra),
    fits,
  );
  if (fits(longerText)) return longerText;

  const summarized = withText(base, summaryChars);
  const fewerTools = largestFitting(
    summarized.tools.length,
    (keep) => withTools(summarized, summarized.tools.slice(summarized.tools.length - keep)),
    fits,
  );
  if (fits(fewerTools)) return fewerTools;

  // The outline goes before the newest text does.
  const bare = withTools(base, []);
  const fewerTurns = largestFitting(
    bare.turns?.length ?? 0,
    (keep) => newestTurns(withText(bare, summaryChars), keep),
    fits,
  );
  if (fits(fewerTurns)) return fewerTurns;

  // The rest of the text goes before any changed file does.
  const unlisted = newestTurns(bare, 0);
  const shorterText = largestFitting(summaryChars, (keep) => withText(unlisted, keep), fits);
  if (fits(shorterText)) return shorterText;

  const { diffs, omittedDiffCount = 0 } = shorterText;
  const fewerDiffs = largestFitting(
    diffs.length,
    (keep) => ({
      ...shorterText,
      diffs: diffs.slice(0, keep),
      omittedDiffCount: omittedDiffCount + diffs.length - keep,
    }),
    fits,
  );
  if (fits(fewerDiffs)) return fewerDiffs;

  const shortened = trimProse(
    trimPending(minimalPayload(fewerDiffs), MINIMAL_FIELD_CHARS),
    MINIMAL_FIELD_CHARS,
  );
  if (fits(shortened)) return shortened;
  const identities = compactPending(shortened);
  if (fits(identities)) return identities;
  const unlabeled = withoutDisplay(identities);
  return largestFitting(
    Math.max(unlabeled.pendingPermissions.length, unlabeled.pendingForms.length),
    (keep) => newestPending(unlabeled, keep),
    fits,
  );
}

/** Fits one tool call, loaded in full, into the budget by cutting its longest fields first. */
export function truncateToolPayload(
  payload: StatusToolOutput,
  maxBytes: number = MAX_RESULT_BYTES,
): Effect.Effect<StatusToolOutput, ResultTooLargeError> {
  const limit = byteLimit(maxBytes);
  return withinLimit(shrinkTool(payload, limit), limit);
}

function shrinkTool(payload: StatusToolOutput, limit: number): StatusToolOutput {
  const fits = (value: StatusToolOutput) => byteLength(value) <= limit;
  if (fits(payload)) return payload;

  const trimmedTo = (tool: ToolCallView): StatusToolOutput => {
    const longest = [
      tool.summary,
      tool.input,
      tool.output,
      tool.error,
      ...(tool.patches ?? []).map((patch) => patch.patch),
    ].reduce((max, text) => Math.max(max, text?.length ?? 0), 0);
    return largestFitting(
      longest,
      (keep) => ({ ...payload, tool: trimTool(tool, keep, keep, headAndTail) }),
      fits,
    );
  };

  const trimmed = trimmedTo(payload.tool);
  if (fits(trimmed)) return trimmed;
  // Too many files to describe: the patch list itself has to go, which makes room for text again.
  const { patches, ...rest } = payload.tool;
  const unpatched = trimmedTo({ ...rest, clipped: true });
  if (fits(unpatched)) return unpatched;
  // Only the name is left to cut: the rest are identifiers, and no patch needs the workspace.
  const { tool, workspaceUri, ...identity } = unpatched;
  return { ...identity, tool: { ...tool, name: clip(tool.name, MINIMAL_FIELD_CHARS) } };
}
