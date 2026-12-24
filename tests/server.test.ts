// SPDX-License-Identifier: MPL-2.0
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Clock, Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InvalidDirectoryError,
  InvalidModelError,
  OpenCodeServiceError,
  PromptMismatchError,
  SessionAccessError,
  SessionNotFoundError,
  UnknownToolError,
  UnknownTurnError,
  UpstreamProtocolError,
} from "../src/server/errors.js";
import { cancelTurn, getStatus, startTurn, waitForTurn } from "../src/server/handlers.js";
import {
  parseModelSpec,
  ResultTooLargeError,
  resolveWorkspaceFileUri,
  truncateStatusPayload,
  truncateToolPayload,
  userPart,
  validateDirectory,
} from "../src/server/validation.js";
import {
  DEFAULT_MAX_BYTES,
  MANAGED_BY_KEY,
  MANAGED_BY_VALUE,
  MAX_COMPLETED_SESSIONS,
  MAX_RESULT_BYTES,
  MAX_TURN_OUTLINES,
  MAX_USER_PART_CHARS,
  MAX_WAIT_MS,
  MIN_RESULT_BYTES,
  ROOT_CONVERSATION_METADATA_KEY,
  SAME_MS_RESTART_GRACE_MS,
  STALLED_RETRY_ATTEMPTS,
  STALLED_RETRY_WAIT_MS,
} from "../src/shared/constants.js";
import { OpenCodeGateway, type RawTurnMessage } from "../src/shared/contracts.js";
import {
  type FileDiffView,
  type RetryView,
  type StatusDetailOutput,
  StatusDetailOutputSchema,
  type StatusInput,
  type StatusListOutput,
  type StatusOutput,
  StatusOutputSchema,
  type StatusToolOutput,
  type StatusWatchOutput,
  type ToolCallView,
  type TurnPart,
} from "../src/shared/schema.js";
import { cleanSessionTitle } from "../src/shared/title.js";
import { COST, FakeGateway, TOKENS } from "./fake-gateway.js";

let workspace: string;
let otherWorkspace: string;
let filePath: string;
let fake: FakeGateway;

beforeAll(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ag-opencode-test-")));
  workspace = join(root, "repo");
  otherWorkspace = join(root, "other");
  filePath = join(root, "file.txt");
  await mkdir(workspace);
  await mkdir(otherWorkspace);
  await writeFile(filePath, "not a directory");
  await symlink(workspace, join(root, "link"));
});

afterAll(async () => {
  await rm(join(workspace, ".."), { recursive: true, force: true });
});

/** What a test adds to a message of `fake`, by its ID. */
let amendments: Map<string, Partial<RawTurnMessage>>;

/** Gives delivered prompts their part, as the real gateway does, and applies the amendments. */
function likeTheGateway(gateway: FakeGateway): void {
  const { listMessages } = gateway;
  const complete = (message: RawTurnMessage): RawTurnMessage => ({
    ...message,
    ...(message.type === "user"
      ? {
          parts: [
            userPart(message.id, message.promptText ?? "", message.sentAt ?? message.createdAt),
          ],
        }
      : {}),
    ...amendments.get(message.id),
  });
  Object.assign(gateway, {
    listMessages: (...args: Parameters<typeof listMessages>) =>
      listMessages(...args).pipe(Effect.map((messages) => messages.map(complete))),
  });
}

beforeEach(() => {
  fake = new FakeGateway();
  amendments = new Map();
  likeTheGateway(fake);
});

function run<A, E>(effect: Effect.Effect<A, E, OpenCodeGateway>): Promise<A> {
  return Effect.runPromise(Effect.provide(effect, Layer.succeed(OpenCodeGateway, fake)));
}

function failureOf<A, E>(effect: Effect.Effect<A, E, OpenCodeGateway>): Promise<E> {
  return run(Effect.flip(effect));
}

function asDetail(output: StatusOutput): StatusDetailOutput {
  if (output.mode !== "detail") throw new Error(`Expected detail mode, got ${output.mode}`);
  return output;
}

async function status(input: StatusInput): Promise<StatusDetailOutput> {
  return asDetail(await run(getStatus(input)));
}

/** A status call as the host makes it, checked against the wire schema. */
async function statusAs(
  conversationID: string | undefined,
  input: StatusInput,
): Promise<StatusOutput> {
  return StatusOutputSchema.parse(await run(getStatus(input, conversationID)));
}

async function list(conversationID: string | undefined, input: StatusInput = {}) {
  const output = await statusAs(conversationID, input);
  if (output.mode !== "list") throw new Error(`Expected list mode, got ${output.mode}`);
  return output satisfies StatusListOutput;
}

async function watch(conversationID: string | undefined, input: StatusInput = {}) {
  const output = await statusAs(conversationID, { ...input, watch: true });
  if (output.mode !== "watch") throw new Error(`Expected watch mode, got ${output.mode}`);
  return output satisfies StatusWatchOutput;
}

async function toolCall(input: StatusInput): Promise<StatusToolOutput> {
  const output = await statusAs(undefined, input);
  if (output.mode !== "tool") throw new Error(`Expected tool mode, got ${output.mode}`);
  return output;
}

const sessionIDs = (output: { sessions?: readonly { sessionID: string }[] | undefined }) =>
  output.sessions?.map((session) => session.sessionID);

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

async function timed<A>(promise: Promise<A>): Promise<{ value: A; elapsedMs: number }> {
  const startedAt = performance.now();
  const value = await promise;
  return { value, elapsedMs: performance.now() - startedAt };
}

/** Starts `call`, and 20 ms after it subscribes to events, applies `change` and rings. */
async function ringDuring<A>(
  call: () => Promise<A>,
  change: () => void,
): Promise<{ value: A; elapsedMs: number }> {
  const subscribed = fake.nextSubscription();
  const pending = timed(call());
  await Promise.race([subscribed, pending]);
  await delay(20);
  change();
  return pending;
}

function runningTurn(): { sessionID: string; messageID: string } {
  const sessionID = fake.addSession(workspace);
  const messageID = fake.beginTurn(sessionID);
  return { sessionID, messageID };
}

const tool = (id: string): ToolCallView => ({
  id,
  name: "read",
  status: "completed",
  summary: `Read ${id}`,
});

const diff: FileDiffView = {
  file: "src/index.ts",
  status: "modified",
  additions: 2,
  deletions: 1,
  patch: "@@ -1 +1,2 @@",
};

const permission = { id: "perm_1", action: "bash", resource: "rm -rf build" };

/** A turn's parts, with the `tools` and `text` that follow from them. */
function turnContent(text: string, tools: ToolCallView[]) {
  const parts: TurnPart[] = [
    { type: "text", id: "text_0", text },
    ...tools.map((call) => ({ type: "tool" as const, id: call.id, tool: call })),
  ];
  return { parts, tools, text };
}

/** `tools` and `text` must say exactly what `parts` says. */
function expectConsistent({ parts, tools, text }: StatusDetailOutput) {
  expect(tools).toEqual(parts.flatMap((part) => (part.type === "tool" ? [part.tool] : [])));
  expect(text).toBe(
    parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n"),
  );
}

describe("validateDirectory", () => {
  it("accepts an existing directory and returns its canonical path", async () => {
    await expect(run(validateDirectory(tmpdir()))).resolves.toBe(await realpath(tmpdir()));
  });

  it("resolves symlinks", async () => {
    await expect(run(validateDirectory(join(workspace, "..", "link")))).resolves.toBe(workspace);
  });

  it.each([
    ["a relative path", () => "./foo"],
    ["a missing directory", () => join(workspace, "missing")],
    ["a file", () => filePath],
    ["a null byte", () => `${workspace}\0`],
  ])("rejects %s", async (_label, directory) => {
    const error = await failureOf(validateDirectory(directory()));
    expect(error).toBeInstanceOf(InvalidDirectoryError);
  });
});

describe("parseModelSpec", () => {
  it.each([
    ["openai/gpt-6.3-astra#high", { providerID: "openai", id: "gpt-6.3-astra", variant: "high" }],
    ["claude-agent/haiku", { providerID: "claude-agent", id: "haiku" }],
  ])("parses %s", async (raw, expected) => {
    await expect(run(parseModelSpec(raw))).resolves.toEqual(expected);
  });

  it.each(["no-slash", "/missing-provider", "provider/", "provider/model#"])(
    "rejects %s",
    async (raw) => {
      await expect(failureOf(parseModelSpec(raw))).resolves.toBeInstanceOf(InvalidModelError);
    },
  );
});

describe("startTurn", () => {
  const prompt = `Refactor the parser. ${"Keep behavior identical. ".repeat(400)}`;

  it("creates a restricted session in the canonical directory and returns compactly", async () => {
    const output = await run(
      startTurn({
        prompt,
        directory: join(workspace, "..", "link"),
        model: "openai/gpt-6.3-astra#high",
      }),
    );

    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]).toMatchObject({
      directory: workspace,
      agent: "general",
      model: { providerID: "openai", id: "gpt-6.3-astra", variant: "high" },
    });
    // Exactly these: a later rule could reopen what they deny.
    expect(fake.created[0]?.permissions).toEqual([
      { action: "subagent", resource: "*", effect: "deny" },
      { action: "question", resource: "*", effect: "deny" },
    ]);
    expect(fake.prompts).toHaveLength(1);
    expect(fake.prompts[0]?.text).toContain(prompt);
    expect(output).toMatchObject({ state: "running", directory: workspace });
    expect(output.sessionID).toBe(fake.prompts[0]?.sessionID);
    const messages = await Effect.runPromise(fake.listMessages(output.sessionID));
    expect(output.messageID).toBe(messages.at(-1)?.id);
    expect(output.model).toContain("gpt-6.3-astra");
    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThan(1024);
  });

  it("resumes a session that belongs to the directory", async () => {
    const sessionID = fake.addSession(workspace);

    const output = await run(startTurn({ prompt: "continue", directory: workspace, sessionID }));

    expect(output.sessionID).toBe(sessionID);
    expect(fake.created).toHaveLength(0);
    expect(fake.prompts.map((sent) => sent.sessionID)).toEqual([sessionID]);
  });

  it("refuses to resume a session from another directory", async () => {
    const sessionID = fake.addSession(workspace);

    const error = await failureOf(
      startTurn({ prompt: "continue", directory: otherWorkspace, sessionID }),
    );

    expect(error).toBeInstanceOf(SessionAccessError);
    expect(fake.prompts).toHaveLength(0);
  });

  it("falls back to the directory's default model", async () => {
    fake.defaultModelId = "claude-agent/haiku";

    await run(startTurn({ prompt: "hello", directory: workspace }));

    expect(fake.defaultModelCalls).toContain(workspace);
    expect(fake.created[0]?.model).toEqual({ providerID: "claude-agent", id: "haiku" });
  });

  it("fails when there is no default model", async () => {
    fake.defaultModelId = null;

    const error = await failureOf(startTurn({ prompt: "hello", directory: workspace }));

    expect(error).toBeInstanceOf(InvalidModelError);
    expect(fake.created).toHaveLength(0);
    expect(fake.prompts).toHaveLength(0);
  });
});

describe("getStatus", () => {
  it("scopes a resumed session to the messages after messageID", async () => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "OLD ANSWER", tools: [tool("old")] });
    fake.finishTurn(sessionID, "succeeded");
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "NEW PARTIAL", tools: [tool("new")] });

    const output = await status({ sessionID, messageID });

    expect(output).toMatchObject({ state: "running", messageID });
    expect(output.text).toContain("NEW PARTIAL");
    expect(output.text).not.toContain("OLD ANSWER");
    expect(output.tools.map((call) => call.id)).toEqual(["new"]);
  });

  it("reports needs_input while a permission is pending", async () => {
    const turn = runningTurn();
    fake.askPermission(turn.sessionID, permission);

    const output = await status(turn);

    expect(output.state).toBe("needs_input");
    expect(output.pendingPermissions).toEqual([permission]);
  });

  it("lists the conversation's sessions when no sessionID is given", async () => {
    const own = { rootConversationID: "conv_a" };
    const ids = [fake.addSession(workspace, own), fake.addSession(otherWorkspace, own)];

    const output = await list("conv_a");

    expect(output).toMatchObject({ scoped: true, conversationID: "conv_a" });
    expect(sessionIDs(output)?.sort()).toEqual(ids.sort());
    expect(fake.listRequests).toEqual([
      { limit: MAX_COMPLETED_SESSIONS, conversationID: "conv_a" },
    ]);
  });

  it("wakes a long poll when an event changes the snapshot", async () => {
    const turn = runningTurn();
    const first = await status(turn);

    const { value, elapsedMs } = await ringDuring(
      () => status({ ...turn, afterVersion: first.version, waitMs: 2000 }),
      () => {
        fake.reply(turn.sessionID, { text: "fresh output" });
        fake.emit("session.text.ended", turn.sessionID);
      },
    );

    expect(value.unchanged).toBe(false);
    expect(value.version).not.toBe(first.version);
    expect(value.text).toContain("fresh output");
    expect(elapsedMs).toBeLessThan(1_000);
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("returns an unchanged heartbeat when waitMs elapses", async () => {
    const turn = runningTurn();
    const first = await status(turn);

    const { value, elapsedMs } = await timed(
      status({ ...turn, afterVersion: first.version, waitMs: 80 }),
    );

    expect(value.unchanged).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(60);
    expect(elapsedMs).toBeLessThan(500);
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("clamps an oversized waitMs and aborts its subscription", async () => {
    const turn = runningTurn();
    const first = await status(turn);

    const { value, elapsedMs } = await timed(
      status({ ...turn, afterVersion: first.version, waitMs: 999_999 }),
    );

    expect(value.unchanged).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(MAX_WAIT_MS - 100);
    expect(elapsedMs).toBeLessThan(MAX_WAIT_MS + 1_500);
    expect(fake.signals.length).toBeGreaterThan(0);
    expect(fake.signals.every((signal) => signal.aborted)).toBe(true);
    expect(fake.openSubscriptions()).toBe(0);
  });
});

describe("truncateStatusPayload", () => {
  // Multi-byte characters make a limit counted in UTF-16 units overshoot the byte budget.
  const bulk = (bytes: number) => "é€😀x".repeat(Math.ceil(bytes / 10));

  function hugeSnapshot(): StatusDetailOutput {
    const indexes = [0, 1, 2, 3, 4];
    return {
      mode: "detail",
      sessionID: "ses_huge",
      messageID: "msg_huge",
      title: "Huge",
      queued: false,
      diffFailed: false,
      pendingForms: [],
      version: "v1",
      unchanged: false,
      state: "succeeded",
      directory: "/work/repo",
      startedAt: 1,
      updatedAt: 2,
      ...turnContent(
        bulk(500_000),
        indexes.map((index) => ({
          ...tool(`tool_${index}`),
          input: "{}",
          output: bulk(110_000),
        })),
      ),
      diffs: indexes.map((index) => ({
        ...diff,
        file: `src/file-${index}.ts`,
        patch: bulk(110_000),
      })),
      pendingPermissions: [],
      tokens: TOKENS,
      cost: COST,
      error: null,
      truncated: false,
    };
  }

  function deepFreeze<T>(value: T): T {
    if (typeof value === "object" && value !== null) {
      for (const child of Object.values(value)) deepFreeze(child);
      Object.freeze(value);
    }
    return value;
  }

  it.each([
    ["the default budget", undefined, DEFAULT_MAX_BYTES],
    ["the largest budget", Number.MAX_SAFE_INTEGER, MAX_RESULT_BYTES],
    ["a custom maxBytes", 16_384, 16_384],
  ])("fits %s without mutating the input", (_label, maxBytes, limit) => {
    const input = deepFreeze(hugeSnapshot());
    expect(Buffer.byteLength(JSON.stringify(input), "utf8")).toBeGreaterThan(1.5 * 1024 * 1024);

    const output = Effect.runSync(truncateStatusPayload(input, maxBytes));

    expect(Buffer.byteLength(JSON.stringify(output), "utf8")).toBeLessThanOrEqual(limit);
    expect(output.truncated).toBe(true);
    expect(StatusDetailOutputSchema.safeParse(output).success).toBe(true);
    expect(output).toMatchObject({ sessionID: "ses_huge", state: "succeeded" });
    expectConsistent(output);
    expect(input).toEqual(hugeSnapshot());
  });
});

describe("waitForTurn", () => {
  it("returns at once when the turn is already terminal", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "done" });
    fake.finishTurn(turn.sessionID);

    const { value, elapsedMs } = await timed(run(waitForTurn({ ...turn, timeoutSeconds: 5 })));

    expect(value).toMatchObject({ state: "succeeded", timedOut: false });
    expect(value.text).toContain("done");
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it("wakes on session.idle and returns the final result", async () => {
    const turn = runningTurn();

    const { value, elapsedMs } = await ringDuring(
      () => run(waitForTurn({ ...turn, timeoutSeconds: 10, includeDiff: true })),
      () => {
        fake.reply(turn.sessionID, { text: "final answer", tools: [tool("edit")] });
        fake.setDiffs(turn.sessionID, [diff]);
        fake.finishTurn(turn.sessionID);
        fake.emit("session.idle", turn.sessionID);
      },
    );

    expect(value).toMatchObject({ state: "succeeded", timedOut: false, cost: COST });
    expect(value.text).toContain("final answer");
    expect(value.tools.map((call) => call.id)).toEqual(["edit"]);
    expect(value.diffs).toEqual([{ ...diff, fileUri: expect.stringMatching(/src\/index\.ts$/) }]);
    expect(value.tokens).toEqual(TOKENS);
    // Below WAIT_FALLBACK_POLL_MS, so the event woke it rather than the fallback poll.
    expect(elapsedMs).toBeLessThan(1_000);
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("stops with needs_input when a permission is asked", async () => {
    const turn = runningTurn();

    const { value, elapsedMs } = await ringDuring(
      () => run(waitForTurn({ ...turn, timeoutSeconds: 10 })),
      () => {
        fake.askPermission(turn.sessionID, permission);
        fake.emit("permission.asked", turn.sessionID);
      },
    );

    expect(value).toMatchObject({ state: "needs_input", timedOut: false });
    expect(value.pendingPermissions).toEqual([permission]);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("returns the current snapshot with timedOut when the timeout expires", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "still working" });

    const { value, elapsedMs } = await timed(run(waitForTurn({ ...turn, timeoutSeconds: 2 })));

    expect(value).toMatchObject({ state: "running", timedOut: true });
    expect(value.text).toContain("still working");
    // Not before the timeout, less the timers' rounding.
    expect(elapsedMs).toBeGreaterThanOrEqual(1_950);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("still sees a turn that finishes shortly before the timeout", async () => {
    const turn = runningTurn();
    const subscribed = fake.nextSubscription();

    const output = await run(
      Effect.gen(function* () {
        const wait = yield* Effect.forkChild(waitForTurn({ ...turn, timeoutSeconds: 5 }));
        yield* Effect.promise(() => subscribed);
        // Past the old 10% (500 ms) reserve, while still short of the 5 s timeout and fallback poll.
        yield* TestClock.adjust("4700 millis");
        expect(wait.pollUnsafe()).toBeUndefined();
        fake.finishTurn(turn.sessionID);
        fake.emit("session.idle", turn.sessionID);
        // Any in-flight `server.connected` probe uses real `realpath` I/O and may enter the
        // 50 ms debounce after the clock moved; step past it without crossing 5,000 ms.
        while (wait.pollUnsafe() === undefined) {
          yield* Effect.promise(() => delay(10));
          if ((yield* Clock.currentTimeMillis) < 4_950) yield* TestClock.adjust("10 millis");
        }
        return yield* Fiber.join(wait);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(output).toMatchObject({ state: "succeeded", timedOut: false });
  });

  it("holds a finished turn back no more than 5 s for its diff", async () => {
    const turn = runningTurn();
    fake.finishTurn(turn.sessionID);
    fake.hangDiffs = true;

    const output = await run(
      Effect.gen(function* () {
        const wait = yield* Effect.forkChild(waitForTurn({ ...turn, timeoutSeconds: 3_000 }));
        yield* Effect.promise(() => vi.waitFor(() => expect(fake.diffRequests).toHaveLength(1)));
        yield* TestClock.adjust("4999 millis");
        expect(wait.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        return yield* Fiber.join(wait);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(output).toMatchObject({ state: "succeeded", timedOut: false, diffFailed: true });
  });

  it.each([
    ["status", false],
    ["a watch", true],
  ])("holds %s back no more than 5 s for its first diff", async (_label, watch) => {
    const { sessionID } = runningTurn();
    fake.hangDiffs = true;

    const output = await run(
      Effect.gen(function* () {
        const read = yield* Effect.forkChild(getStatus({ sessionID, watch, waitMs: 4_000 }));
        yield* Effect.promise(() => vi.waitFor(() => expect(fake.diffRequests).toHaveLength(1)));
        yield* TestClock.adjust("4999 millis");
        expect(read.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        return yield* Fiber.join(read);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    const unread = { diffFailed: true, diffs: [] };
    expect(output).toMatchObject(watch ? { detail: unread } : unread);
  });
});

describe("cancelTurn", () => {
  it("interrupts the active turn", async () => {
    const turn = runningTurn();

    const output = await run(cancelTurn(turn));

    expect(fake.interrupts).toEqual([turn.sessionID]);
    expect(output).toEqual({ ...turn, outcome: "interrupted", state: "interrupted" });
  });

  it("leaves a completed turn alone", async () => {
    const turn = runningTurn();
    fake.finishTurn(turn.sessionID);

    const output = await run(cancelTurn(turn));

    expect(fake.interrupts).toEqual([]);
    expect(output).toMatchObject({ outcome: "already_completed", state: "succeeded" });
  });

  it("does not interrupt a newer turn on behalf of a stale one", async () => {
    const turn = runningTurn();
    fake.finishTurn(turn.sessionID);
    fake.beginTurn(turn.sessionID);

    const output = await run(cancelTurn(turn));

    expect(fake.interrupts).toEqual([]);
    expect(output.outcome).toBe("stale_turn");
  });
});

describe("a queued prompt replaced under its ID", () => {
  const messageID = "msg_reused";

  /** A prompt waiting under `messageID`, with a send time if this plugin sent it. */
  function waiting(sessionID: string, text: string, sentAt?: number): void {
    if (sentAt !== undefined) fake.setSentAt(messageID, sentAt);
    fake.enqueueTurn(sessionID, text, messageID);
  }

  /** Cancels the waiting prompt and sends another under its ID, as another client can. */
  function replace(sessionID: string, text: string, sentAt?: number): void {
    Effect.runSync(fake.cancelInbox(sessionID, messageID));
    waiting(sessionID, text, sentAt);
  }

  const replacements = [
    ["another client's prompt", undefined, "second", undefined],
    ["the same text sent by this plugin again", 100, "first", 200],
  ] as const;

  it.each(replacements)(
    "never reports %s as the turn of a retried start",
    async (_label, _sentAt, text, replacedAt) => {
      const sessionID = fake.addSession(workspace);
      fake.queuePrompts = true;
      const input = { prompt: "first", directory: workspace, sessionID, clientTurnID: messageID };
      await run(startTurn(input));
      // Replaced right after the retry has seen its own prompt waiting.
      fake.afterInboxRead = () => replace(sessionID, text, replacedAt);

      const error = await failureOf(startTurn(input));

      expect(error).toBeInstanceOf(PromptMismatchError);
      expect(error.message).toContain("cancelled and replaced by a newer prompt");
    },
  );

  it("holds a cancel and a new start back until a retry has read its turn", async () => {
    const sessionID = fake.addSession(workspace);
    fake.queuePrompts = true;
    const input = { prompt: "first", directory: workspace, sessionID, clientTurnID: messageID };
    const first = await run(startTurn(input));
    const listMessages = fake.listMessages;
    let replacing: Promise<unknown> = Promise.resolve();
    // The retry's read-back is slow, and meanwhile the turn is cancelled and its ID used again.
    vi.spyOn(fake, "listMessages").mockImplementationOnce((...args) => {
      replacing = run(cancelTurn({ sessionID, messageID })).then(() =>
        run(startTurn({ ...input, prompt: "second" })),
      );
      return Effect.sleep("50 millis").pipe(Effect.andThen(listMessages(...args)));
    });

    await expect(run(startTurn(input))).resolves.toMatchObject({
      messageID,
      startedAt: first.startedAt,
    });
    await replacing;
    expect(fake.prompts.map((sent) => sent.text)).toEqual(["first", "second"]);
  });

  it.each(replacements)(
    "fails a wait instead of returning the result of %s",
    async (_label, sentAt, text, replacedAt) => {
      const sessionID = fake.addSession(workspace);
      waiting(sessionID, "first", sentAt);

      const { value } = await ringDuring(
        () => failureOf(waitForTurn({ sessionID, messageID, timeoutSeconds: 5 })),
        () => {
          replace(sessionID, text, replacedAt);
          fake.deliverTurn(sessionID, messageID);
          fake.reply(sessionID, { text: "REPLACEMENT RESULT" });
          fake.finishTurn(sessionID);
          fake.emit("session.idle", sessionID);
        },
      );

      expect(value).toBeInstanceOf(UnknownTurnError);
      expect(value).toMatchObject({
        sessionID,
        messageID,
        message: `Turn ${messageID} in session ${sessionID} was cancelled and replaced by a newer prompt with the same ID.`,
      });
    },
  );

  it.each(["queued", "running"])(
    "leaves a %s replacement alone when cancel names the replaced turn's token",
    async (where) => {
      const sessionID = fake.addSession(workspace);
      waiting(sessionID, "first", 100);
      const { turnToken } = await status({ sessionID, messageID });
      replace(sessionID, "second", 200);
      if (where === "running") fake.deliverTurn(sessionID, messageID);
      fake.cancelledInbox.length = 0;

      const output = await run(cancelTurn({ sessionID, messageID, expectedTurnToken: turnToken }));

      expect(output).toEqual({ sessionID, messageID, outcome: "stale_turn", state: "running" });
      expect(fake.cancelledInbox).toEqual([]);
      expect(fake.interrupts).toEqual([]);
    },
  );

  it.each([
    ["queued", "names the replaced turn's token", true],
    ["delivered", "names the replaced turn's token", true],
    ["queued", "names no token", false],
    ["delivered", "names no token", false],
  ] as const)(
    "leaves a %s replacement that arrives during the cancellation alone when cancel %s",
    async (where, _label, named) => {
      const sessionID = fake.addSession(workspace);
      waiting(sessionID, "first", 100);
      const { turnToken } = await status({ sessionID, messageID });
      const cancelInbox = fake.cancelInbox;
      vi.spyOn(fake, "cancelInbox").mockImplementationOnce((...args) =>
        cancelInbox(...args).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              waiting(sessionID, "b", 200);
              if (where === "delivered") fake.deliverTurn(sessionID, messageID);
            }),
          ),
        ),
      );

      const output = await run(
        cancelTurn({ sessionID, messageID, ...(named ? { expectedTurnToken: turnToken } : {}) }),
      );

      expect(output).toMatchObject({ outcome: "stale_turn", state: "running" });
      expect(fake.interrupts).toEqual([]);
    },
  );

  it("does not interrupt a prompt that changed right before the interrupt", async () => {
    const turn = runningTurn();
    const listMessages = fake.listMessages;
    let reads = 0;
    // Every read after the first finds another prompt under the ID.
    vi.spyOn(fake, "listMessages").mockImplementation((...args) =>
      listMessages(...args).pipe(
        Effect.map((messages) =>
          ++reads === 1
            ? messages
            : messages.map((message) =>
                message.type === "user" ? { ...message, promptText: "another" } : message,
              ),
        ),
      ),
    );

    await expect(run(cancelTurn(turn))).resolves.toMatchObject({ outcome: "stale_turn" });
    expect(fake.interrupts).toEqual([]);
  });

  it.each([
    ["another client's", undefined],
    ["this plugin's", 100],
  ])("keeps the token of %s prompt from the queue to delivery", async (_label, sentAt) => {
    const sessionID = fake.addSession(workspace);
    waiting(sessionID, "SECRET prompt text", sentAt);
    const queued = await status({ sessionID, messageID });
    fake.deliverTurn(sessionID, messageID);
    const delivered = await status({ sessionID, messageID });

    expect(queued.turnToken).toMatch(/^[0-9a-f]{32}$/);
    expect(delivered.turnToken).toBe(queued.turnToken);
    await expect(
      run(cancelTurn({ sessionID, messageID, expectedTurnToken: queued.turnToken })),
    ).resolves.toMatchObject({ outcome: "interrupted", state: "interrupted" });
    expect(fake.interrupts).toEqual([sessionID]);
  });

  it("gives no token to a session without a prompt", async () => {
    const sessionID = fake.addSession(workspace);

    await expect(status({ sessionID })).resolves.not.toHaveProperty("turnToken");
  });

  it("tells a prompt's hash from a replacement whose text spells it", async () => {
    const sessionID = fake.addSession(workspace);
    fake.queuePrompts = true;
    const metadata = { promptHash: "abc123" };
    await run(fake.sendPrompt({ sessionID, text: "first", id: messageID, metadata }));

    const { value } = await ringDuring(
      () => failureOf(waitForTurn({ sessionID, messageID, timeoutSeconds: 5 })),
      () => {
        replace(sessionID, "abc123");
        fake.deliverTurn(sessionID, messageID);
        fake.finishTurn(sessionID);
        fake.emit("session.idle", sessionID);
      },
    );

    expect(value).toBeInstanceOf(UnknownTurnError);
  });

  /** A prompt waiting under `messageID` behind a failed execution. */
  function parked(): string {
    const sessionID = fake.addSession(workspace);
    waiting(sessionID, "first", 100);
    fake.finishTurn(sessionID, "failed", "boom");
    return sessionID;
  }

  it.each([
    ["status", (sessionID: string) => getStatus({ sessionID, messageID })],
    ["wait", (sessionID: string) => waitForTurn({ sessionID, messageID, timeoutSeconds: 5 })],
  ])("fails %s when a parked prompt is replaced between its two looks", async (_label, call) => {
    const sessionID = parked();
    fake.afterInboxRead = () => {
      replace(sessionID, "second", 200);
      fake.deliverTurn(sessionID, messageID);
      fake.reply(sessionID, { text: "REPLACEMENT RESULT" });
      fake.finishTurn(sessionID);
    };

    const error = await failureOf<unknown, unknown>(call(sessionID));

    expect(error).toBeInstanceOf(UnknownTurnError);
    expect(error).toMatchObject({ message: expect.stringContaining("cancelled and replaced") });
  });

  it("does not report a prompt replaced after a failed cancellation as cancelled", async () => {
    const sessionID = parked();
    vi.spyOn(fake, "cancelInbox").mockImplementationOnce(() => {
      // Past the cancel's own inbox read, so that the replacement lands between the two looks.
      fake.afterInboxRead = () => {
        fake.afterInboxRead = () => replace(sessionID, "second", 200);
      };
      return Effect.fail(new OpenCodeServiceError({ message: "cancel failed" }));
    });

    const error = await failureOf(cancelTurn({ sessionID, messageID }));

    expect(error).toBeInstanceOf(UnknownTurnError);
    expect(fake.interrupts).toEqual([]);
  });
});

describe("an execution that started and failed in one millisecond", () => {
  afterEach(() => vi.useRealTimers());

  function failedAtOnce() {
    const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a" });
    const messageID = fake.enqueueTurn(sessionID);
    fake.finishTurn(sessionID, "failed", "boom");
    fake.restartAtIdle(sessionID);
    const { idleAt = 0 } = Effect.runSync(fake.getSession(sessionID));
    return { sessionID, messageID, idleAt };
  }

  it.each([
    ["may still be restarting", SAME_MS_RESTART_GRACE_MS - 1, "running"],
    ["is parked as failed", SAME_MS_RESTART_GRACE_MS, "failed"],
  ] as const)("says the prompt %s %i ms later", async (_label, elapsed, state) => {
    const { sessionID, messageID, idleAt } = failedAtOnce();
    vi.setSystemTime(idleAt + elapsed);

    await expect(list("conv_a")).resolves.toMatchObject({ sessions: [{ sessionID, state }] });
    await expect(status({ sessionID, messageID })).resolves.toMatchObject({ state, queued: true });
  });

  it("ends a wait once the session stays inactive past the grace window", async () => {
    const { sessionID, messageID, idleAt } = failedAtOnce();
    vi.setSystemTime(idleAt);

    const { value } = await ringDuring(
      () => run(waitForTurn({ sessionID, messageID, timeoutSeconds: 10 })),
      () => {
        vi.setSystemTime(idleAt + SAME_MS_RESTART_GRACE_MS);
        fake.emit("session.execution.failed", sessionID);
      },
    );

    expect(value).toMatchObject({ state: "failed", queued: true, timedOut: false, error: "boom" });
  });
});

describe("turns waiting in the inbox", () => {
  function queuedTurn(): { sessionID: string; messageID: string } {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "EARLIER WORK", tools: [tool("earlier")] });
    return { sessionID, messageID: fake.enqueueTurn(sessionID) };
  }

  it("reports a queued prompt as running, with nothing from the turn before it", async () => {
    const turn = queuedTurn();

    const output = await status(turn);

    expect(output).toMatchObject({ state: "running", messageID: turn.messageID, text: "" });
    expect(output.tools).toEqual([]);
    expect(output.diffs).toEqual([]);
    expect(fake.diffRequests).toEqual([]);
  });

  it("keeps the running turn in view, with the queued prompt at its end", async () => {
    const turn = queuedTurn();

    const output = await status({ sessionID: turn.sessionID });

    expect(output).toMatchObject({ state: "running", queued: false, text: "EARLIER WORK" });
    expect(output.messageID).not.toBe(turn.messageID);
    expect(output.tools.map((call) => call.id)).toEqual(["earlier"]);
    expect(output.parts.at(0)).toMatchObject({ type: "user", id: output.messageID });
    expect(output.parts.at(-1)).toMatchObject({ type: "user", id: turn.messageID, queued: true });
  });

  it("cancels a queued prompt without interrupting the running turn", async () => {
    const turn = queuedTurn();

    const output = await run(cancelTurn(turn));

    expect(output).toEqual({ ...turn, outcome: "interrupted", state: "interrupted" });
    expect(fake.cancelledInbox).toEqual([turn.messageID]);
    expect(fake.interrupts).toEqual([]);
  });

  it("interrupts a prompt that was delivered while it was being cancelled", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.enqueueTurn(sessionID);
    fake.onCancelInbox = () => fake.deliverTurn(sessionID, messageID);

    const output = await run(cancelTurn({ sessionID, messageID }));

    expect(fake.interrupts).toEqual([sessionID]);
    expect(output).toMatchObject({ outcome: "interrupted", state: "interrupted" });
  });

  it("does not interrupt the running turn while a newer prompt is queued", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    fake.enqueueTurn(sessionID);

    const output = await run(cancelTurn({ sessionID, messageID }));

    expect(output).toMatchObject({ outcome: "stale_turn", state: "running" });
    expect(fake.interrupts).toEqual([]);
  });

  it("finishes a wait once the queued prompt is delivered and done", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.enqueueTurn(sessionID);

    const { value } = await ringDuring(
      () => run(waitForTurn({ sessionID, messageID, timeoutSeconds: 10 })),
      () => {
        fake.deliverTurn(sessionID, messageID);
        fake.reply(sessionID, { text: "queued answer" });
        fake.finishTurn(sessionID);
        fake.emit("session.idle", sessionID);
      },
    );

    expect(value).toMatchObject({ state: "succeeded", text: "queued answer", timedOut: false });
  });
});

describe("a queued prompt the session stopped before", () => {
  function queuedBehindRunning(): { sessionID: string; messageID: string } {
    const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a" });
    fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "EARLIER WORK" });
    return { sessionID, messageID: fake.enqueueTurn(sessionID) };
  }

  it.each(["failed", "interrupted"] as const)(
    "reports a %s execution that left the prompt queued",
    async (outcome) => {
      const sessionID = fake.addSession(workspace);
      const turn = { sessionID, messageID: fake.enqueueTurn(sessionID) };
      // Preparing the execution failed, or an interrupt came, before the prompt was delivered.
      fake.finishTurn(sessionID, outcome, "no credentials");
      const expected = { state: outcome, queued: true, error: "no credentials", text: "" };

      await expect(status(turn)).resolves.toMatchObject(expected);
      await expect(status({ sessionID })).resolves.toMatchObject(expected);
      const { value, elapsedMs } = await timed(run(waitForTurn({ ...turn, timeoutSeconds: 5 })));

      expect(value).toMatchObject({ ...expected, timedOut: false });
      expect(elapsedMs).toBeLessThan(1_000);
    },
  );

  it.each([
    ["at once", false],
    ["only after its failure event", true],
  ])(
    "wakes a wait when the execution fails before delivering the prompt, idle %s",
    async (_label, lingers) => {
      const turn = queuedBehindRunning();

      const { value } = await ringDuring(
        () => run(waitForTurn({ ...turn, timeoutSeconds: 10 })),
        () => {
          fake.finishTurn(turn.sessionID, "failed", "boom");
          fake.setActive(turn.sessionID, lingers);
          fake.emit("session.execution.failed", turn.sessionID);
          if (lingers) setTimeout(() => fake.setActive(turn.sessionID, false), 100);
        },
      );

      expect(value).toMatchObject({ state: "failed", queued: true, timedOut: false });
    },
  );

  it.each([
    ["it hands over to the prompt", (sessionID: string) => fake.setActive(sessionID, true)],
    ["it restarted in the same millisecond", (sessionID: string) => fake.restartAtIdle(sessionID)],
  ])("keeps the prompt running while %s", async (_label, resume) => {
    const turn = queuedBehindRunning();
    fake.finishTurn(turn.sessionID, "failed", "boom");
    resume(turn.sessionID);
    const expected = { state: "running", queued: true, error: null };

    await expect(list("conv_a")).resolves.toMatchObject({
      sessions: [{ sessionID: turn.sessionID, state: "running" }],
    });
    await expect(status(turn)).resolves.toMatchObject(expected);
    await expect(run(waitForTurn({ ...turn, timeoutSeconds: 1 }))).resolves.toMatchObject({
      ...expected,
      timedOut: true,
    });
  });

  it("lists a session without a queued prompt as finished when it ended as it started", async () => {
    const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a" });
    fake.beginTurn(sessionID);
    fake.finishTurn(sessionID, "failed", "boom");
    fake.restartAtIdle(sessionID);

    await expect(list("conv_a")).resolves.toMatchObject({
      sessions: [{ sessionID, state: "failed" }],
    });
  });

  type Turn = { sessionID: string; messageID: string };
  it.each([
    ["a status of the turn", "afterInboxRead", (turn: Turn) => status(turn)],
    [
      "a status of the newest turn",
      "afterMessageRead",
      ({ sessionID }: Turn) => status({ sessionID }),
    ],
    ["a wait", "afterInboxRead", (turn: Turn) => run(waitForTurn({ ...turn, timeoutSeconds: 5 }))],
  ] as const)(
    "gives %s the result of a prompt that ran while it was being read",
    async (_label, hook, read) => {
      const sessionID = fake.addSession(workspace);
      const messageID = fake.enqueueTurn(sessionID);
      fake.finishTurn(sessionID, "failed", "previous failure");
      fake[hook] = () => {
        fake.deliverTurn(sessionID, messageID);
        fake.reply(sessionID, { text: "completed work" });
        fake.finishTurn(sessionID);
      };

      await expect(read({ sessionID, messageID })).resolves.toMatchObject({
        state: "succeeded",
        queued: false,
        text: "completed work",
        error: null,
      });
    },
  );

  it.each(["running", "succeeded"])(
    "keeps a prompt queued behind a %s turn running",
    async (earlier) => {
      const turn = queuedBehindRunning();
      if (earlier === "succeeded") fake.finishTurn(turn.sessionID);

      await expect(status(turn)).resolves.toMatchObject({ state: "running", queued: true });
    },
  );

  it.each([
    ["an execution has started again", () => "startExecution" as const],
    ["a synthetic message followed", () => "addSynthetic" as const],
  ])("reports a prompt as running once %s", async (_label, resume) => {
    const turn = queuedBehindRunning();
    fake.finishTurn(turn.sessionID, "failed", "boom");

    fake[resume()](turn.sessionID);

    await expect(status(turn)).resolves.toMatchObject({ state: "running", error: null });
  });

  it("does not blame a prompt for a failure from before it was queued", async () => {
    const { sessionID } = runningTurn();
    fake.finishTurn(sessionID, "failed", "boom");
    const messageID = fake.enqueueTurn(sessionID);

    await expect(status({ sessionID, messageID })).resolves.toMatchObject({
      state: "running",
      error: null,
    });
  });

  it("removes a parked prompt without interrupting", async () => {
    const turn = queuedBehindRunning();
    fake.finishTurn(turn.sessionID, "interrupted");

    await expect(run(cancelTurn(turn))).resolves.toMatchObject({ outcome: "interrupted" });
    expect(fake.cancelledInbox).toEqual([turn.messageID]);
    expect(fake.interrupts).toEqual([]);
  });
});

describe("queued and steered prompts", () => {
  const send = (sessionID: string, prompt: string) =>
    run(startTurn({ prompt, directory: workspace, sessionID }));

  /** An older prompt left in the queue while a newer one, steered past it, runs. */
  async function steeredPast() {
    const sessionID = fake.addSession(workspace);
    fake.queuePrompts = true;
    const older = await send(sessionID, "older");
    // Send times are wall-clock milliseconds.
    await delay(5);
    fake.queuePrompts = false;
    const newer = await send(sessionID, "newer");
    return { sessionID, older: older.messageID, newer: newer.messageID };
  }

  it("follows the newer running prompt, not the older queued one", async () => {
    const { sessionID, newer } = await steeredPast();

    await expect(status({ sessionID })).resolves.toMatchObject({
      messageID: newer,
      queued: false,
      state: "running",
    });
  });

  it("interrupts the newer turn past the older queued prompt", async () => {
    const { sessionID, newer } = await steeredPast();

    const output = await run(cancelTurn({ sessionID, messageID: newer }));

    expect(output).toMatchObject({ outcome: "interrupted", state: "interrupted" });
    expect(fake.interrupts).toEqual([sessionID]);
    expect(fake.cancelledInbox).toEqual([]);
  });

  it("removes the older queued prompt without interrupting the newer turn", async () => {
    const { sessionID, older } = await steeredPast();

    const output = await run(cancelTurn({ sessionID, messageID: older }));

    expect(output).toMatchObject({ outcome: "interrupted" });
    expect(fake.cancelledInbox).toEqual([older]);
    expect(fake.interrupts).toEqual([]);
  });

  it("keeps a prompt newer than one that was delivered after it was sent", async () => {
    const sessionID = fake.addSession(workspace);
    fake.queuePrompts = true;
    const first = await send(sessionID, "first");
    await delay(5);
    const second = await send(sessionID, "second");
    // Its message is stamped after the second prompt was queued.
    fake.deliverTurn(sessionID, first.messageID);

    await expect(status({ sessionID })).resolves.toMatchObject({
      messageID: first.messageID,
      queued: false,
      parts: [{ id: first.messageID }, { id: second.messageID, queued: true }],
    });
    await expect(run(cancelTurn({ sessionID, messageID: first.messageID }))).resolves.toMatchObject(
      { outcome: "stale_turn" },
    );
    expect(fake.interrupts).toEqual([]);
  });

  it("drops every prompt delivered since the inbox was read, not only the newest", async () => {
    const sessionID = fake.addSession(workspace);
    const first = fake.enqueueTurn(sessionID);
    const second = fake.enqueueTurn(sessionID);
    // Both are delivered between the two reads.
    fake.afterInboxRead = () => {
      fake.deliverTurn(sessionID, first);
      fake.deliverTurn(sessionID, second);
      fake.reply(sessionID, { text: "both" });
    };

    await expect(status({ sessionID })).resolves.toMatchObject({
      messageID: second,
      queued: false,
      text: "both",
    });
  });

  it("orders two prompts sent in one millisecond by admission, not by ID", async () => {
    const sessionID = fake.addSession(workspace);
    const input = { directory: workspace, sessionID };

    await run(
      Effect.gen(function* () {
        yield* startTurn({ ...input, prompt: "first", clientTurnID: "msg_z" });
        fake.queuePrompts = true;
        yield* startTurn({ ...input, prompt: "second", clientTurnID: "msg_a" });
      }).pipe(Effect.provide(TestClock.layer())),
    );

    const [first, second] = fake.prompts.map((sent) => Number(sent.metadata?.["sentAt"]));
    expect(second).toBeGreaterThan(Number(first));
    await expect(status({ sessionID })).resolves.toMatchObject({
      messageID: "msg_z",
      parts: [{ id: "msg_z" }, { id: "msg_a", queued: true }],
    });
    await expect(run(cancelTurn({ sessionID, messageID: "msg_z" }))).resolves.toMatchObject({
      outcome: "stale_turn",
    });
    expect(fake.interrupts).toEqual([]);
  });

  it("follows an older queued prompt once it is delivered after a steered one", async () => {
    const { sessionID, older, newer } = await steeredPast();
    fake.finishTurn(sessionID);
    fake.deliverTurn(sessionID, older);

    await expect(status({ sessionID })).resolves.toMatchObject({
      messageID: older,
      state: "running",
    });
    await expect(run(cancelTurn({ sessionID, messageID: newer }))).resolves.toMatchObject({
      outcome: "stale_turn",
      state: "succeeded",
    });
    expect(fake.interrupts).toEqual([]);
  });

  it("takes the last delivered prompt of one busy period, whatever was sent last", async () => {
    const sessionID = fake.addSession(workspace);
    fake.setSentAt("msg_b", 200);
    fake.beginTurn(sessionID, "b", "msg_b");
    fake.reply(sessionID, { text: "B" });
    fake.setSentAt("msg_a", 100);
    fake.beginTurn(sessionID, "a", "msg_a");
    fake.reply(sessionID, { text: "A" });

    await expect(run(cancelTurn({ sessionID, messageID: "msg_b" }))).resolves.toMatchObject({
      outcome: "stale_turn",
    });
    expect(fake.interrupts).toEqual([]);
    await expect(status({ sessionID })).resolves.toMatchObject({
      messageID: "msg_a",
      state: "running",
      text: "A",
    });
  });

  it.each(["queued", "delivered"])(
    "counts a %s prompt sent in the same millisecond as newer",
    async (other) => {
      const sessionID = fake.addSession(workspace);
      fake.setSentAt("msg_a", 100);
      fake.beginTurn(sessionID, "a", "msg_a");
      fake.setSentAt("msg_b", 100);
      if (other === "queued") fake.enqueueTurn(sessionID, "b", "msg_b");
      else fake.beginTurn(sessionID, "b", "msg_b");

      await expect(run(cancelTurn({ sessionID, messageID: "msg_a" }))).resolves.toMatchObject({
        outcome: "stale_turn",
      });
      expect(fake.interrupts).toEqual([]);
    },
  );

  it("counts every queued prompt as newer than a turn whose send time is unknown", async () => {
    const sessionID = fake.addSession(workspace);
    const queued = fake.enqueueTurn(sessionID);
    // Sent from another client, so only its delivery time is on record.
    const messageID = fake.beginTurn(sessionID);

    await expect(status({ sessionID })).resolves.toMatchObject({
      messageID,
      parts: [{ id: messageID }, { id: queued, queued: true }],
    });
    await expect(run(cancelTurn({ sessionID, messageID }))).resolves.toMatchObject({
      outcome: "stale_turn",
    });
    expect(fake.interrupts).toEqual([]);
  });
});

describe("a session moved since the turn", () => {
  function movedAfterTurn(options?: { recordPrevious: boolean }) {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "edited" });
    fake.finishTurn(turn.sessionID);
    fake.switchLocation(turn.sessionID, otherWorkspace, options);
    fake.setDiffs(turn.sessionID, [diff]);
    return turn;
  }

  const fileIn = (directory: string) => pathToFileURL(join(directory, diff.file)).href;

  it("links the turn's files in the directory it ran in", async () => {
    const turn = movedAfterTurn();

    for (const output of [await status(turn), await run(waitForTurn(turn))]) {
      expect(output).toMatchObject({
        directory: workspace,
        diffs: [{ fileUri: fileIn(workspace) }],
      });
    }
    await expect(status(turn)).resolves.toMatchObject({
      workspaceUri: pathToFileURL(workspace).href,
    });
  });

  it("links nothing when the move does not say where from", async () => {
    const turn = movedAfterTurn({ recordPrevious: false });

    const output = await status(turn);

    expect(output.workspaceUri).toBeUndefined();
    expect(output.diffs).toMatchObject([{ fileUri: null }]);
    await expect(run(waitForTurn(turn))).resolves.toMatchObject({ diffs: [{ fileUri: null }] });
  });

  it("links a turn that began after the move in the new directory", async () => {
    const { sessionID } = movedAfterTurn();
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "edited again" });

    await expect(status({ sessionID, messageID })).resolves.toMatchObject({
      directory: otherWorkspace,
      diffs: [{ fileUri: fileIn(otherWorkspace) }],
    });
  });

  it("trusts a recorded move over a session read from before it", async () => {
    const sessionID = fake.addSession(workspace);
    fake.switchLocation(sessionID, otherWorkspace);
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "edited" });
    fake.setDiffs(sessionID, [diff]);
    // The session was read just before it moved.
    fake.moveSession(sessionID, workspace);

    await expect(status({ sessionID, messageID })).resolves.toMatchObject({
      directory: otherWorkspace,
      workspaceUri: pathToFileURL(otherWorkspace).href,
      diffs: [{ fileUri: fileIn(otherWorkspace) }],
    });
  });

  it("takes the directory of the first reply when the move came before it", async () => {
    const turn = runningTurn();
    fake.switchLocation(turn.sessionID, otherWorkspace);
    fake.reply(turn.sessionID, { text: "edited" });

    await expect(status(turn)).resolves.toMatchObject({ directory: otherWorkspace });
  });
});

describe("unknown turns", () => {
  it.each([
    ["status", (input: { sessionID: string; messageID: string }) => getStatus(input)],
    ["wait", (input: { sessionID: string; messageID: string }) => waitForTurn(input)],
    ["cancel", (input: { sessionID: string; messageID: string }) => cancelTurn(input)],
  ])("fails %s at once", async (_label, call) => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);

    const { value, elapsedMs } = await timed(
      failureOf<unknown, unknown>(call({ sessionID, messageID: "msg_typo" })),
    );

    expect(value).toBeInstanceOf(UnknownTurnError);
    expect(value).toMatchObject({ sessionID, messageID: "msg_typo" });
    expect(elapsedMs).toBeLessThan(1_000);
    expect(fake.interrupts).toEqual([]);
  });

  it("ends a wait when the queued prompt is cancelled elsewhere", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.enqueueTurn(sessionID);

    const { value } = await ringDuring(
      () => failureOf(waitForTurn({ sessionID, messageID, timeoutSeconds: 10 })),
      () => {
        Effect.runSync(fake.cancelInbox(sessionID, messageID));
        fake.emit("session.inbox.cancelled", sessionID);
      },
    );

    expect(value).toBeInstanceOf(UnknownTurnError);
  });
});

describe("turn boundaries", () => {
  it("keeps a finished turn succeeded while a later one needs input", async () => {
    const sessionID = fake.addSession(workspace);
    const first = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "first answer" });
    fake.finishTurn(sessionID);
    const second = fake.beginTurn(sessionID);
    const asking = fake.reply(sessionID, { text: "second" });
    fake.askPermission(sessionID, { ...permission, sourceMessageID: asking });
    fake.askPermission(sessionID, { ...permission, id: "perm_2" });

    const earlier = await status({ sessionID, messageID: first });
    const later = await status({ sessionID, messageID: second });

    expect(earlier).toMatchObject({ state: "succeeded", text: "first answer" });
    expect(earlier.pendingPermissions).toEqual([]);
    expect(later.state).toBe("needs_input");
    expect(later.pendingPermissions.map((pending) => pending.id)).toEqual(["perm_1", "perm_2"]);
  });

  it("closes a turn with the marker shared with a prompt steered into it", async () => {
    const sessionID = fake.addSession(workspace);
    const first = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "before steering" });
    fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "after steering" });
    fake.finishTurn(sessionID);

    const output = await status({ sessionID, messageID: first });

    expect(output).toMatchObject({ state: "succeeded", text: "before steering" });
  });

  it.each([
    ["permission", "the original prompt's reply"],
    ["permission", "the steered prompt's reply"],
    ["form", "the original prompt's reply"],
    ["form", "the steered prompt's reply"],
  ])("blocks both prompts of one execution on a %s raised by %s", async (kind, raisedBy) => {
    const original = runningTurn();
    const { sessionID } = original;
    const first = fake.reply(sessionID, { text: "working" });
    const steered = { sessionID, messageID: fake.beginTurn(sessionID, "also do this") };
    const second = fake.reply(sessionID, { text: "steered" });
    const sourceMessageID = raisedBy === "the original prompt's reply" ? first : second;
    if (kind === "form") {
      fake.askForm(sessionID, { id: "frm_1", title: "Questions", sourceMessageID });
    } else {
      fake.askPermission(sessionID, { ...permission, sourceMessageID });
    }

    for (const [turn, text] of [
      [original, "working"],
      [steered, "steered"],
    ] as const) {
      const read = await status(turn);
      const { value: waited, elapsedMs } = await timed(
        run(waitForTurn({ ...turn, timeoutSeconds: 5 })),
      );

      for (const output of [read, waited]) {
        expect(output).toMatchObject({ state: "needs_input", text });
        expect([...output.pendingPermissions, ...output.pendingForms]).toMatchObject([
          { sourceMessageID },
        ]);
      }
      expect(waited.timedOut).toBe(false);
      expect(elapsedMs).toBeLessThan(1_000);
    }
  });

  it("leaves a finished execution's request out of the next one", async () => {
    const earlier = runningTurn();
    const sourceMessageID = fake.reply(earlier.sessionID, { text: "asked" });
    fake.finishTurn(earlier.sessionID);
    const messageID = fake.beginTurn(earlier.sessionID);
    fake.askPermission(earlier.sessionID, { ...permission, sourceMessageID });

    const output = await status({ sessionID: earlier.sessionID, messageID });

    expect(output).toMatchObject({ state: "running", pendingPermissions: [] });
  });

  it.each(["a synthetic message", "no new message"])(
    "keeps a finished turn apart from a later execution started by %s",
    async (start) => {
      const turn = runningTurn();
      fake.reply(turn.sessionID, { text: "answer1" });
      fake.finishTurn(turn.sessionID);
      if (start === "a synthetic message") fake.addSynthetic(turn.sessionID);
      fake.reply(turn.sessionID, { text: "answer2" });

      for (const later of ["running", "failed"] as const) {
        if (later === "failed") fake.finishTurn(turn.sessionID, "failed", "boom");

        await expect(status(turn)).resolves.toMatchObject({
          state: "succeeded",
          text: "answer1",
          error: null,
        });
        await expect(run(cancelTurn(turn))).resolves.toMatchObject({
          outcome: "stale_turn",
          state: "succeeded",
        });
      }
      expect(fake.interrupts).toEqual([]);
    },
  );

  /** A turn that OpenCode continued with a synthetic message before it ended. */
  function continuedTurn(): { sessionID: string; messageID: string } {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "Partial" });
    fake.addSynthetic(turn.sessionID);
    fake.reply(turn.sessionID, { text: "FINAL ANSWER", tools: [tool("after_synthetic")] });
    return turn;
  }

  it("keeps what follows a synthetic message in the turn it joined", async () => {
    const turn = continuedTurn();
    const text = "Partial\n\nFINAL ANSWER";

    await expect(status(turn)).resolves.toMatchObject({ state: "running", text });
    await expect(status({ sessionID: turn.sessionID })).resolves.toMatchObject({ text });
    for (const input of [turn, { sessionID: turn.sessionID }]) {
      await expect(toolCall({ ...input, toolID: "after_synthetic" })).resolves.toMatchObject({
        messageID: turn.messageID,
      });
    }

    fake.finishTurn(turn.sessionID);

    await expect(run(waitForTurn(turn))).resolves.toMatchObject({ state: "succeeded", text });
  });

  it("interrupts a turn that a synthetic message continued", async () => {
    const turn = continuedTurn();

    await expect(run(cancelTurn(turn))).resolves.toMatchObject({ outcome: "interrupted" });
    expect(fake.interrupts).toEqual([turn.sessionID]);
  });

  it("asks for a diff from the prompt, never through a later one", async () => {
    const turn = runningTurn();
    fake.finishTurn(turn.sessionID);
    fake.beginTurn(turn.sessionID);

    await status(turn);
    await run(waitForTurn(turn));

    expect(fake.diffRequests).toEqual([
      { sessionID: turn.sessionID, from: turn.messageID, context: undefined },
      { sessionID: turn.sessionID, from: turn.messageID, context: undefined },
    ]);
  });

  it("reports the recorded outcome when the turn finished before the interrupt", async () => {
    const turn = runningTurn();
    fake.onInterrupt = (sessionID) => fake.finishTurn(sessionID, "succeeded");

    const output = await run(cancelTurn(turn));

    expect(output).toMatchObject({ outcome: "already_completed", state: "succeeded" });
  });

  it("waits for OpenCode to record how an interrupted turn ended", async () => {
    const turn = runningTurn();
    fake.onInterrupt = (sessionID) => {
      setTimeout(() => fake.finishTurn(sessionID, "succeeded"), 100);
    };

    const output = await run(cancelTurn(turn));

    expect(output).toMatchObject({ outcome: "already_completed", state: "succeeded" });
  });

  it("does not claim to have interrupted a turn nothing was running", async () => {
    const turn = runningTurn();
    fake.nothingToInterrupt = true;

    const error = await failureOf(cancelTurn(turn));

    expect(error).toBeInstanceOf(OpenCodeServiceError);
  });

  it("keeps the result when OpenCode cannot produce the diff, without calling it truncated", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "the answer" });
    fake.finishTurn(turn.sessionID);
    fake.diffError = new UpstreamProtocolError({ operation: "session.diff", message: "range" });

    for (const output of [await status(turn), await run(waitForTurn(turn))]) {
      expect(output).toMatchObject({
        state: "succeeded",
        text: "the answer",
        diffs: [],
        diffFailed: true,
        truncated: false,
      });
    }
  });

  it("keeps waiting through a read that fails while the service restarts", async () => {
    const turn = runningTurn();

    const { value } = await ringDuring(
      () => run(waitForTurn({ ...turn, timeoutSeconds: 10 })),
      () => {
        fake.messageError = new OpenCodeServiceError({ message: "restarting" });
        fake.emit("session.status", turn.sessionID);
        setTimeout(() => {
          fake.finishTurn(turn.sessionID);
          fake.emit("session.idle", turn.sessionID);
        }, 200);
      },
    );

    expect(value).toMatchObject({ state: "succeeded", timedOut: false });
    expect(fake.messageError).toBeUndefined();
  });

  it("marks a snapshot truncated when the gateway clipped tool output", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "", outputTruncated: true });

    await expect(status(turn)).resolves.toMatchObject({ truncated: true });
  });
});

describe("session ownership", () => {
  afterEach(() => vi.unstubAllEnvs());

  function unmanagedTurn(): { sessionID: string; messageID: string } {
    const sessionID = fake.addSession(workspace, { managedBy: null });
    return { sessionID, messageID: fake.beginTurn(sessionID) };
  }

  it("tags the sessions it creates", async () => {
    await run(startTurn({ prompt: "hello", directory: workspace }));

    expect(fake.created[0]?.metadata).toEqual({ [MANAGED_BY_KEY]: MANAGED_BY_VALUE });
  });

  it.each([
    [
      "start",
      (turn: { sessionID: string }) => startTurn({ ...turn, prompt: "x", directory: workspace }),
    ],
    ["status", (turn: { sessionID: string }) => getStatus(turn)],
    ["wait", (turn: { sessionID: string }) => waitForTurn(turn)],
    ["cancel", (turn: { sessionID: string; messageID: string }) => cancelTurn(turn)],
  ])("refuses %s on a session it did not create", async (_label, call) => {
    const error = await failureOf<unknown, unknown>(call(unmanagedTurn()));

    expect(error).toBeInstanceOf(SessionAccessError);
    expect(fake.prompts).toEqual([]);
    expect(fake.interrupts).toEqual([]);
  });

  it.each([
    ["a child", { parentID: "ses_parent" }],
    ["a fork", { fork: true }],
  ])("refuses %s session that inherited the ownership metadata", async (_label, lineage) => {
    const own = fake.addSession(workspace, { rootConversationID: "conv_a" });
    const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a", ...lineage });
    const messageID = fake.beginTurn(sessionID);

    for (const call of [
      getStatus({ sessionID }),
      waitForTurn({ sessionID }),
      cancelTurn({ sessionID, messageID }),
      startTurn({ sessionID, prompt: "x", directory: workspace }),
    ]) {
      await expect(failureOf<unknown, unknown>(call)).resolves.toBeInstanceOf(SessionAccessError);
    }
    expect(sessionIDs(await list("conv_a"))).toEqual([own]);
    expect(fake.prompts).toEqual([]);
    expect(fake.interrupts).toEqual([]);
  });

  it("hides unmanaged sessions from the list, even after the opt-in", async () => {
    const managed = fake.addSession(workspace, { rootConversationID: "conv_a" });
    fake.addSession(workspace, { managedBy: null, rootConversationID: "conv_a" });
    vi.stubEnv("OPENCODE_ALLOW_UNMANAGED_SESSIONS", "1");

    expect(sessionIDs(await list("conv_a"))).toEqual([managed]);
  });

  it("allows unmanaged sessions after the explicit opt-in", async () => {
    const turn = unmanagedTurn();
    vi.stubEnv("OPENCODE_ALLOW_UNMANAGED_SESSIONS", "1");

    await expect(status(turn)).resolves.toMatchObject({ state: "running" });
    await expect(run(cancelTurn(turn))).resolves.toMatchObject({ outcome: "interrupted" });
  });

  it("resumes without looking up or parsing a model", async () => {
    fake.defaultModelId = null;
    const sessionID = fake.addSession(workspace);

    const output = await run(
      startTurn({ prompt: "continue", directory: workspace, sessionID, model: "not a model" }),
    );

    expect(output.model).toBe("anthropic/claude-sonnet-5-6");
    expect(fake.defaultModelCalls).toEqual([]);
  });

  it("matches a session directory recorded through a symlink", async () => {
    const link = join(workspace, "..", "link");
    const sessionID = fake.addSession(link);

    await expect(
      run(startTurn({ prompt: "continue", directory: workspace, sessionID })),
    ).resolves.toMatchObject({ sessionID, directory: workspace });
  });

  it("names the new session when its prompt cannot be sent", async () => {
    fake.promptError = new OpenCodeServiceError({ message: "connection reset" });

    const error = await failureOf(startTurn({ prompt: "hello", directory: workspace }));

    expect(error).toBeInstanceOf(OpenCodeServiceError);
    expect(error.message).toContain("connection reset");
    expect(error.message).toContain(fake.prompts[0]?.sessionID);
  });
});

describe("prompt delivery", () => {
  it.each(["new", "resumed"])(
    "names the turn to check when the response for a %s session is lost",
    async (kind) => {
      const resumed = kind === "resumed" ? { sessionID: fake.addSession(workspace) } : {};
      fake.promptResponseError = new OpenCodeServiceError({ message: "connection reset" });

      const error = await failureOf(
        startTurn({ prompt: "hello", directory: workspace, ...resumed }),
      );

      const { sessionID = "", id: turnID = "" } = fake.prompts[0] ?? {};
      // OpenCode's time-ordered form: a timestamp in hex, then random characters.
      expect(turnID).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
      expect(error).toBeInstanceOf(OpenCodeServiceError);
      expect(error.message).toContain("connection reset");
      expect(error.message).toContain(
        `First call status({ sessionID: "${sessionID}", messageID: "${turnID}" })`,
      );
      expect(error.message).toContain(`clientTurnID "${turnID}"`);
      // The check it asks for finds the accepted prompt, so there is nothing to send again.
      await expect(status({ sessionID, messageID: turnID })).resolves.toMatchObject({
        state: "running",
      });
    },
  );

  it("sends the caller's turn ID as it is", async () => {
    const output = await run(
      startTurn({ prompt: "hello", directory: workspace, clientTurnID: "msg_mine" }),
    );

    expect(fake.prompts[0]?.id).toBe("msg_mine");
    expect(output.messageID).toBe("msg_mine");
  });

  it("gives no retry advice for a prompt OpenCode rejected", async () => {
    fake.promptError = new UpstreamProtocolError({
      operation: "session.prompt",
      message: "OpenCode session.prompt failed: ID already used",
    });

    const error = await failureOf(startTurn({ prompt: "hello", directory: workspace }));

    expect(error).toBe(fake.promptError);
  });

  it("reuses the session when a new turn is retried under its clientTurnID", async () => {
    const input = { prompt: "hello", directory: workspace, clientTurnID: "msg_retry" };
    fake.promptResponseError = new OpenCodeServiceError({ message: "connection reset" });
    await failureOf(startTurn(input, "conv_a"));
    fake.promptResponseError = undefined;

    // From another conversation, which does not take the session over.
    const retried = await run(startTurn(input, "conv_b"));
    const other = await run(startTurn({ ...input, clientTurnID: "msg_other" }, "conv_a"));

    expect(retried).toMatchObject({
      sessionID: fake.prompts[0]?.sessionID,
      messageID: "msg_retry",
      conversationID: "conv_b",
      ownerConversationID: "conv_a",
    });
    expect(retried.sessionID).toMatch(/^ses_[0-9a-f]{26}$/);
    expect(other.sessionID).not.toBe(retried.sessionID);
    expect(sessionIDs(await list("conv_a"))?.sort()).toEqual(
      [retried.sessionID, other.sessionID].sort(),
    );
    const messages = await Effect.runPromise(fake.listMessages(retried.sessionID));
    expect(messages.map((message) => message.id)).toEqual(["msg_retry"]);
  });

  it("answers a retry naming another directory with the turn it has, and sends nothing", async () => {
    const input = { prompt: "hello", clientTurnID: "msg_taken" };
    const first = await run(startTurn({ ...input, directory: workspace }));

    const retried = await run(startTurn({ ...input, directory: otherWorkspace }));

    expect(retried).toMatchObject({ sessionID: first.sessionID, directory: workspace });
    expect(fake.prompts).toHaveLength(1);
  });

  it("returns a finished turn, where it ran, to a retry after the session moved", async () => {
    const input = { prompt: "hello", directory: workspace, clientTurnID: "msg_moved" };
    const first = await run(startTurn(input));
    fake.finishTurn(first.sessionID);
    fake.enqueueMove(first.sessionID, otherWorkspace);
    fake.deliverMove(first.sessionID);

    const retried = await run(startTurn(input));

    expect(retried).toMatchObject({
      sessionID: first.sessionID,
      messageID: "msg_moved",
      state: "succeeded",
      startedAt: first.startedAt,
      directory: workspace,
    });
    expect(fake.prompts).toHaveLength(1);
  });

  it("retries a new session's turn after the default model is gone", async () => {
    const input = { prompt: "hello", directory: workspace, clientTurnID: "msg_default" };
    const first = await run(startTurn(input));
    fake.defaultModelId = null;

    await expect(run(startTurn(input))).resolves.toMatchObject({
      sessionID: first.sessionID,
      messageID: "msg_default",
      model: first.model,
    });
    expect(fake.defaultModelCalls).toHaveLength(1);
    expect(fake.created).toHaveLength(1);
    expect(fake.prompts).toHaveLength(1);
  });

  it("never sends a held prompt again, even once cancelled behind a waiting move", async () => {
    const sessionID = fake.addSession(workspace);
    const input = { prompt: "hello", directory: workspace, sessionID, clientTurnID: "msg_held" };
    fake.queuePrompts = true;
    await run(startTurn(input));
    fake.enqueueMove(sessionID, otherWorkspace);
    // Another client cancels the prompt right after the retry has seen it waiting.
    fake.afterInboxRead = () => Effect.runSync(fake.cancelInbox(sessionID, "msg_held"));

    await expect(failureOf(startTurn(input))).resolves.toBeInstanceOf(UnknownTurnError);
    // Gone before the next retry looks, so it is a new submission, which the move refuses.
    await expect(failureOf(startTurn(input))).resolves.toBeInstanceOf(SessionAccessError);
    expect(fake.prompts).toHaveLength(1);
  });

  it.each(["new", "resumed"])(
    "refuses a clientTurnID reused with another prompt in a %s session",
    async (kind) => {
      const resumed = kind === "resumed" ? { sessionID: fake.addSession(workspace) } : {};
      const input = {
        prompt: "first",
        directory: workspace,
        clientTurnID: "msg_reused",
        ...resumed,
      };
      const { sessionID } = await run(startTurn(input));

      const error = await failureOf(startTurn({ ...input, prompt: "second" }));

      expect(error).toBeInstanceOf(PromptMismatchError);
      expect(error).toMatchObject({ sessionID, messageID: "msg_reused" });
      expect(error.message).toContain("the new prompt was not sent");
      const messages = await Effect.runPromise(fake.listMessages(sessionID));
      expect(messages.map((message) => message.text)).toEqual(["first"]);
    },
  );

  it("accepts rewritten text for a prompt sent under a generated ID", async () => {
    vi.spyOn(fake, "sendPrompt").mockReturnValue(
      Effect.succeed({ messageID: "msg_rewritten", promptText: "rewritten by an OpenCode plugin" }),
    );

    await expect(run(startTurn({ prompt: "hello", directory: workspace }))).resolves.toMatchObject({
      messageID: "msg_rewritten",
    });
  });

  it("accepts a prompt whose admitted text a hook rewrote, and its retry", async () => {
    fake.rewritePrompt = (text) => `[hook] ${text}`;
    const input = { prompt: "hello", directory: workspace, clientTurnID: "msg_hooked" };

    const first = await run(startTurn(input));
    const retried = await run(startTurn(input));
    const error = await failureOf(startTurn({ ...input, prompt: "another" }));

    expect(retried.messageID).toBe(first.messageID);
    expect(error).toBeInstanceOf(PromptMismatchError);
    expect(error.message).toContain("the new prompt was not sent");
  });

  it("does not claim a prompt was unsent when the turn has no hash to compare", async () => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID, "persisted text", "msg_unhashed");

    const error = await failureOf(
      startTurn({
        prompt: "hello",
        directory: workspace,
        sessionID,
        clientTurnID: "msg_unhashed",
      }),
    );

    expect(error).toBeInstanceOf(PromptMismatchError);
    expect(error.message).toContain(
      `Inspect status({ sessionID: "${sessionID}", messageID: "msg_unhashed" }) before retrying.`,
    );
    expect(error.message).not.toContain("not sent");
  });

  it.each(["succeeded", "failed", "interrupted"] as const)(
    "reports a repeated clientTurnID whose turn %s as that, since it was sent",
    async (outcome) => {
      const input = { prompt: "hello", directory: workspace, clientTurnID: "msg_settled" };
      const { sessionID, messageID } = await run(startTurn(input));
      fake.finishTurn(sessionID, outcome);
      const { startedAt } = await status({ sessionID, messageID });
      await delay(5);

      await expect(run(startTurn(input))).resolves.toMatchObject({
        messageID,
        state: outcome,
        startedAt,
      });
    },
  );

  it("gives a queued turn the same start time before and after its delivery", async () => {
    const sessionID = fake.addSession(workspace);
    fake.queuePrompts = true;
    const input = { prompt: "hello", directory: workspace, sessionID, clientTurnID: "msg_waiting" };
    const fresh = await run(startTurn({ ...input, clientTurnID: undefined }));
    const first = await run(startTurn(input));
    await delay(5);
    const queued = await status({ sessionID, messageID: first.messageID });
    fake.deliverTurn(sessionID, fresh.messageID);
    fake.deliverTurn(sessionID, first.messageID);
    const delivered = await status({ sessionID, messageID: first.messageID });
    const retried = await run(startTurn(input));

    expect([queued.startedAt, delivered.startedAt, retried.startedAt]).toEqual(
      Array(3).fill(first.startedAt),
    );
    await expect(status({ sessionID, messageID: fresh.messageID })).resolves.toMatchObject({
      startedAt: fresh.startedAt,
    });
  });

  it("fails rather than guess the state of a turn it cannot read back", async () => {
    const input = { prompt: "hello", directory: workspace, clientTurnID: "msg_unread" };
    const { sessionID } = await run(startTurn(input));
    fake.finishTurn(sessionID, "failed");
    // The retry finds the prompt, then its read-back fails.
    fake.afterMessageRead = () => {
      fake.messageError = new OpenCodeServiceError({ message: "restarting" });
    };

    const error = await failureOf(startTurn(input));

    expect(error).toBeInstanceOf(OpenCodeServiceError);
    expect(error.message).toContain(
      `status({ sessionID: "${sessionID}", messageID: "msg_unread" })`,
    );
  });

  it("stops waiting for a read-back that never answers", async () => {
    const input = { prompt: "hello", directory: workspace, clientTurnID: "msg_hung" };
    const { sessionID } = await run(startTurn(input));
    const lookUp = fake.listMessages;
    const reading = new Promise<void>((resolve) => {
      // The retry finds the prompt, then its read-back hangs.
      vi.spyOn(fake, "listMessages")
        .mockImplementationOnce(lookUp)
        .mockImplementation(() => {
          resolve();
          return Effect.never;
        });
    });

    const error = await run(
      Effect.gen(function* () {
        const start = yield* Effect.forkChild(Effect.flip(startTurn(input)));
        yield* Effect.promise(() => reading);
        yield* TestClock.adjust("2 seconds");
        return yield* Fiber.join(start);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(error).toBeInstanceOf(OpenCodeServiceError);
    expect(error.message).toContain(`status({ sessionID: "${sessionID}", messageID: "msg_hung" })`);
  });

  it("leaves the session ID to OpenCode without a clientTurnID", async () => {
    await run(startTurn({ prompt: "hello", directory: workspace }));

    expect(fake.created[0]).not.toHaveProperty("id");
  });

  it("checks the directory again once a queued start gets the session", async () => {
    const sessionID = fake.addSession(workspace);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const submitted = new Promise<void>((resolve) => {
      fake.onPrompt = () => {
        fake.onPrompt = undefined;
        resolve();
        return gate;
      };
    });
    const input = { directory: workspace, sessionID };

    const holder = run(startTurn({ ...input, prompt: "first" }));
    await submitted;
    const waiting = failureOf(startTurn({ ...input, prompt: "second" }));
    await delay(50);
    // Another client moves the session while the second start waits for it.
    fake.moveSession(sessionID, otherWorkspace);
    release();
    await holder;

    await expect(waiting).resolves.toBeInstanceOf(SessionAccessError);
    expect(fake.prompts.map((sent) => sent.text)).toEqual(["first"]);
  });

  it("checks ownership again once a queued cancel gets the session", async () => {
    const sessionID = fake.addSession(workspace);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const submitted = new Promise<void>((resolve) => {
      fake.onPrompt = () => {
        resolve();
        return gate;
      };
    });
    const messageID = "msg_held";

    const holder = run(
      startTurn({ prompt: "first", directory: workspace, sessionID, clientTurnID: messageID }),
    );
    await submitted;
    const waiting = failureOf(cancelTurn({ sessionID, messageID }));
    await delay(50);
    fake.disown(sessionID);
    release();
    // Its read-back is refused as well, which is not what this test is about.
    await holder.catch(() => {});

    await expect(waiting).resolves.toBeInstanceOf(SessionAccessError);
    expect(fake.interrupts).toEqual([]);
  });

  it.each([
    ["another directory", () => otherWorkspace],
    ["an unnamed directory", () => undefined],
  ])("sends nothing while a move to %s waits in the inbox", async (_label, target) => {
    const sessionID = fake.addSession(workspace);
    fake.enqueueMove(sessionID, target());

    const error = await failureOf(startTurn({ prompt: "next", directory: workspace, sessionID }));

    expect(error).toBeInstanceOf(SessionAccessError);
    expect(fake.prompts).toEqual([]);
  });

  it("sends past a waiting move to the same directory, however it is named", async () => {
    const sessionID = fake.addSession(workspace);
    fake.enqueueMove(sessionID, join(workspace, "..", "link"));

    await run(startTurn({ prompt: "next", directory: workspace, sessionID }));

    expect(fake.prompts).toHaveLength(1);
  });

  it.each(["afterInboxRead", "afterSessionRead"] as const)(
    "sends nothing when a move is applied right %s",
    async (hook) => {
      const sessionID = fake.addSession(workspace);
      fake.enqueueMove(sessionID, otherWorkspace);
      fake[hook] = () => fake.deliverMove(sessionID);

      const error = await failureOf(startTurn({ prompt: "next", directory: workspace, sessionID }));

      expect(error).toBeInstanceOf(SessionAccessError);
      expect(fake.prompts).toEqual([]);
    },
  );

  it.each(["queued", "delivered"])(
    "repeats a %s clientTurnID past a move that arrived later",
    async (where) => {
      const sessionID = fake.addSession(workspace);
      const input = { prompt: "hello", directory: workspace, sessionID, clientTurnID: "msg_held" };
      fake.queuePrompts = where === "queued";
      const first = await run(startTurn(input));
      fake.enqueueMove(sessionID, otherWorkspace);

      const again = await run(startTurn(input));

      expect(again).toMatchObject({ messageID: first.messageID, startedAt: first.startedAt });
      await expect(
        failureOf(startTurn({ ...input, clientTurnID: "msg_new" })),
      ).resolves.toBeInstanceOf(SessionAccessError);
      expect(fake.prompts.map((sent) => sent.id)).toEqual(["msg_held"]);
    },
  );

  it("holds a resume until the new session's first prompt is in", async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = "";
    const submitted = new Promise<void>((resolve) => {
      fake.onPrompt = (input) => {
        fake.onPrompt = undefined;
        first = input.sessionID;
        resolve();
        return gate;
      };
    });

    const initial = run(startTurn({ prompt: "first", directory: workspace }));
    await submitted;
    const resume = run(startTurn({ prompt: "second", directory: workspace, sessionID: first }));
    await delay(50);
    const whilePaused = fake.prompts.map((sent) => sent.text);
    release();
    await Promise.all([initial, resume]);

    expect(whilePaused).toEqual(["first"]);
    expect(fake.prompts.map((sent) => sent.text)).toEqual(["first", "second"]);
  });
});

describe("long polling", () => {
  it("keeps holding a turn that needs input", async () => {
    const turn = runningTurn();
    fake.askPermission(turn.sessionID, permission);
    const first = await status(turn);

    const { value, elapsedMs } = await timed(
      status({ ...turn, afterVersion: first.version, waitMs: 120 }),
    );

    expect(value).toMatchObject({ state: "needs_input", unchanged: true });
    expect(elapsedMs).toBeGreaterThanOrEqual(100);
  });

  it("notices a change that no event announced", async () => {
    const turn = runningTurn();
    const first = await status(turn);

    const { value } = await ringDuring(
      () => status({ ...turn, afterVersion: first.version, waitMs: 300 }),
      () => {
        fake.reply(turn.sessionID, { text: "silent output" });
      },
    );

    expect(value).toMatchObject({ unchanged: false, text: "silent output" });
  });

  it("reads the diff afresh before a heartbeat, for a file change no event announced", async () => {
    const turn = runningTurn();
    const first = await status(turn);

    const { value } = await ringDuring(
      () => status({ ...turn, afterVersion: first.version, waitMs: 200 }),
      () => {
        fake.setDiffs(turn.sessionID, [diff]);
      },
    );

    expect(value).toMatchObject({ unchanged: false, diffs: [{ file: diff.file }] });
  });

  it("returns the heartbeat without waiting for a diff that never answers", async () => {
    const turn = runningTurn();
    const first = await status(turn);

    const { value, elapsedMs } = await ringDuring(
      () => status({ ...turn, afterVersion: first.version, waitMs: 55 }),
      () => {
        fake.hangDiffs = true;
      },
    );

    expect(value).toMatchObject({ unchanged: true, version: first.version });
    expect(elapsedMs).toBeLessThan(500);
  });

  it("keeps the heartbeat when the last read cannot read the diff", async () => {
    const turn = runningTurn();
    fake.setDiffs(turn.sessionID, [diff]);
    const first = await status(turn);

    const { value } = await ringDuring(
      () => status({ ...turn, afterVersion: first.version, waitMs: 200 }),
      () => {
        fake.diffError = new UpstreamProtocolError({ operation: "session.diff", message: "busy" });
      },
    );

    expect(value).toMatchObject({
      unchanged: true,
      diffFailed: false,
      diffs: [{ file: diff.file }],
    });
  });

  it("fails a wait on a permanent subscription error instead of retrying", async () => {
    const turn = runningTurn();
    fake.subscriptionError = new UpstreamProtocolError({
      operation: "event.subscribe",
      message: "bad request",
    });

    const { value, elapsedMs } = await timed(
      failureOf(waitForTurn({ ...turn, timeoutSeconds: 10 })),
    );

    expect(value).toBeInstanceOf(UpstreamProtocolError);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(fake.signals).toHaveLength(1);
  });
});

describe("truncation priorities", () => {
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

  function snapshotWith(files: number, patch: string): StatusDetailOutput {
    return {
      mode: "detail",
      sessionID: "ses_files",
      messageID: "msg_files",
      title: "Files",
      queued: false,
      diffFailed: false,
      pendingForms: [],
      version: "v1",
      unchanged: false,
      state: "succeeded",
      directory: "/work/repo",
      startedAt: 1,
      updatedAt: 2,
      ...turnContent(`START ${"t".repeat(100_000)} END`, [
        { ...tool("big"), input: "i".repeat(200_000), output: "o".repeat(200_000) },
      ]),
      diffs: Array.from({ length: files }, (_, index) => ({
        ...diff,
        file: `src/module-${index}.ts`,
        fileUri: `file:///work/repo/src/module-${index}.ts`,
        additions: index,
        deletions: index + 1,
        patch,
      })),
      pendingPermissions: [],
      tokens: TOKENS,
      cost: COST,
      error: null,
      truncated: false,
    };
  }

  const stats = (output: StatusDetailOutput) =>
    output.diffs.map(({ patch: _patch, clipped: _clipped, ...rest }) => rest);

  it("keeps every file and its stats while patches and tool output are huge", () => {
    const input = snapshotWith(200, "p".repeat(20_000));

    const output = Effect.runSync(truncateStatusPayload(input, 64_000));

    expect(bytes(output)).toBeLessThanOrEqual(64_000);
    expect(stats(output)).toEqual(stats(input));
    expect(output.diffs.every((change) => change.clipped)).toBe(true);
    expect(output.omittedDiffCount).toBeUndefined();
    expect(output.text).toContain("START");
    expect(output.text).toContain("END");
  });

  it("drops files only as a last resort and counts them", () => {
    const input = snapshotWith(2_000, "p".repeat(100));

    const output = Effect.runSync(truncateStatusPayload(input, 32_000));

    expect(bytes(output)).toBeLessThanOrEqual(32_000);
    expect(output.diffs.length).toBeGreaterThan(0);
    expect(output.omittedDiffCount).toBe(2_000 - output.diffs.length);
    expect(output.tools).toEqual([]);
    // All of the text goes before any file does, and none of it comes back at a file's cost.
    expect(output.text).toBe("");
  });

  it.each([
    ["some", 16_384],
    ["all", 4_096],
  ])("counts the tool calls it drops when %s have to go", (_label, maxBytes) => {
    const calls = Array.from({ length: 100 }, (_, index) => ({
      ...tool(`tool_${index}`),
      summary: "s".repeat(400),
    }));
    const input = { ...snapshotWith(0, ""), ...turnContent("done", calls), omittedToolCount: 3 };

    const output = Effect.runSync(truncateStatusPayload<StatusDetailOutput>(input, maxBytes));

    expect(output.tools.length).toBeLessThan(100);
    expect(output.omittedToolCount).toBe(103 - output.tools.length);
  });

  it("fits the smallest budget even when the metadata alone is oversized", () => {
    const input = { ...snapshotWith(3, ""), directory: "\u0000".repeat(10_000) };

    const output = Effect.runSync(truncateStatusPayload(input, 1));

    expect(bytes(output)).toBeLessThanOrEqual(4_096);
    expect(output).toMatchObject({
      sessionID: "ses_files",
      messageID: "msg_files",
      omittedDiffCount: 3,
      truncated: true,
      state: "succeeded",
    });
  });

  it("keeps identifiers whole and gives up what only describes the turn", () => {
    const id = (prefix: string) => `${prefix}_${"i".repeat(500)}`;
    const identity = {
      sessionID: id("ses"),
      messageID: id("msg"),
      conversationID: id("conv"),
      ownerConversationID: id("owner"),
    };
    const input: StatusDetailOutput = {
      ...snapshotWith(3, ""),
      ...identity,
      title: "\u0000".repeat(1_000),
      directory: "\u0000".repeat(1_000),
      model: "\u0000".repeat(1_000),
      pendingPermissions: [{ ...permission, id: id("perm") }],
      pendingForms: [{ id: id("frm"), title: "Questions" }],
    };

    const output = Effect.runSync(truncateStatusPayload(input, 4_096));

    expect(bytes(output)).toBeLessThanOrEqual(4_096);
    expect(output).toMatchObject({ ...identity, title: "", directory: "" });
    expect(output.model).toBeUndefined();
    expect(output.pendingPermissions[0]?.id).toBe(id("perm"));
    expect(output.pendingForms[0]?.id).toBe(id("frm"));
  });

  it.each(["sessionID", "messageID", "conversationID", "ownerConversationID"])(
    "fails rather than cut an oversized %s",
    (field) => {
      const input = { ...snapshotWith(3, ""), [field]: "x".repeat(5_000) };

      const error = Effect.runSync(Effect.flip(truncateStatusPayload(input, 4_096)));

      expect(error).toBeInstanceOf(ResultTooLargeError);
      expect(error._tag).toBe("ResultTooLarge");
    },
  );
});

describe("resolveWorkspaceFileUri", () => {
  let inside: string;

  beforeAll(async () => {
    inside = join(workspace, "kept.txt");
    await writeFile(inside, "kept");
    await writeFile(join(otherWorkspace, "secret.txt"), "secret");
    await symlink(join(otherWorkspace, "secret.txt"), join(workspace, "escape-file"));
    await symlink(otherWorkspace, join(workspace, "escape-dir"));
    await symlink("/etc/hosts", join(workspace, "hosts"));
  });

  it("returns a file URI for a file in the workspace, however the workspace is named", async () => {
    const expected = pathToFileURL(inside).href;

    await expect(resolveWorkspaceFileUri("kept.txt", workspace)).resolves.toBe(expected);
    await expect(resolveWorkspaceFileUri(inside, join(workspace, "..", "link"))).resolves.toBe(
      expected,
    );
  });

  it.each([
    "escape-file",
    "escape-dir/secret.txt",
    "hosts",
    "../other/secret.txt",
    "missing.txt",
    "kept.txt\0",
  ])("rejects %j", async (file) => {
    await expect(resolveWorkspaceFileUri(file, workspace)).resolves.toBeNull();
  });
});

describe("conversation scoping", () => {
  async function startIn(conversationID: string | undefined) {
    return run(startTurn({ prompt: "hello", directory: workspace }, conversationID));
  }

  it("stamps new sessions with their conversation and never lists another's", async () => {
    const first = await startIn("conv_a");
    const second = await startIn("conv_b");
    await startIn(undefined);

    expect(first.conversationID).toBe("conv_a");
    expect(fake.created[0]?.metadata).toEqual({
      [MANAGED_BY_KEY]: MANAGED_BY_VALUE,
      [ROOT_CONVERSATION_METADATA_KEY]: "conv_a",
    });
    for (const [conversationID, expected] of [
      ["conv_a", first.sessionID],
      ["conv_b", second.sessionID],
    ]) {
      expect(sessionIDs(await list(conversationID))).toEqual([expected]);
      expect(sessionIDs(await watch(conversationID))).toEqual([expected]);
    }
  });

  it("fails closed without a conversation, at once and reading nothing", async () => {
    await startIn("conv_a");

    const listed = await list(undefined, { waitMs: 2000, afterVersion: "unscoped" });
    const { value: watched, elapsedMs } = await timed(watch(undefined, { waitMs: 2000 }));

    expect(listed).toMatchObject({ scoped: false, version: "unscoped", sessions: [] });
    expect(watched).toEqual({
      mode: "watch",
      scoped: false,
      listVersion: "unscoped",
      listChanged: false,
      detailChanged: false,
      unchanged: true,
      sessions: [],
    });
    expect(elapsedMs).toBeLessThan(500);
    expect(fake.listRequests).toEqual([]);
  });

  it("still reads an explicit session, without listing, when there is no conversation", async () => {
    const { sessionID } = await startIn("conv_a");

    const output = await watch(undefined, { sessionID });

    expect(output).toMatchObject({ scoped: false, sessions: [], detailChanged: true });
    expect(output.detail?.sessionID).toBe(sessionID);
    expect(fake.listRequests).toEqual([]);
  });

  it("takes the host's conversation over the one the caller echoes", async () => {
    const own = await startIn("conv_a");
    await startIn("conv_b");

    expect(sessionIDs(await list("conv_a", { conversationID: "conv_b" }))).toEqual([own.sessionID]);
    expect(sessionIDs(await list(undefined, { conversationID: "conv_a" }))).toEqual([
      own.sessionID,
    ]);
  });

  it("ranks the host's root, then the view's echo, then the host's conversation", async () => {
    const rooted = await startIn("conv_root");
    const echoed = await startIn("conv_echo");
    const own = await startIn("conv_own");
    const listed = async (input: StatusInput, root?: string, fallback?: string) =>
      StatusOutputSchema.parse(await run(getStatus(input, root, fallback)));
    const echo = { conversationID: "conv_echo" };
    const only = (sessionID: string) => ({ scoped: true, sessions: [{ sessionID }] });

    await expect(listed(echo, "conv_root", "conv_own")).resolves.toMatchObject(
      only(rooted.sessionID),
    );
    await expect(listed(echo, undefined, "conv_own")).resolves.toMatchObject(
      only(echoed.sessionID),
    );
    await expect(listed({}, undefined, "conv_own")).resolves.toMatchObject(only(own.sessionID));
    await expect(listed({ conversationID: "  " })).resolves.toMatchObject({
      scoped: false,
      sessions: [],
    });
  });

  it("stamps a new session with the root, else with the host's conversation", async () => {
    const input = { prompt: "hello", directory: workspace };

    await expect(run(startTurn(input, "conv_root", "conv_own"))).resolves.toMatchObject({
      conversationID: "conv_root",
    });
    await expect(run(startTurn(input, undefined, "conv_own"))).resolves.toMatchObject({
      conversationID: "conv_own",
    });
    expect(
      fake.created.map((session) => session.metadata?.[ROOT_CONVERSATION_METADATA_KEY]),
    ).toEqual(["conv_root", "conv_own"]);
  });

  it("resumes an explicit session from another conversation and keeps its owner", async () => {
    const { sessionID } = await startIn("conv_a");

    const output = await run(
      startTurn({ prompt: "continue", directory: workspace, sessionID }, "conv_b"),
    );

    const views = { sessionID, conversationID: "conv_b", ownerConversationID: "conv_a" };
    expect(output).toMatchObject(views);
    await expect(statusAs("conv_b", { sessionID })).resolves.toMatchObject(views);
    await expect(statusAs(undefined, { sessionID, conversationID: "conv_b" })).resolves.toEqual(
      expect.objectContaining(views),
    );
    expect((await watch("conv_b", { sessionID })).detail).toMatchObject(views);
  });

  it("names no owner for a session that was stored without one", async () => {
    const started = await startIn(undefined);
    const resumed = await run(
      startTurn(
        { prompt: "continue", directory: workspace, sessionID: started.sessionID },
        "conv_b",
      ),
    );
    const read = await statusAs("conv_b", { sessionID: started.sessionID });

    for (const output of [resumed, read]) {
      expect(output).toMatchObject({ conversationID: "conv_b" });
      expect(output).not.toHaveProperty("ownerConversationID");
    }
  });

  it("long-polls the list until a lifecycle event changes it", async () => {
    const first = await list("conv_a");
    const afterVersion = first.version;

    const idle = await list("conv_a", { afterVersion, waitMs: 80 });
    expect(idle).toEqual({
      mode: "list",
      scoped: true,
      conversationID: "conv_a",
      version: afterVersion,
      unchanged: true,
      sessions: [],
    });

    let rungAt = 0;
    const { value } = await ringDuring(
      () => list("conv_a", { afterVersion, waitMs: 2000 }),
      () => {
        const added = fake.addSession(workspace, { rootConversationID: "conv_a" });
        rungAt = performance.now();
        fake.emit("session.created", added);
      },
    );
    // Far below `waitMs`, so the event woke it.
    expect(performance.now() - rungAt).toBeLessThan(1_000);
    expect(value.unchanged).toBe(false);
    expect(value.sessions).toHaveLength(1);
    expect(fake.openSubscriptions()).toBe(0);
  });
});

describe("combined watch", () => {
  const conversation = { rootConversationID: "conv_a" };

  async function watched() {
    const sessionID = fake.addSession(workspace, conversation);
    const messageID = fake.beginTurn(sessionID);
    const first = await watch("conv_a", { sessionID, messageID });
    const next = {
      sessionID,
      messageID,
      waitMs: 2000,
      afterListVersion: first.listVersion,
      afterVersion: String(first.detailVersion),
    };
    fake.listRequests.length = 0;
    fake.messageRequests.length = 0;
    return { sessionID, first, next };
  }

  /** Runs a watch, rings once it has subscribed and re-read, and times the wake from the ring. */
  async function wake(call: () => Promise<StatusWatchOutput>, ring: () => void) {
    let rungAt = 0;
    const { value } = await ringDuring(call, () => {
      rungAt = performance.now();
      ring();
    });
    return { value, latencyMs: performance.now() - rungAt };
  }

  it("returns both slices to a caller that has neither", async () => {
    const { sessionID, first } = await watched();

    expect(first).toMatchObject({ listChanged: true, detailChanged: true, unchanged: false });
    expect(sessionIDs(first)).toEqual([sessionID]);
    expect(first.detail).toMatchObject({ sessionID, version: first.detailVersion });
  });

  it("returns a tiny heartbeat when waitMs elapses", async () => {
    const { first, next } = await watched();

    const output = await watch("conv_a", { ...next, waitMs: 80 });

    expect(output).toEqual({
      mode: "watch",
      scoped: true,
      conversationID: "conv_a",
      listVersion: first.listVersion,
      detailVersion: first.detailVersion,
      listChanged: false,
      detailChanged: false,
      unchanged: true,
    });
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("wakes on a detail event with only the detail", async () => {
    const { sessionID, next } = await watched();

    const { value, latencyMs } = await wake(
      () => watch("conv_a", next),
      () => {
        fake.reply(sessionID, { text: "fresh output" });
        fake.emit("session.text.ended", sessionID);
      },
    );

    expect(latencyMs).toBeLessThan(1_000);
    expect(value).toMatchObject({ listChanged: false, detailChanged: true });
    expect(value.detail?.text).toBe("fresh output");
    expect(value.sessions).toBeUndefined();
  });

  it("wakes on a list event with only the list", async () => {
    const { next } = await watched();

    const { value, latencyMs } = await wake(
      () => watch("conv_a", next),
      () => {
        const added = fake.addSession(workspace, conversation);
        fake.emit("session.created", added);
      },
    );

    expect(latencyMs).toBeLessThan(1_000);
    expect(value).toMatchObject({ listChanged: true, detailChanged: false });
    expect(value.sessions).toHaveLength(2);
    expect(value.detail).toBeUndefined();
  });

  it("never re-lists sessions for tool progress, text or usage events", async () => {
    const { sessionID, next } = await watched();

    await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 300 }),
      () => {
        for (const type of [
          "session.tool.progress",
          "session.text.ended",
          "session.usage.updated",
          "session.step.started",
          "session.step.ended",
          "session.step.failed",
          "session.compaction.started",
          "session.compaction.ended",
          "session.compaction.failed",
        ]) {
          fake.emit(type, sessionID);
        }
      },
    );

    // The list read by the watch before is still recent: only the last look reads it again.
    expect(fake.listRequests).toHaveLength(1);
    expect(fake.messageRequests.length).toBeGreaterThan(2);
  });

  it("reuses the list and the diff across watches while only the detail moves", async () => {
    const { sessionID, next } = await watched();
    fake.diffRequests.length = 0;
    let afterVersion = next.afterVersion;

    for (const [index, type] of [
      "session.tool.progress",
      "session.text.ended",
      "session.usage.updated",
    ].entries()) {
      const { value } = await wake(
        () => watch("conv_a", { ...next, afterVersion }),
        () => {
          fake.reply(sessionID, { text: `step ${index}` });
          fake.emit(type, sessionID);
        },
      );
      expect(value).toMatchObject({ detailChanged: true, listChanged: false });
      afterVersion = String(value.detailVersion);
    }

    expect(fake.listRequests).toHaveLength(0);
    // One for each request's first read, none for the reads its events caused.
    expect(fake.diffRequests).toHaveLength(3);
  });

  it.each(["session.tool.success", "session.tool.failed"])(
    "reads the diff again on %s",
    async (type) => {
      const { sessionID, next } = await watched();
      fake.diffRequests.length = 0;

      const { value } = await wake(
        () => watch("conv_a", next),
        () => {
          fake.setDiffs(sessionID, [diff]);
          fake.emit(type, sessionID);
        },
      );

      expect(value.detail?.diffs).toMatchObject([{ file: diff.file }]);
      expect(fake.diffRequests).toHaveLength(2);
    },
  );

  it("reads the diff again when a tool call finished, whatever event said so", async () => {
    const { sessionID, next } = await watched();

    const { value } = await wake(
      () => watch("conv_a", next),
      () => {
        fake.setDiffs(sessionID, [diff]);
        fake.reply(sessionID, { text: "", tools: [tool("edit")] });
        fake.emit("session.text.ended", sessionID);
      },
    );

    expect(value.detail?.diffs).toMatchObject([{ file: diff.file }]);
  });

  it("lists again for a caller whose list version does not match", async () => {
    const { next } = await watched();
    fake.addSession(workspace, conversation);

    const output = await watch("conv_a", { ...next, afterListVersion: "stale" });

    expect(output.sessions).toHaveLength(2);
    expect(fake.listRequests).toHaveLength(1);
  });

  it.each([
    [
      "start",
      (turn: { sessionID: string }) =>
        startTurn({ ...turn, prompt: "more", directory: workspace }, "conv_a"),
    ],
    ["start of a new session", () => startTurn({ prompt: "new", directory: workspace }, "conv_a")],
    ["cancel", (turn: { sessionID: string; messageID: string }) => cancelTurn(turn)],
  ])("lists again after %s", async (_label, mutate) => {
    const { next } = await watched();

    await run<unknown, unknown>(mutate(next));
    await watch("conv_a", { ...next, waitMs: 0 });

    expect(fake.listRequests).toHaveLength(1);
  });

  it("returns a change that no event announced instead of a heartbeat", async () => {
    const { sessionID, next } = await watched();

    const { value } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => {
        fake.reply(sessionID, { text: "silent output" });
      },
    );

    expect(value).toMatchObject({ unchanged: false, detailChanged: true });
    expect(value.detail?.text).toBe("silent output");
  });

  it("lists afresh before a heartbeat, for a list change no event announced", async () => {
    const { next } = await watched();

    const { value } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => {
        fake.addSession(workspace, conversation);
      },
    );

    expect(value).toMatchObject({ unchanged: false, listChanged: true, detailChanged: false });
    expect(value.sessions).toHaveLength(2);
  });

  it("reads the diff afresh before a heartbeat, for a file change no event announced", async () => {
    const { sessionID, next } = await watched();

    const { value } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => {
        fake.setDiffs(sessionID, [diff]);
      },
    );

    expect(value).toMatchObject({ unchanged: false, listChanged: false, detailChanged: true });
    expect(value.detail?.diffs).toMatchObject([{ file: diff.file }]);
  });

  it("returns the heartbeat without waiting for a last look that never answers", async () => {
    const { next } = await watched();

    const { value, elapsedMs } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 55 }),
      () => {
        fake.hangDiffs = true;
      },
    );

    expect(value).toMatchObject({ unchanged: true, listChanged: false, detailChanged: false });
    expect(elapsedMs).toBeLessThan(500);
  });

  it("keeps the heartbeat when the last look cannot read the diff", async () => {
    const { next } = await watched();

    const { value } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => {
        fake.diffError = new UpstreamProtocolError({ operation: "session.diff", message: "busy" });
      },
    );

    expect(value).toMatchObject({ unchanged: true, detailChanged: false });
  });

  it("returns a list and a transcript change although the last look cannot read the diff", async () => {
    const { sessionID, next } = await watched();

    const { value } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => {
        fake.diffError = new UpstreamProtocolError({ operation: "session.diff", message: "busy" });
        fake.addSession(workspace, conversation);
        fake.reply(sessionID, { text: "silent output" });
      },
    );

    expect(value).toMatchObject({ unchanged: false, listChanged: true, detailChanged: true });
    expect(value.sessions).toHaveLength(2);
    expect(value.detail).toMatchObject({ text: "silent output", diffFailed: true });
  });

  it("says the diff failed when the last look finds only a new session besides", async () => {
    const { next } = await watched();

    const { value } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => {
        fake.diffError = new UpstreamProtocolError({ operation: "session.diff", message: "busy" });
        fake.addSession(workspace, conversation);
      },
    );

    expect(value).toMatchObject({ unchanged: false, listChanged: true, detailChanged: true });
    expect(value.sessions).toHaveLength(2);
    expect(value.detail).toMatchObject({ diffFailed: true, diffs: [] });
  });

  // The diffs take up part of the byte budget, so losing them alone changes what else fits.
  it("keeps the heartbeat when only the diff is lost from a truncated detail", async () => {
    const sessionID = fake.addSession(workspace, conversation);
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "t".repeat(10_000) });
    fake.setDiffs(sessionID, [{ ...diff, patch: "+".repeat(10_000) }]);
    const turn = { sessionID, messageID, maxBytes: 8_000 };
    const first = await watch("conv_a", turn);

    const { value } = await ringDuring(
      () =>
        watch("conv_a", {
          ...turn,
          waitMs: 200,
          afterListVersion: first.listVersion,
          afterVersion: String(first.detailVersion),
        }),
      () => {
        fake.diffError = new UpstreamProtocolError({ operation: "session.diff", message: "busy" });
      },
    );

    expect(value).toMatchObject({ unchanged: true, detailChanged: false });
  });

  it.each(["session.model.selected", "session.moved"])(
    "lists and diffs again on %s",
    async (type) => {
      const { sessionID, next } = await watched();
      fake.diffRequests.length = 0;

      const { value } = await wake(
        () => watch("conv_a", next),
        () => {
          fake.setDiffs(sessionID, [diff]);
          fake.emit(type, sessionID);
        },
      );

      expect(value.detail?.diffs).toMatchObject([{ file: diff.file }]);
      expect(fake.diffRequests).toHaveLength(2);
      expect(fake.listRequests).toHaveLength(1);
    },
  );

  it("never reuses the diff of the workspace a session moved from", async () => {
    const { sessionID, next } = await watched();
    fake.diffRequests.length = 0;

    const { value } = await wake(
      () => watch("conv_a", next),
      () => {
        fake.moveSession(sessionID, otherWorkspace);
        fake.setDiffs(sessionID, [diff]);
        // Not an event that drops the diff by itself.
        fake.emit("session.text.ended", sessionID);
      },
    );

    expect(value.detail).toMatchObject({ directory: otherWorkspace, diffs: [{ file: diff.file }] });
    expect(fake.diffRequests).toHaveLength(2);
  });

  it("keeps the heartbeat when the last look finds the service restarting", async () => {
    const { next } = await watched();

    const { value } = await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => {
        fake.messageError = new OpenCodeServiceError({ message: "restarting" });
      },
    );

    expect(value).toMatchObject({ unchanged: true, detailChanged: false });
    expect(fake.messageError).toBeUndefined();
  });

  it("fails and unsubscribes when the selected session is deleted", async () => {
    const { sessionID, next } = await watched();

    const { value } = await ringDuring(
      () => failureOf(getStatus({ ...next, watch: true }, "conv_a")),
      () => {
        fake.deleteSession(sessionID);
        fake.emit("session.deleted", sessionID);
      },
    );

    expect(value).toBeInstanceOf(SessionNotFoundError);
    expect(value).toMatchObject({ sessionID });
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("leaves the detail alone for another session's events", async () => {
    const { next } = await watched();
    const other = fake.addSession(workspace);

    await ringDuring(
      () => watch("conv_a", { ...next, waitMs: 200 }),
      () => fake.emit("session.tool.progress", other),
    );

    // The first read, the one after subscribing and the last look before the heartbeat.
    expect(fake.messageRequests).toHaveLength(3);
  });

  it("follows only lifecycle events once the selected turn has finished", async () => {
    const sessionID = fake.addSession(workspace, conversation);
    const messageID = fake.beginTurn(sessionID);
    fake.finishTurn(sessionID);
    const first = await watch("conv_a", { sessionID, messageID });
    fake.messageRequests.length = 0;

    await ringDuring(
      () =>
        watch("conv_a", {
          sessionID,
          messageID,
          waitMs: 200,
          afterListVersion: first.listVersion,
          afterVersion: String(first.detailVersion),
        }),
      () => fake.emit("session.tool.progress", sessionID),
    );

    // The first read, the one after subscribing and the last look before the heartbeat.
    expect(fake.messageRequests).toHaveLength(3);
  });
});

describe("tool calls on demand", () => {
  function turnWithTool(overrides: Partial<ToolCallView> = {}) {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "", tools: [{ ...tool("call_1"), ...overrides }] });
    return turn;
  }

  it("asks the gateway for the unclipped call", async () => {
    const turn = turnWithTool({ output: "o".repeat(50_000) });

    const output = await toolCall({ ...turn, toolID: "call_1" });

    expect(output).toMatchObject({ sessionID: turn.sessionID, messageID: turn.messageID });
    expect(output.tool.output).toHaveLength(50_000);
    expect(output.tool.clipped).toBeUndefined();
    expect(fake.messageRequests.at(-1)).toEqual({
      sessionID: turn.sessionID,
      workspaceDir: workspace,
      options: { fullToolIO: true, targetToolID: "call_1", targetMessageID: turn.messageID },
    });
  });

  it.each([4_096, 16_384])("fits a huge call into %i bytes, keeping some output", async (limit) => {
    const patches = Array.from({ length: 500 }, (_, index) => ({
      ...diff,
      file: `src/generated/file-${index}.ts`,
      patch: "+".repeat(1_000),
    }));
    const turn = turnWithTool({
      input: "i".repeat(50_000),
      output: "o".repeat(500_000),
      error: "e".repeat(50_000),
      patches,
    });

    const output = await toolCall({ ...turn, toolID: "call_1", maxBytes: limit });

    expect(jsonBytes(output)).toBeLessThanOrEqual(limit);
    expect(output.tool.clipped).toBe(true);
    // Dropping the patch list makes room that the text fields get back.
    expect(output.tool.patches).toBeUndefined();
    expect(output.tool.output?.length).toBeGreaterThan(500);
  });

  it("fits the smallest budget even when the identifiers are oversized", async () => {
    const turn = turnWithTool({ name: "n".repeat(20_000), output: "o".repeat(20_000) });

    const output = await toolCall({ ...turn, toolID: "call_1", maxBytes: 1 });

    expect(jsonBytes(output)).toBeLessThanOrEqual(4_096);
    expect(output).toMatchObject({ ...turn, tool: { id: "call_1" } });
  });

  it("fails rather than cut an oversized tool id", async () => {
    const id = `call_${"x".repeat(5_000)}`;
    const turn = turnWithTool({ id });

    const error = await failureOf(getStatus({ ...turn, toolID: id, maxBytes: 4_096 }));

    expect(error).toBeInstanceOf(ResultTooLargeError);
  });

  it("names the conversation, so that a view can echo it", async () => {
    const turn = turnWithTool();

    const output = await statusAs("root_A", { sessionID: turn.sessionID, toolID: "call_1" });

    expect(output).toMatchObject({ mode: "tool", conversationID: "root_A" });
  });

  it("uses the latest delivered turn when messageID is omitted", async () => {
    const turn = turnWithTool();
    fake.enqueueTurn(turn.sessionID);

    const output = await toolCall({ sessionID: turn.sessionID, toolID: "call_1" });

    expect(output.messageID).toBe(turn.messageID);
  });

  it("clips only what the byte budget requires", async () => {
    const turn = turnWithTool({
      input: "{}",
      output: "é".repeat(100_000),
      patches: [{ ...diff, patch: "+".repeat(100_000) }],
    });

    const output = await toolCall({ ...turn, toolID: "call_1", maxBytes: 16_384 });

    expect(jsonBytes(output)).toBeLessThanOrEqual(16_384);
    expect(output.tool).toMatchObject({ clipped: true, input: "{}" });
    expect(output.tool.patches?.[0]?.clipped).toBe(true);
    expect(output.tool.output?.length).toBeGreaterThan(1_000);
  });

  it("names the directory the turn ran in, however the session moved since", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "", tools: [tool("call")] });
    fake.finishTurn(turn.sessionID);
    fake.switchLocation(turn.sessionID, otherWorkspace);

    await expect(toolCall({ ...turn, toolID: "call" })).resolves.toMatchObject({
      workspaceUri: pathToFileURL(workspace).href,
    });
  });

  it("names no directory when the move does not say where from", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "", tools: [tool("call")] });
    fake.finishTurn(turn.sessionID);
    fake.switchLocation(turn.sessionID, otherWorkspace, { recordPrevious: false });

    await expect(toolCall({ ...turn, toolID: "call" })).resolves.not.toHaveProperty("workspaceUri");
  });

  it("gives up the directory before the call when the identifiers fill the budget", async () => {
    const output = await run(
      truncateToolPayload(
        {
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          workspaceUri: `file:///${"d".repeat(4_096)}`,
          tool: tool("call"),
        },
        4_096,
      ),
    );

    expect(output).not.toHaveProperty("workspaceUri");
    expect(jsonBytes(output)).toBeLessThanOrEqual(4_096);
  });

  it("fails on an unknown id", async () => {
    const turn = turnWithTool();

    const error = await failureOf(getStatus({ ...turn, toolID: "call_typo" }));

    expect(error).toBeInstanceOf(UnknownToolError);
    expect(error).toMatchObject({ sessionID: turn.sessionID, toolID: "call_typo" });
  });

  it("tells apart the same call ID in two steps of one turn", async () => {
    const turn = runningTurn();
    // As the gateway names them: each step's message ID, then OpenCode's call ID.
    fake.reply(turn.sessionID, { text: "", tools: [tool("msg_a1:call_1")] });
    fake.reply(turn.sessionID, { text: "", tools: [{ ...tool("msg_a2:call_1"), name: "edit" }] });

    for (const [toolID, name] of [
      ["msg_a1:call_1", "read"],
      ["msg_a2:call_1", "edit"],
    ] as const) {
      await expect(toolCall({ ...turn, toolID })).resolves.toMatchObject({
        tool: { id: toolID, name },
      });
    }
  });

  it("needs a managed session", async () => {
    await expect(failureOf(getStatus({ toolID: "call_1" }))).resolves.toBeInstanceOf(
      SessionAccessError,
    );
    const sessionID = fake.addSession(workspace, { managedBy: null });
    await expect(failureOf(getStatus({ sessionID, toolID: "call_1" }))).resolves.toBeInstanceOf(
      SessionAccessError,
    );
    expect(fake.messageRequests).toEqual([]);
  });
});

describe("turn detail", () => {
  it("keeps text and tool calls in the order they happened", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, {
      text: "before\nafter",
      tools: [tool("call_1")],
      parts: [
        { type: "text", id: "a", text: "before" },
        { type: "tool", id: "call_1", tool: tool("call_1") },
        { type: "text", id: "b", text: "after" },
      ],
    });

    const output = await status(turn);

    expect(output.parts.map((part) => part.id)).toEqual([turn.messageID, "a", "call_1", "b"]);
    expect(output.tools.map((call) => call.id)).toEqual(["call_1"]);
  });

  it("reports when a turn completed, and nothing while it runs", async () => {
    const turn = runningTurn();
    expect((await status(turn)).completedAt).toBeUndefined();

    fake.finishTurn(turn.sessionID);
    const messages = await Effect.runPromise(fake.listMessages(turn.sessionID));

    const output = await status(turn);

    expect(output.completedAt).toBe(messages.at(-1)?.createdAt);
    expect(output.title).toBe(`Session ${turn.sessionID}`);
  });
});

describe("turns that need input", () => {
  const form = { id: "frm_1", title: "Questions", description: "Which database?" };

  it.each([
    ["a permission", () => permission, "permission.asked"],
    ["a form", () => form, "form.created"],
  ])("wakes a wait queued behind %s", async (_label, request, event) => {
    const running = runningTurn();
    const messageID = fake.enqueueTurn(running.sessionID);

    const { value, elapsedMs } = await ringDuring(
      () => run(waitForTurn({ sessionID: running.sessionID, messageID, timeoutSeconds: 10 })),
      () => {
        if (event === "form.created") fake.askForm(running.sessionID, form);
        else fake.askPermission(running.sessionID, permission);
        fake.emit(event, running.sessionID);
      },
    );

    expect(value).toMatchObject({ state: "needs_input", queued: true, timedOut: false });
    expect([...value.pendingPermissions, ...value.pendingForms]).toEqual([request()]);
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it("reports a pending form on the turn that asked", async () => {
    const turn = runningTurn();
    const asking = fake.reply(turn.sessionID, { text: "" });
    fake.askForm(turn.sessionID, { ...form, sourceMessageID: asking });

    const output = await status(turn);

    expect(output).toMatchObject({ state: "needs_input", queued: false });
    expect(output.pendingForms).toEqual([{ ...form, sourceMessageID: asking }]);
  });

  it("lists a session blocked on a form as needing input", async () => {
    const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a" });
    fake.askForm(sessionID, form);

    expect((await list("conv_a")).sessions[0]?.state).toBe("needs_input");
  });

  it("keeps every pending request at the default byte budget", async () => {
    const turn = runningTurn();
    const huge = "x".repeat(100_000);
    const tools = Array.from({ length: 20 }, (_, index) => ({
      ...tool(`call_${index}`),
      input: huge,
      output: huge,
      patches: [{ ...diff, patch: huge }],
    }));
    fake.reply(turn.sessionID, { text: huge.repeat(5), tools });
    fake.setDiffs(turn.sessionID, [{ ...diff, patch: huge }]);
    for (let index = 0; index < 8; index++) {
      fake.askPermission(turn.sessionID, { ...permission, id: `perm_${index}` });
      fake.askForm(turn.sessionID, { ...form, id: `frm_${index}` });
    }

    const detail = await status(turn);
    const waited = await run(waitForTurn(turn));

    for (const output of [detail, waited]) {
      expect(jsonBytes(output)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
      expect(output.truncated).toBe(true);
      expect(output.pendingPermissions).toHaveLength(8);
      expect(output.pendingForms).toHaveLength(8);
      expect(output.tools.every((call) => call.clipped)).toBe(true);
    }
    expect(detail.textClipped).toBe(true);
    expect(detail.parts.flatMap((part) => (part.type === "tool" ? [part.tool] : []))).toEqual(
      detail.tools,
    );
    expect(detail.parts.find((part) => part.type === "text")).toMatchObject({ clipped: true });
    expect(StatusDetailOutputSchema.safeParse(detail).success).toBe(true);
  });

  it("keeps parts in step when old tool calls have to go", async () => {
    const turn = runningTurn();
    for (let index = 0; index < 400; index++) {
      fake.reply(turn.sessionID, { text: `step ${index}`, tools: [tool(`call_${index}`)] });
    }

    const output = await status({ ...turn, maxBytes: 16_384 });

    expect(jsonBytes(output)).toBeLessThanOrEqual(16_384);
    // The budget goes to the newest history: some calls survive, with their text.
    expect(jsonBytes(output)).toBeGreaterThan(12_000);
    expect(output.tools.length).toBeGreaterThan(20);
    expect(output.tools.length).toBeLessThan(400);
    expect(output.tools.at(-1)?.id).toBe("call_399");
    expect(output.parts.filter((part) => part.type === "text").at(-1)).toMatchObject({
      text: "step 399",
    });
    expectConsistent(output);
  });

  it.each([4_096, 6_000, 16_384, 64_000])(
    "keeps parts, tools and text saying the same thing at %i bytes",
    async (maxBytes) => {
      const turn = runningTurn();
      for (let index = 0; index < 60; index++) {
        fake.reply(turn.sessionID, {
          text: `step ${index} ${"t".repeat(500)}`,
          tools: [{ ...tool(`call_${index}`), output: "o".repeat(2_000) }],
        });
      }

      const output = await status({ ...turn, maxBytes });

      expect(jsonBytes(output)).toBeLessThanOrEqual(maxBytes);
      expectConsistent(output);
    },
  );

  it("keeps the newest text when the calls after it have to go", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "the plan" });
    const tools = Array.from({ length: 400 }, (_, index) => tool(`call_${index}`));
    fake.reply(turn.sessionID, { text: "", tools });

    const output = await status({ ...turn, maxBytes: 8_000 });

    // The oldest calls go, and the text written before them stays.
    expect(output.omittedToolCount).toBeGreaterThan(0);
    expect(output.text).toBe("the plan");
    expectConsistent(output);
  });

  it("drops the prose about pending requests before any request", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "x".repeat(50_000), tools: [tool("call_1")] });
    for (let index = 0; index < 20; index++) {
      fake.askPermission(turn.sessionID, {
        ...permission,
        id: `perm_${index}`,
        message: "m".repeat(1_000),
      });
      fake.askForm(turn.sessionID, { ...form, id: `frm_${index}`, description: "d".repeat(1_000) });
    }

    const output = await status({ ...turn, maxBytes: 4_096 });

    expect(jsonBytes(output)).toBeLessThanOrEqual(4_096);
    expect(output.pendingPermissions[0]).toEqual({ ...permission, id: "perm_0" });
    expect(output.pendingPermissions).toHaveLength(20);
    expect(output.pendingForms[0]).toEqual({ id: "frm_0", title: "Questions" });
    expect(output.pendingForms).toHaveLength(20);
    expect(output).not.toHaveProperty("omittedPermissionCount");
    expect(output).not.toHaveProperty("omittedFormCount");
    expect(output).toMatchObject({ text: "", tools: [], parts: [] });
  });

  it("counts the pending requests that cannot fit", async () => {
    const turn = runningTurn();
    for (let index = 0; index < 300; index++) {
      fake.askPermission(turn.sessionID, { ...permission, id: `perm_${index}` });
      fake.askForm(turn.sessionID, { ...form, id: `frm_${index}` });
    }

    const detail = await status({ ...turn, maxBytes: 4_096 });

    expect(jsonBytes(detail)).toBeLessThanOrEqual(4_096);
    expect(detail.pendingPermissions.length).toBeGreaterThan(5);
    expect(detail.pendingPermissions.at(-1)?.id).toBe("perm_299");
    expect(detail.pendingPermissions.length + (detail.omittedPermissionCount ?? 0)).toBe(300);
    expect(detail.pendingForms.length + (detail.omittedFormCount ?? 0)).toBe(300);
    expect(StatusDetailOutputSchema.safeParse(detail).success).toBe(true);
  });
});

describe("workspace URI", () => {
  it("names the real directory of a session recorded through a symlink", async () => {
    const sessionID = fake.addSession(join(workspace, "..", "link"));

    const output = await status({ sessionID });

    expect(output.workspaceUri).toBe(pathToFileURL(workspace).href);
  });

  it("still names a directory that has been deleted", async () => {
    const gone = join(workspace, "..", "gone");
    const sessionID = fake.addSession(gone);

    const output = await status({ sessionID });

    expect(output.workspaceUri).toBe(pathToFileURL(gone).href);
  });
});

describe("turns that end near a wait's deadline", () => {
  it("returns a turn that finished without an event as finished", async () => {
    const turn = runningTurn();

    const { value } = await ringDuring(
      () => run(waitForTurn({ ...turn, timeoutSeconds: 1 })),
      () => {
        fake.reply(turn.sessionID, { text: "just in time" });
        fake.finishTurn(turn.sessionID);
      },
    );

    expect(value).toMatchObject({ state: "succeeded", timedOut: false, text: "just in time" });
  });

  it("gives up on a first read that never answers", async () => {
    const turn = runningTurn();
    fake.hangMessages = true;

    const { value, elapsedMs } = await timed(
      failureOf(waitForTurn({ ...turn, timeoutSeconds: 1 })),
    );

    expect(value).toBeInstanceOf(OpenCodeServiceError);
    expect(value.message).toContain("did not answer within 1 s");
    expect(elapsedMs).toBeGreaterThanOrEqual(900);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("returns a finished turn without a diff that never answers", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "done" });
    fake.finishTurn(turn.sessionID);
    fake.hangDiffs = true;

    const { value, elapsedMs } = await timed(run(waitForTurn({ ...turn, timeoutSeconds: 1 })));

    expect(value).toMatchObject({
      state: "succeeded",
      text: "done",
      diffs: [],
      diffFailed: true,
      timedOut: false,
    });
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it.each(["running", "silently finished"])(
    "keeps to its timeout when the diff of a %s turn never answers",
    async (kind) => {
      const turn = runningTurn();
      fake.reply(turn.sessionID, { text: "so far" });
      fake.hangDiffs = true;
      const finished = kind !== "running";

      const { value, elapsedMs } = await ringDuring(
        () => run(waitForTurn({ ...turn, timeoutSeconds: 1 })),
        () => {
          if (finished) fake.finishTurn(turn.sessionID);
        },
      );

      expect(value).toMatchObject({
        state: finished ? "succeeded" : "running",
        timedOut: !finished,
        diffs: [],
        diffFailed: true,
      });
      expect(elapsedMs).toBeLessThan(1_800);
    },
  );

  it("returns the last snapshot when the final read never answers", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "so far" });

    const { value, elapsedMs } = await ringDuring(
      () => run(waitForTurn({ ...turn, timeoutSeconds: 1 })),
      () => {
        fake.hangMessages = true;
      },
    );

    expect(value).toMatchObject({ state: "running", timedOut: true, text: "so far" });
    expect(elapsedMs).toBeLessThan(1_800);
  });

  it("returns the last snapshot when the final read fails", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "so far" });

    const { value } = await ringDuring(
      () => run(waitForTurn({ ...turn, timeoutSeconds: 1 })),
      () => {
        fake.messageError = new OpenCodeServiceError({ message: "restarting" });
      },
    );

    expect(value).toMatchObject({ state: "running", timedOut: true, text: "so far" });
    expect(fake.messageError).toBeUndefined();
  });
});

describe("serialized session changes", () => {
  it("reports a request, not a stop, when OpenCode records nothing in time", async () => {
    const turn = runningTurn();
    fake.onInterrupt = () => {};

    const output = await run(
      Effect.gen(function* () {
        const cancel = yield* Effect.forkChild(cancelTurn(turn));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(cancel);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(output).toEqual({ ...turn, outcome: "interrupt_requested", state: "running" });
    expect(fake.openSubscriptions()).toBe(0);
  });

  it("interrupts once when the same turn is cancelled twice at once", async () => {
    const turn = runningTurn();
    fake.onInterrupt = (sessionID) => {
      setTimeout(() => fake.finishTurn(sessionID, "interrupted"), 100);
    };

    const outputs = await Promise.all([run(cancelTurn(turn)), run(cancelTurn(turn))]);

    expect(fake.interrupts).toEqual([turn.sessionID]);
    expect(outputs.map((output) => output.outcome).sort()).toEqual([
      "already_completed",
      "interrupted",
    ]);
  });

  it("holds a resume until the cancel of that session has settled", async () => {
    const turn = runningTurn();
    let promptsBeforeStop: number | undefined;
    fake.onInterrupt = (sessionID) => {
      setTimeout(() => {
        promptsBeforeStop = fake.prompts.length;
        fake.finishTurn(sessionID, "interrupted");
      }, 100);
    };

    const [cancelled] = await Promise.all([
      run(cancelTurn(turn)),
      run(startTurn({ prompt: "next", directory: workspace, sessionID: turn.sessionID })),
    ]);

    expect(cancelled.outcome).toBe("interrupted");
    expect(promptsBeforeStop).toBe(0);
    expect(fake.prompts).toHaveLength(1);
  });

  it("does not take a turn's own prompt, just delivered, for a newer one", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.enqueueTurn(sessionID);
    // The inbox read still shows the prompt; the message read after it finds it delivered.
    fake.afterInboxRead = () => fake.deliverTurn(sessionID, messageID);

    const output = await run(cancelTurn({ sessionID, messageID }));

    expect(output).toMatchObject({ outcome: "interrupted", state: "interrupted" });
    expect(fake.interrupts).toEqual([sessionID]);
    expect(fake.cancelledInbox).toEqual([]);
  });

  it("leaves the session alone for a prompt sent while the turn was being read", async () => {
    const turn = runningTurn();
    fake.afterInboxRead = () => fake.enqueueTurn(turn.sessionID);

    const output = await run(cancelTurn(turn));

    expect(output).toMatchObject({ outcome: "stale_turn", state: "running" });
    expect(fake.interrupts).toEqual([]);
  });

  it("leaves the session alone for a prompt delivered after the turn was read", async () => {
    const turn = runningTurn();
    fake.afterMessageRead = () => fake.beginTurn(turn.sessionID);

    const output = await run(cancelTurn(turn));

    expect(output.outcome).toBe("stale_turn");
    expect(fake.interrupts).toEqual([]);
  });

  it("says what still blocks a turn whose stop was not recorded", async () => {
    const turn = runningTurn();
    fake.onInterrupt = (sessionID) => fake.askPermission(sessionID, permission);

    const output = await run(
      Effect.gen(function* () {
        const cancel = yield* Effect.forkChild(cancelTurn(turn));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(cancel);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(output).toEqual({ ...turn, outcome: "interrupt_requested", state: "needs_input" });
  });

  it.each(["hangMessages", "hangPermissions"] as const)(
    "stops waiting for a read that hangs after the interrupt (%s)",
    async (hang) => {
      const turn = runningTurn();
      fake.onInterrupt = () => {
        fake[hang] = true;
      };

      const output = await run(
        Effect.gen(function* () {
          const cancel = yield* Effect.forkChild(cancelTurn(turn));
          yield* TestClock.adjust("5 seconds");
          return yield* Fiber.join(cancel);
        }).pipe(Effect.provide(TestClock.layer())),
      );

      expect(output).toEqual({ ...turn, outcome: "interrupt_requested", state: "running" });
      expect(fake.openSubscriptions()).toBe(0);
    },
  );

  it("stops waiting for a read that hangs when there was nothing to interrupt", async () => {
    const turn = runningTurn();
    fake.nothingToInterrupt = true;
    fake.onInterrupt = () => {
      fake.hangMessages = true;
    };

    const error = await run(
      Effect.gen(function* () {
        const cancel = yield* Effect.forkChild(Effect.flip(cancelTurn(turn)));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(cancel);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(error).toBeInstanceOf(OpenCodeServiceError);
    // The session's lock is free again.
    await expect(
      run(startTurn({ prompt: "next", directory: workspace, sessionID: turn.sessionID })),
    ).resolves.toMatchObject({ sessionID: turn.sessionID });
  });

  it("frees the session after a cancel that fails", async () => {
    const turn = runningTurn();
    fake.nothingToInterrupt = true;
    await failureOf(cancelTurn(turn));

    await expect(
      run(startTurn({ prompt: "next", directory: workspace, sessionID: turn.sessionID })),
    ).resolves.toMatchObject({ sessionID: turn.sessionID });
  });
});

describe("prompts in a turn", () => {
  const userParts = ({ parts }: StatusDetailOutput) => parts.filter((part) => part.type === "user");

  it("opens a turn with its prompt, which is not part of its text", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID, "Fix the parser");
    fake.reply(sessionID, { text: "done" });
    fake.finishTurn(sessionID);

    const output = await status({ sessionID, messageID });
    const waited = await run(waitForTurn({ sessionID, messageID }));

    expect(output.parts[0]).toMatchObject({ type: "user", id: messageID, text: "Fix the parser" });
    expect(output.text).toBe("done");
    expect(waited.text).toBe("done");
    expect(waited).not.toHaveProperty("parts");
    expect(waited).not.toHaveProperty("turns");
  });

  it("shows a queued prompt as such on its own turn", async () => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID, "first");
    const messageID = fake.enqueueTurn(sessionID, "and then this");

    const output = await status({ sessionID, messageID });

    expect(output.parts).toMatchObject([
      { type: "user", id: messageID, text: "and then this", queued: true },
    ]);
    expect(output.turns?.map((turn) => turn.preview)).toEqual(["first"]);
  });

  it("clips a long queued prompt", async () => {
    const sessionID = fake.addSession(workspace);
    fake.enqueueTurn(sessionID, "p".repeat(MAX_USER_PART_CHARS + 1));

    const [part] = userParts(await status({ sessionID }));

    expect(part).toMatchObject({ clipped: true, queued: true });
    expect(part?.text).toHaveLength(MAX_USER_PART_CHARS + 1);
  });

  it("adds a steered prompt to the end of the turn it joined", async () => {
    const sessionID = fake.addSession(workspace);
    const first = fake.beginTurn(sessionID, "first");
    fake.reply(sessionID, { text: "before steering" });
    const steered = fake.beginTurn(sessionID, "also this");
    fake.reply(sessionID, { text: "after steering" });
    fake.finishTurn(sessionID);

    const output = await status({ sessionID, messageID: first });
    const followUp = await status({ sessionID, messageID: steered });

    expect(userParts(output).map((part) => part.id)).toEqual([first, steered]);
    expect(output.parts.at(-1)).toMatchObject({ id: steered });
    expect(output.text).toBe("before steering");
    expect(userParts(followUp).map((part) => part.id)).toEqual([steered]);
  });

  it("outlines every delivered turn with a clean preview and its state", async () => {
    const sessionID = fake.addSession(workspace);
    const first = fake.beginTurn(sessionID, "## Fix **the** parser\nwith care");
    fake.finishTurn(sessionID, "failed", "boom");
    const second = fake.beginTurn(sessionID, "- try `again`");
    fake.askPermission(sessionID, permission);

    const output = await status({ sessionID });

    expect(output.turns).toMatchObject([
      { messageID: first, preview: "Fix the parser", state: "failed" },
      { messageID: second, preview: "try again", state: "needs_input" },
    ]);
    expect(output).not.toHaveProperty("omittedTurnCount");
  });

  it("outlines only the newest turns and counts the rest", async () => {
    const sessionID = fake.addSession(workspace);
    for (let index = 0; index < MAX_TURN_OUTLINES + 3; index++) {
      fake.beginTurn(sessionID, `task ${index}`);
      fake.finishTurn(sessionID);
    }

    const output = await status({ sessionID });

    expect(output.turns).toHaveLength(MAX_TURN_OUTLINES);
    expect(output.turns?.[0]?.preview).toBe("task 3");
    expect(output.omittedTurnCount).toBe(3);
  });

  it("outlines nothing for a session without a delivered prompt", async () => {
    const sessionID = fake.addSession(workspace);

    await expect(status({ sessionID })).resolves.not.toHaveProperty("turns");
  });
});

/** An assistant step carrying `fields`, as OpenCode records retries and errors. */
function step(sessionID: string, fields: Partial<RawTurnMessage>): string {
  const id = fake.reply(sessionID, { text: "" });
  amendments.set(id, fields);
  return id;
}

const retryIn = (delayMs: number, fields: Partial<RetryView> = {}): RetryView => ({
  attempt: 1,
  at: Date.now() + delayMs,
  message: "Rate limit exceeded",
  type: "rate_limit",
  status: 429,
  ...fields,
});

describe("a turn retrying its provider", () => {
  function retrying(retry: RetryView) {
    const turn = runningTurn();
    step(turn.sessionID, { retry });
    // Still executing: it waits out the retry's delay.
    fake.setActive(turn.sessionID, true);
    return turn;
  }

  it("says so, with the retry and its error", async () => {
    const retry = retryIn(5_000);
    const turn = retrying(retry);

    const output = await status(turn);

    expect(output).toMatchObject({
      state: "retrying",
      retry,
      error: "Rate limit exceeded",
      errorStatus: 429,
      turns: [{ messageID: turn.messageID, state: "retrying" }],
    });
    expect(output).not.toHaveProperty("completedAt");
    expect((await status(turn)).version).toBe(output.version);
  });

  it("needs input first", async () => {
    const turn = retrying(retryIn(5_000));
    fake.askPermission(turn.sessionID, permission);

    const output = await status(turn);

    expect(output.state).toBe("needs_input");
    expect(output).not.toHaveProperty("retry");
  });

  it.each([
    ["completed", { completedAt: 1 }],
    ["followed by a newer step", {}],
  ])("is over once the step is %s", async (label, fields) => {
    const turn = runningTurn();
    step(turn.sessionID, { retry: retryIn(5_000), ...fields });
    if (label !== "completed") fake.reply(turn.sessionID, { text: "through" });

    await expect(status(turn)).resolves.toMatchObject({ state: "running", error: null });
  });

  it("wakes a long poll when the retry is scheduled", async () => {
    const turn = runningTurn();
    const first = await status(turn);

    const { value, elapsedMs } = await ringDuring(
      () => status({ ...turn, afterVersion: first.version, waitMs: 2000 }),
      () => {
        step(turn.sessionID, { retry: retryIn(5_000) });
        fake.emit("session.retry.scheduled", turn.sessionID);
      },
    );

    expect(value).toMatchObject({ state: "retrying", unchanged: false });
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it.each([
    ["a long delay", () => retryIn(STALLED_RETRY_WAIT_MS + 30_000)],
    ["repeated attempts", () => retryIn(1_000, { attempt: STALLED_RETRY_ATTEMPTS })],
    ["refused credentials", () => retryIn(1_000, { status: 401 })],
    ["refused payment", () => retryIn(1_000, { status: 402 })],
    ["a forbidden request", () => retryIn(1_000, { status: 403 })],
  ])("ends a wait at once on %s", async (_label, make) => {
    const retry = make();
    const turn = retrying(retry);

    const { value, elapsedMs } = await timed(run(waitForTurn({ ...turn, timeoutSeconds: 5 })));

    expect(value).toMatchObject({
      state: "retrying",
      retry,
      error: retry.message,
      errorStatus: retry.status,
      timedOut: false,
    });
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it.each([
    ["a short retry", false],
    ["a stalled retry already seen", true],
  ])("keeps waiting through %s", async (_label, seen) => {
    const retry = retryIn(1_000, seen ? { status: 401 } : {});
    const turn = retrying(retry);

    const output = await run(
      waitForTurn({ ...turn, timeoutSeconds: 1, ...(seen ? { afterRetryAt: retry.at } : {}) }),
    );

    expect(output).toMatchObject({ state: "retrying", timedOut: true });
  });

  it("wakes a wait again on a later stalled retry", async () => {
    const seen = retryIn(1_000, { attempt: STALLED_RETRY_ATTEMPTS });
    const turn = retrying(seen);

    const { value } = await ringDuring(
      () => run(waitForTurn({ ...turn, timeoutSeconds: 10, afterRetryAt: seen.at })),
      () => {
        step(turn.sessionID, { retry: { ...seen, at: seen.at + 1, attempt: seen.attempt + 1 } });
        fake.emit("session.retry.scheduled", turn.sessionID);
      },
    );

    expect(value).toMatchObject({ state: "retrying", timedOut: false });
    expect(value.retry?.at).toBe(seen.at + 1);
  });
});

describe("a turn that stopped without an end marker", () => {
  const failure = { error: "Quota exceeded", errorStatus: 429 };

  function stopped(fields: Partial<RawTurnMessage>) {
    const turn = runningTurn();
    step(turn.sessionID, fields);
    fake.setActive(turn.sessionID, false);
    return turn;
  }

  it("is failed, with the step's error and time", async () => {
    const completedAt = Date.now() + 60_000;
    const turn = stopped({ ...failure, completedAt });

    const output = await status(turn);
    const waited = await run(waitForTurn({ ...turn, timeoutSeconds: 5 }));

    const expected = { state: "failed", error: "Quota exceeded", errorStatus: 429 };
    expect(output).toMatchObject({ ...expected, turns: [{ state: "failed" }] });
    expect(output.completedAt).toBe(completedAt);
    expect(waited).toMatchObject({ ...expected, timedOut: false });
  });

  it.each([
    ["a step that finished in error", { finish: "error" }],
    ["a failed compaction", { type: "compaction", compactionStatus: "failed" as const }],
  ])("is failed after %s", async (_label, fields) => {
    await expect(status(stopped(fields))).resolves.toMatchObject({ state: "failed" });
  });

  it("is running while the session is still executing", async () => {
    const turn = runningTurn();
    step(turn.sessionID, failure);

    await expect(status(turn)).resolves.toMatchObject({ state: "running", error: null });
  });

  it("is running once another execution has started", async () => {
    const turn = stopped(failure);
    fake.startExecution(turn.sessionID);
    fake.setActive(turn.sessionID, false);

    await expect(status(turn)).resolves.toMatchObject({ state: "running" });
  });

  it("is running without an error", async () => {
    await expect(status(stopped({}))).resolves.toMatchObject({ state: "running" });
  });

  it("has nothing left to cancel", async () => {
    const turn = stopped(failure);

    const output = await run(cancelTurn(turn));

    expect(output).toMatchObject({ outcome: "already_completed", state: "failed" });
    expect(fake.interrupts).toEqual([]);
  });

  it("reports the status of a failure that did record its end", async () => {
    const turn = runningTurn();
    step(turn.sessionID, failure);
    fake.finishTurn(turn.sessionID, "failed");

    await expect(status(turn)).resolves.toMatchObject({
      state: "failed",
      error: "Quota exceeded",
      errorStatus: 429,
    });
  });
});

describe("the byte budget of prompts, notices, retries and the outline", () => {
  it.each([MIN_RESULT_BYTES, 8_000, 32_000])("fits %i bytes", async (maxBytes) => {
    const sessionID = fake.addSession(workspace);
    for (let index = 0; index < MAX_TURN_OUTLINES + 1; index++) {
      fake.beginTurn(sessionID, `task ${index} ${"word ".repeat(100)}`);
      fake.finishTurn(sessionID);
    }
    const messageID = fake.beginTurn(sessionID, "漢".repeat(MAX_USER_PART_CHARS));
    step(sessionID, {
      type: "compaction",
      parts: [{ type: "notice", id: "msg_notice", level: "error", text: "n".repeat(2_000) }],
    });
    step(sessionID, { retry: retryIn(5_000, { message: "漢".repeat(2_000) }) });
    for (let index = 0; index < 20; index++) fake.enqueueTurn(sessionID, "q".repeat(8_000));

    const output = await status({ sessionID, maxBytes });

    expect(jsonBytes(output)).toBeLessThanOrEqual(maxBytes);
    expect(StatusDetailOutputSchema.safeParse(output).success).toBe(true);
    expect(output).toMatchObject({ messageID, state: "retrying", truncated: true });
    const listed = output.turns?.length ?? 0;
    expect(listed + (output.omittedTurnCount ?? 0)).toBe(MAX_TURN_OUTLINES + 2);
    expect(output.turns?.at(-1)?.messageID ?? messageID).toBe(messageID);
  });
});

describe("session titles", () => {
  it.each([
    ["## \nFix bug", "Fix bug"],
    ["```ts\n---\n![](a.png)\nFix bug", "Fix bug"],
    ["> - ![logo](a.png) see [the docs](https://x.y/a_(b))", "logo see the docs"],
    ["[[nested](a)](b)", "nested"],
    ["``- # quoted``", "quoted"],
    ["**Fix** *the* bug", "Fix the bug"],
    ["Fix __init__.py", "Fix __init__.py"],
    ["src/**/*.ts", "src/**/*.ts"],
    ["foo__bar__baz", "foo__bar__baz"],
    ["2024. was a year", "2024. was a year"],
    ["Delete *.log and tmp* files", "Delete *.log and tmp* files"],
    ["Fix `**__init__** now`", "Fix **__init__** now"],
  ])("cleans %j once and for all", (raw, expected) => {
    expect(cleanSessionTitle(raw)).toBe(expected);
    expect(cleanSessionTitle(expected)).toBe(expected);
  });

  it("is empty when no line says anything", () => {
    expect(cleanSessionTitle("## \n```\n> \n---")).toBe("");
  });

  it("never leaves a lone surrogate, however it cuts", () => {
    for (let maxChars = 2; maxChars <= 12; maxChars++) {
      const title = cleanSessionTitle("😀".repeat(20), maxChars);

      expect(title.isWellFormed()).toBe(true);
      expect(title.length).toBeLessThanOrEqual(maxChars);
      expect(cleanSessionTitle(title, maxChars)).toBe(title);
    }
    expect(cleanSessionTitle(`${"a".repeat(319)}😀`, 400).isWellFormed()).toBe(true);
  });

  it.each([
    ["open brackets", "[".repeat(50_000)],
    ["open emphasis", " *a".repeat(30_000)],
    ["open images", "![".repeat(30_000)],
    ["open links", "[a](".repeat(20_000)],
    ["backticks", "`a".repeat(30_000)],
    ["nested links", `${"[".repeat(20_000)}a${"](u)".repeat(20_000)}`],
    ["empty headings", "## \n".repeat(20_000)],
  ])("reads adversarial %s without backtracking over them", async (_label, raw) => {
    const { elapsedMs } = await timed(Promise.resolve().then(() => cleanSessionTitle(raw)));

    expect(elapsedMs).toBeLessThan(100);
  });
});

describe("a session OpenCode stopped during a provider retry", () => {
  function crashed() {
    const turn = runningTurn();
    const retry = retryIn(5_000);
    step(turn.sessionID, { retry });
    fake.setActive(turn.sessionID, false);
    return { turn, retry };
  }

  it("is failed, saying what the provider said", async () => {
    const { turn, retry } = crashed();

    const output = await status(turn);

    expect(output).toMatchObject({
      state: "failed",
      error: retry.message,
      errorStatus: 429,
      turns: [{ state: "failed" }],
    });
    expect(output).not.toHaveProperty("retry");
    expect(output.completedAt).toBeDefined();
  });

  it("ends a wait at once and leaves nothing to cancel", async () => {
    const { turn, retry } = crashed();

    const { value, elapsedMs } = await timed(run(waitForTurn({ ...turn, timeoutSeconds: 5 })));
    const cancelled = await run(cancelTurn(turn));

    expect(value).toMatchObject({ state: "failed", error: retry.message, timedOut: false });
    expect(elapsedMs).toBeLessThan(1_000);
    expect(cancelled).toMatchObject({ outcome: "already_completed", state: "failed" });
    expect(fake.interrupts).toEqual([]);
  });

  it("is not failed once another execution has started", async () => {
    const { turn } = crashed();
    fake.startExecution(turn.sessionID);
    fake.setActive(turn.sessionID, false);

    await expect(status(turn)).resolves.not.toMatchObject({ state: "failed" });
  });

  it("fails a follow-up left waiting, which stays queued", async () => {
    const { turn } = crashed();
    const messageID = fake.enqueueTurn(turn.sessionID, "next");

    const output = await status({ sessionID: turn.sessionID, messageID });

    expect(output).toMatchObject({ state: "failed", queued: true, errorStatus: 429 });
  });
});

describe("a follow-up queued behind a retrying turn", () => {
  function behind(retry: RetryView) {
    const running = runningTurn();
    step(running.sessionID, { retry });
    const messageID = fake.enqueueTurn(running.sessionID, "next");
    return { sessionID: running.sessionID, messageID };
  }

  it("is retrying with it, and wakes a wait on a stalled retry", async () => {
    const retry = retryIn(1_000, { attempt: STALLED_RETRY_ATTEMPTS });
    const turn = behind(retry);

    const output = await status(turn);
    const { value, elapsedMs } = await timed(run(waitForTurn({ ...turn, timeoutSeconds: 5 })));

    expect(output).toMatchObject({ state: "retrying", queued: true, retry });
    expect(value).toMatchObject({ state: "retrying", queued: true, retry, timedOut: false });
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it("needs input first", async () => {
    const turn = behind(retryIn(1_000));
    fake.askPermission(turn.sessionID, permission);

    await expect(status(turn)).resolves.toMatchObject({ state: "needs_input", queued: true });
  });
});

describe("what waits behind a turn named by messageID", () => {
  it("is shown after its replies", async () => {
    const turn = runningTurn();
    fake.reply(turn.sessionID, { text: "working" });
    const queued = fake.enqueueTurn(turn.sessionID, "next");

    const output = await status(turn);

    expect(output).toMatchObject({ messageID: turn.messageID, queued: false, state: "running" });
    expect(output.parts.at(-1)).toMatchObject({ type: "user", id: queued, queued: true });
  });

  it("is not added to a turn that has ended", async () => {
    const turn = runningTurn();
    fake.finishTurn(turn.sessionID, "failed", "boom");
    fake.enqueueTurn(turn.sessionID, "next");

    const output = await status(turn);

    expect(output.parts.map((part) => part.id)).toEqual([turn.messageID]);
  });
});

describe("the outline read from an earlier turn", () => {
  function later(fields: Partial<RawTurnMessage>) {
    const earlier = runningTurn();
    fake.finishTurn(earlier.sessionID);
    fake.beginTurn(earlier.sessionID, "later");
    step(earlier.sessionID, fields);
    return earlier;
  }

  it.each([
    ["on an error", () => ({ error: "Quota exceeded" })],
    ["during a retry", () => ({ retry: retryIn(5_000) })],
  ])("says the latest turn failed when it stopped %s", async (_label, fields) => {
    const earlier = later(fields());
    fake.setActive(earlier.sessionID, false);

    const output = await status(earlier);

    expect(output).toMatchObject({ state: "succeeded", error: null });
    expect(output.turns?.map((turn) => turn.state)).toEqual(["succeeded", "failed"]);
  });

  it("says the latest turn is retrying while the session is executing", async () => {
    const earlier = later({ retry: retryIn(5_000) });

    const output = await status(earlier);

    expect(output.turns?.map((turn) => turn.state)).toEqual(["succeeded", "retrying"]);
  });
});

describe("a session list showing a retry", () => {
  /** Lists every session in `state`, which the fake cannot tell by itself. */
  function listedAs(state: () => "running" | "retrying"): void {
    const { listSessions } = fake;
    Object.assign(fake, {
      listSessions: (...args: Parameters<typeof listSessions>) =>
        listSessions(...args).pipe(
          Effect.map((sessions) => sessions.map((session) => ({ ...session, state: state() }))),
        ),
    });
  }

  it.each(["session.step.started", "session.step.ended"])(
    "is read again on %s, in a long poll and in a watch",
    async (type) => {
      let state: "running" | "retrying" = "retrying";
      listedAs(() => state);
      const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a" });
      const polled = await list("conv_a");
      const watching = await watch("conv_a", {});

      const calls: (() => Promise<{ readonly unchanged: boolean }>)[] = [
        () => list("conv_a", { afterVersion: polled.version, waitMs: 3_000 }),
        () => watch("conv_a", { afterListVersion: watching.listVersion, waitMs: 3_000 }),
      ];
      for (const call of calls) {
        state = "retrying";
        await list("conv_a");
        const { value, elapsedMs } = await ringDuring(call, () => {
          state = "running";
          fake.emit(type, sessionID);
        });

        expect(value).toMatchObject({ unchanged: false, sessions: [{ state: "running" }] });
        expect(elapsedMs).toBeLessThan(1_500);
      }
    },
  );

  it("ignores the steps of a session that is not retrying", async () => {
    const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a" });
    const first = await list("conv_a");
    fake.listRequests.length = 0;

    await ringDuring(
      () => list("conv_a", { afterVersion: first.version, waitMs: 300 }),
      () => fake.emit("session.step.started", sessionID),
    );

    // The first read, the one after subscribing and the last look before the heartbeat.
    expect(fake.listRequests).toHaveLength(3);
  });
});

describe("the byte budget of follow-up prompts", () => {
  it("drops the oldest of them before any text or file", () => {
    const followUp = (index: number) =>
      userPart(`msg_next_${index}`, `${index} ${"q".repeat(600)}`, index, true);
    const answer = "a".repeat(400);
    const input: StatusDetailOutput = {
      mode: "detail",
      sessionID: "ses_1",
      messageID: "msg_1",
      title: "Follow-ups",
      version: "v1",
      unchanged: false,
      state: "running",
      queued: false,
      directory: "/work/repo",
      startedAt: 1,
      updatedAt: 2,
      parts: [
        userPart("msg_1", "the task", 1),
        { type: "text", id: "text:1", text: answer },
        ...Array.from({ length: 20 }, (_, index) => followUp(index)),
      ],
      tools: [],
      text: answer,
      diffs: Array.from({ length: 5 }, (_, index) => ({ ...diff, file: `src/${index}.ts` })),
      diffFailed: false,
      pendingPermissions: [],
      pendingForms: [],
      tokens: TOKENS,
      cost: COST,
      error: null,
      truncated: false,
    };

    const output = Effect.runSync(truncateStatusPayload(input, MIN_RESULT_BYTES));

    expect(jsonBytes(output)).toBeLessThanOrEqual(MIN_RESULT_BYTES);
    expect(output.text).toBe(answer);
    expect(output.diffs).toHaveLength(5);
    const prompts = output.parts.flatMap((part) => (part.type === "user" ? [part.id] : []));
    expect(prompts.length).toBeGreaterThan(1);
    expect(prompts).toEqual([
      "msg_1",
      ...Array.from(
        { length: prompts.length - 1 },
        (_, i) => `msg_next_${21 - prompts.length + i}`,
      ),
    ]);
  });

  it("cuts an oversized retry type instead of failing", () => {
    const base = {
      sessionID: "ses_1",
      messageID: "msg_1",
      directory: "/work/repo",
      tools: [],
      diffs: [],
      text: "",
      error: null,
      pendingPermissions: [],
      pendingForms: [],
      truncated: false,
      retry: retryIn(1_000, { type: "x".repeat(50_000) }),
    };

    const output = Effect.runSync(truncateStatusPayload(base, MIN_RESULT_BYTES));

    expect(jsonBytes(output)).toBeLessThanOrEqual(MIN_RESULT_BYTES);
    expect(output.retry.type.length).toBeLessThan(200);
  });
});
