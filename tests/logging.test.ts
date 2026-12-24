// SPDX-License-Identifier: MPL-2.0
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Cause, Effect, Layer } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenCodeServiceError, UpstreamProtocolError } from "../src/server/errors.js";
import { openCodeGatewayLayer } from "../src/server/gateway.js";
import { waitForTurn } from "../src/server/handlers.js";
import { logEvent, makeLoggingLayer, parseLogLevel } from "../src/server/logging.js";
import { createMcpServer, type OpenCodeMcpServer } from "../src/server/mcp.js";
import {
  CONVERSATION_META_KEY,
  LOG_LEVEL_ENV_KEY,
  ROOT_CONVERSATION_META_KEY,
} from "../src/shared/constants.js";
import { OpenCodeGateway } from "../src/shared/contracts.js";
import { FakeGateway } from "./fake-gateway.js";

const CANARY = "s3cr3t-canary";

let root: string;
let workspace: string;
/** Everything written to stderr through the logger. */
let stderr: string[];
let stdout: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ag-opencode-log-")));
  workspace = join(root, `repo-${CANARY}`);
  await mkdir(workspace);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  stderr = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    stderr.push(args.join(" "));
  });
  stdout = vi.spyOn(console, "log");
});

afterEach(() => {
  expect(stdout).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Every line must be one JSON object. */
const logged = (): Record<string, unknown>[] => stderr.map((line) => JSON.parse(line));

const loggedEvents = (event: string) => logged().filter((line) => line["event"] === event);

const ANY = {
  ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
  durationMs: expect.any(Number),
};

/** How an ID is written: its field's prefix and a digest of all of it. */
const hashed = (prefix: string, id: string) =>
  `${prefix}_${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;

/** An MCP client on a server that logs at `level`. */
async function connect(fake: FakeGateway, level?: string) {
  if (level !== undefined) vi.stubEnv(LOG_LEVEL_ENV_KEY, level);
  const mcp: OpenCodeMcpServer = createMcpServer(Layer.succeed(OpenCodeGateway, fake));
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await mcp.server.connect(serverSide);
  await client.connect(clientSide);
  return {
    client,
    call: (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args }),
    close: async () => {
      await client.close();
      await mcp.dispose();
    },
  };
}

const runAt = <A, E>(level: string, effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.provide(effect, makeLoggingLayer(level)));

describe("parseLogLevel", () => {
  it.each([
    [undefined, "Info"],
    ["", "Info"],
    ["error", "Error"],
    ["warn", "Warn"],
    ["info", "Info"],
    ["debug", "Debug"],
    ["none", "None"],
    ["  DeBuG\n", "Debug"],
  ])("reads %j as %s", (raw, level) => {
    expect(parseLogLevel(raw)).toEqual({ level, invalid: false });
  });

  it.each(["bogus", "constructor", "__proto__", "toString", "warning"])(
    "rejects %s without repeating it",
    (raw) => {
      expect(parseLogLevel(raw)).toEqual({ level: "Info", invalid: true });
    },
  );
});

describe("logger", () => {
  it.each([
    ["error", ["error"]],
    ["warn", ["warn", "error"]],
    ["info", ["info", "warn", "error"]],
    ["debug", ["debug", "info", "warn", "error"]],
    ["none", []],
  ])("writes from level %s up", async (level, expected) => {
    await runAt(
      level,
      Effect.forEach(["Debug", "Info", "Warn", "Error"] as const, (severity) =>
        logEvent(severity, "server.ready"),
      ),
    );

    expect(logged().map((line) => line["level"])).toEqual(expected);
  });

  it("writes neither a message it does not know nor any cause", async () => {
    await runAt(
      "debug",
      Effect.logError("secret_canary", Cause.fail(new Error("secret_cause"))).pipe(
        Effect.andThen(Effect.log("server.ready", "secret_extra")),
      ),
    );

    expect(logged()).toEqual([
      { ts: ANY.ts, level: "error", event: "unrecognized" },
      { ts: ANY.ts, level: "info", event: "unrecognized" },
    ]);
    expect(stderr.join()).not.toContain("secret");
  });

  it("drops unlisted fields and values of the wrong shape", async () => {
    await runAt(
      "info",
      logEvent("Info", "tool.completed", {
        tool: CANARY,
        sessionID: `ses_${CANARY} token`,
        messageID: "msg_ok1",
        errorTag: `Tag ${CANARY}`,
        durationMs: -1,
        omittedFormCount: 1.5,
        timedOut: CANARY,
        version: `1.0 ${CANARY}`,
      }).pipe(Effect.annotateLogs({ prompt: CANARY, title: CANARY })),
    );

    expect(logged()).toEqual([
      {
        ts: ANY.ts,
        level: "info",
        event: "tool.completed",
        messageID: hashed("msg", "msg_ok1"),
      },
    ]);
  });
});

describe("server logging", () => {
  let fake: FakeGateway;

  beforeEach(() => {
    fake = new FakeGateway();
  });

  it.each(["bogus-value", "constructor"])(
    "warns once about the level %s and still logs",
    async (value) => {
      const server = await connect(fake, value);
      await server.call("status", { sessionID: "ses_missing" });
      await server.close();

      expect(logged()).toEqual([
        { ts: ANY.ts, level: "warn", event: "log.invalid_level" },
        {
          ...ANY,
          level: "warn",
          event: "tool.failed",
          tool: "status",
          errorTag: "SessionNotFoundError",
        },
      ]);
      expect(stderr.join()).not.toContain(value);
    },
  );

  it("never writes what a caller, a session or a failure says, even at debug", async () => {
    const server = await connect(fake, "debug");
    const sessionID = fake.addSession(workspace, { title: CANARY, rootConversationID: "conv_a" });
    const messageID = fake.beginTurn(sessionID, CANARY);
    fake.reply(sessionID, { text: CANARY });

    await server.call("start", {
      prompt: CANARY,
      directory: workspace,
      model: `${CANARY}/${CANARY}`,
    });
    await server.call("start", { prompt: CANARY, directory: join(workspace, CANARY) });
    await server.call("status", { sessionID, messageID });
    await server.call("status", { conversationID: "conv_a", watch: true, sessionID });
    await server.call("status", { sessionID: `ses ${CANARY}` });
    await server.call("status", { sessionID, toolID: CANARY });
    fake.promptError = new OpenCodeServiceError({
      message: CANARY,
      cause: new Error(CANARY, { cause: new Error(CANARY) }),
    });
    await server.call("start", { prompt: CANARY, directory: workspace, sessionID });
    const defect = new Error(CANARY, { cause: new Error(CANARY) });
    defect.name = `Bad ${CANARY}`;
    vi.spyOn(fake, "getSession").mockReturnValue(Effect.die(defect));
    await server.call("wait", { sessionID });
    await server.close();

    expect(logged().map((line) => line["event"])).toEqual(
      expect.arrayContaining(["tool.completed", "tool.failed", "tool.defect"]),
    );
    expect(stderr.join("\n")).not.toContain(CANARY);
  });

  it("reports a finished call with its identifiers", async () => {
    const server = await connect(fake);

    const result = await server.call("start", { prompt: "go", directory: workspace });
    await server.close();

    expect(logged()).toEqual([
      {
        ...ANY,
        level: "info",
        event: "tool.completed",
        tool: "start",
        hasConversationMeta: false,
        sessionID: hashed("ses", (result.structuredContent as { sessionID: string }).sessionID),
        messageID: hashed("msg", (result.structuredContent as { messageID: string }).messageID),
        state: "running",
      },
    ]);
  });

  it.each([ROOT_CONVERSATION_META_KEY, CONVERSATION_META_KEY])(
    "says the host named a conversation in %s",
    async (key) => {
      const server = await connect(fake);

      await server.client.callTool({
        name: "start",
        arguments: { prompt: "go", directory: workspace },
        _meta: { [key]: "conv_a" },
      });
      await server.close();

      expect(logged()).toEqual([expect.objectContaining({ hasConversationMeta: true })]);
    },
  );

  it("never writes a caller's own ID, and still matches the lines about one turn", async () => {
    const server = await connect(fake);
    const clientTurnID = "msg_SecretCustomerToken99";

    const started = await server.call("start", {
      prompt: "go",
      directory: workspace,
      clientTurnID,
    });
    const { sessionID } = started.structuredContent as { sessionID: string };
    await server.call("cancel", { sessionID, messageID: clientTurnID });
    await server.close();

    expect(stderr.join("\n")).not.toContain("SecretCustomerToken99");
    expect(loggedEvents("tool.completed").map((line) => line["messageID"])).toEqual([
      hashed("msg", clientTurnID),
      hashed("msg", clientTurnID),
    ]);
  });

  it.each(["msg_review-1", "msg_fork_notice_1"])(
    "logs the digest of the message ID %s",
    async (messageID) => {
      await runAt("info", logEvent("Info", "tool.completed", { messageID }));

      expect(logged()).toEqual([expect.objectContaining({ messageID: hashed("msg", messageID) })]);
      expect(stderr.join()).not.toContain(messageID);
    },
  );

  it.each([
    "msg_a1:call_1",
    "msg_29f:toolu_01Ab-C",
    "call_1",
    "msg_abc:functions.bash:0",
    "msg_abc:call|1",
  ])("logs the digest of the tool ID %s", async (toolID) => {
    await runAt("info", logEvent("Info", "tool.completed", { toolID }));

    expect(logged()).toEqual([expect.objectContaining({ toolID: hashed("tool", toolID) })]);
    expect(stderr.join()).not.toContain(toolID);
  });

  it.each([
    `msg_a1:${CANARY} token`,
    `msg_a1:call_1\n${CANARY}`,
    `msg_a1:call_1\t${CANARY}`,
    `msg_a1:call_1\u007f${CANARY}`,
    `token ${CANARY}`,
    `msg_${"a".repeat(65)}:call_1`,
    `msg_a1:${"c".repeat(129)}`,
    "msg_a1:",
  ])("drops the unsafe tool ID %j", async (toolID) => {
    await runAt("info", logEvent("Info", "tool.completed", { toolID }));

    expect(logged()).toEqual([{ ts: ANY.ts, level: "info", event: "tool.completed" }]);
  });

  it("writes no part of an ID, its prefix included", async () => {
    await runAt(
      "info",
      logEvent("Info", "tool.completed", { sessionID: "secretcustomer_1", toolID: "acme_2" }),
    );

    expect(logged()).toEqual([
      {
        ts: ANY.ts,
        level: "info",
        event: "tool.completed",
        sessionID: hashed("ses", "secretcustomer_1"),
        toolID: hashed("tool", "acme_2"),
      },
    ]);
  });

  it("warns about a finished call that could not report the changed files", async () => {
    const server = await connect(fake);
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    fake.finishTurn(sessionID);
    fake.diffError = new UpstreamProtocolError({ operation: "session.diff", message: "busy" });

    await server.call("wait", { sessionID, messageID });
    await server.close();

    expect(logged()).toEqual([
      expect.objectContaining({
        level: "warn",
        event: "tool.completed",
        tool: "wait",
        diffFailed: true,
        timedOut: false,
      }),
    ]);
  });

  it("reports a defect by its name alone", async () => {
    const server = await connect(fake);
    vi.spyOn(fake, "getSession").mockReturnValue(Effect.die(new TypeError(CANARY)));

    await server.call("status", { sessionID: "ses_1" });
    await server.close();

    expect(logged()).toEqual([
      { ...ANY, level: "error", event: "tool.defect", tool: "status", errorName: "TypeError" },
    ]);
  });

  it("reports a cancelled call as interrupted", async () => {
    const server = await connect(fake);
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    fake.hangMessages = true;
    const controller = new AbortController();

    const pending = server.client.callTool({ name: "wait", arguments: { sessionID } }, undefined, {
      signal: controller.signal,
    });
    await vi.waitUntil(() => fake.messageRequests.length > 0);
    controller.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitUntil(() => stderr.length > 0);
    await server.close();

    expect(logged()).toEqual([{ ...ANY, level: "info", event: "tool.interrupted", tool: "wait" }]);
  });

  it("warns about a result that did not fit the envelope", async () => {
    const server = await connect(fake);
    for (let index = 0; index < 20; index++) {
      fake.addSession(workspace, { title: "T".repeat(100_000), rootConversationID: "conv_a" });
    }

    await server.call("status", { conversationID: "conv_a" });
    await server.close();

    expect(logged()).toEqual([
      {
        ...ANY,
        level: "warn",
        event: "tool.completed",
        tool: "status",
        mode: "list",
        scoped: true,
        hasConversationMeta: false,
        errorTag: "ResultTooLarge",
      },
    ]);
  });

  it("says nothing at info about routine reads, unchanged watches included", async () => {
    const server = await connect(fake, "info");
    const sessionID = fake.addSession(workspace, { rootConversationID: "conv_a" });
    const messageID = fake.beginTurn(sessionID);
    const input = { conversationID: "conv_a", watch: true, sessionID, messageID };
    const first = (await server.call("status", input)).structuredContent as Record<string, string>;

    const second = await server.call("status", {
      ...input,
      waitMs: 80,
      afterListVersion: first["listVersion"],
      afterVersion: first["detailVersion"],
    });
    await server.call("status", { sessionID });
    await server.close();

    expect(second.structuredContent).toMatchObject({ unchanged: true });
    expect(stderr).toEqual([]);
  });

  it("warns once about an event stream that keeps dropping", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.1);
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    vi.spyOn(fake, "subscribeEvents").mockReturnValue(
      Effect.fail(new OpenCodeServiceError({ message: "connection reset" })),
    );

    await runAt(
      "debug",
      waitForTurn({ sessionID, messageID, timeoutSeconds: 1 }).pipe(
        Effect.provideService(OpenCodeGateway, fake),
      ),
    );

    const drops = loggedEvents("events.dropped").map((line) => line["level"]);
    expect(drops.length).toBeGreaterThan(2);
    expect(drops).toEqual(["warn", ...drops.slice(1).map(() => "debug")]);
  });

  it("warns with hashed sessionID and errorTag when archiving a new session fails", async () => {
    fake.archiveError = new OpenCodeServiceError({ message: CANARY });
    const server = await connect(fake, "debug");

    const started = await server.call("start", { prompt: CANARY, directory: workspace });
    await server.close();

    const { sessionID } = started.structuredContent as { sessionID: string };
    expect(loggedEvents("session.archive_failed")).toEqual([
      {
        ts: ANY.ts,
        level: "warn",
        event: "session.archive_failed",
        sessionID: hashed("ses", sessionID),
        errorTag: "OpenCodeServiceError",
      },
    ]);
    expect(stderr.join("\n")).not.toContain(CANARY);
  });
});

describe("gateway logging", () => {
  it("warns once when session scanning hits the page cap and resets after a complete scan", async () => {
    let total = 1_050;
    const stub = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://stub");
      response.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/info") {
        response.end(JSON.stringify({ version: "2.6.6", pid: process.pid }));
        return;
      }
      if (url.pathname === "/api/session/active") {
        response.end(JSON.stringify({ data: {} }));
        return;
      }
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const count = Math.max(0, Math.min(limit, total - start));
      const data = Array.from({ length: count }, (_, index) => ({
        id: `ses_${start + index}`,
        projectID: "prj",
        title: CANARY,
        location: { directory: workspace },
        metadata: {},
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: 1, updated: 2 },
      }));
      const next = start + count < total ? String(start + count) : undefined;
      response.end(JSON.stringify({ data, cursor: next === undefined ? {} : { next } }));
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const registration = join(root, "service-trunc.json");
    const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    await writeFile(registration, JSON.stringify({ url, pid: process.pid, version: "2.6.6" }));
    const layer = openCodeGatewayLayer({
      file: registration,
      command: [process.execPath, "-e", "process.exit(1)"],
    }).pipe(Layer.provideMerge(makeLoggingLayer("debug")));
    const gateway = await Effect.runPromise(Effect.provide(OpenCodeGateway, layer));

    await Effect.runPromise(gateway.listSessions(20, "conv_a"));
    await Effect.runPromise(gateway.listSessions(20, "conv_a"));
    total = 10;
    await Effect.runPromise(gateway.listSessions(20, "conv_a"));
    total = 1_050;
    await Effect.runPromise(gateway.listSessions(20, "conv_a"));
    stub.closeAllConnections();
    stub.close();

    expect(loggedEvents("session.scan_truncated").map((line) => line["level"])).toEqual([
      "warn",
      "debug",
      "warn",
    ]);
    expect(stderr.join("\n")).not.toContain(CANARY);
  });
  it("reports the first failed connection, the recovery and a missing directory", async () => {
    const stub = createServer((request, response) => {
      const info = request.url === "/api/info";
      response.writeHead(info ? 200 : 404, { "content-type": "application/json" });
      response.end(
        JSON.stringify(
          info
            ? { version: "2.6.6", pid: process.pid }
            : { _tag: "LocationNotFoundError", directory: workspace, message: CANARY },
        ),
      );
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const registration = join(root, "service.json");
    const layer = openCodeGatewayLayer({
      file: registration,
      command: [process.execPath, "-e", "process.exit(1)"],
    }).pipe(Layer.provideMerge(makeLoggingLayer("debug")));
    // Built with the logger in its context, then used without it.
    const gateway = await Effect.runPromise(Effect.provide(OpenCodeGateway, layer));

    for (let attempt = 0; attempt < 2; attempt++) {
      await Effect.runPromise(Effect.flip(gateway.getSession("ses_1")));
    }
    const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    await writeFile(registration, JSON.stringify({ url, pid: process.pid, version: "2.6.6" }));
    await Effect.runPromise(gateway.listPermissions("ses_1"));
    await Effect.runPromise(gateway.listPermissions("ses_1"));
    stub.closeAllConnections();
    stub.close();

    expect(logged().map(({ ts: _ts, ...line }) => line)).toEqual([
      { level: "warn", event: "service.connect_failed", errorTag: "OpenCodeServiceError" },
      { level: "debug", event: "service.connect_failed", errorTag: "OpenCodeServiceError" },
      { level: "info", event: "service.connected" },
      {
        level: "warn",
        event: "location.not_found",
        sessionID: hashed("ses", "ses_1"),
        operation: "permission.list",
      },
      {
        level: "debug",
        event: "location.not_found",
        sessionID: hashed("ses", "ses_1"),
        operation: "permission.list",
      },
    ]);
    expect(stderr.join()).not.toContain(CANARY);
  }, 30_000);
});

describe("server process", () => {
  // Runs the sources as they are: Node strips the types, and this maps `.js` imports to them.
  const resolveSources = `data:text/javascript,${encodeURIComponent(`
    import { registerHooks } from "node:module";
    registerHooks({
      resolve(specifier, context, next) {
        const source = specifier.startsWith(".") && specifier.endsWith(".js") &&
          !context.parentURL.includes("/node_modules/");
        return next(source ? specifier.slice(0, -3) + ".ts" : specifier, context);
      },
    });
  `)}`;
  const entry = join(import.meta.dirname, "..", "src", "server", "index.ts");

  function start(): ChildProcessWithoutNullStreams {
    return spawn(process.execPath, ["--import", resolveSources, entry], {
      env: { ...process.env, [LOG_LEVEL_ENV_KEY]: "debug" },
    });
  }

  /** Initializes, calls a tool that needs no OpenCode service, and closes stdin. */
  async function converse(child: ChildProcessWithoutNullStreams) {
    const answers = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const request = async (id: number, method: string, params: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return JSON.parse(String((await answers.next()).value)) as Record<string, unknown>;
    };
    await request(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "0.0.0" },
    });
    const answer = await request(2, "tools/call", { name: "status", arguments: {} });
    const exit = once(child, "exit");
    child.stdin.end();
    const [code] = await exit;
    return { answer, code };
  }

  it("logs its start and stop to stderr only", async () => {
    const child = start();
    const errors = text(child.stderr);

    const { code } = await converse(child);
    const lines = (await errors)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(code).toBe(0);
    expect(lines.map((line) => line["event"])).toEqual([
      "server.ready",
      "tool.completed",
      "server.stopping",
    ]);
    expect(lines[0]).toMatchObject({ version: "0.0.0-dev", node: process.version });
    expect(lines[2]).toMatchObject({ signal: "stdin_eof" });
  });

  it("answers and exits cleanly when stderr is closed", async () => {
    const child = start();
    child.stderr.destroy();

    const { answer, code } = await converse(child);

    expect(answer).toHaveProperty("result.structuredContent.scoped", false);
    expect(code).toBe(0);
  });
});
