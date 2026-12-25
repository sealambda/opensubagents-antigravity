// SPDX-License-Identifier: MPL-2.0
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Effect, Layer } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openCodeGatewayLayer } from "../src/server/gateway.js";
import { getStatus, startTurn, waitForTurn } from "../src/server/handlers.js";
import { createMcpServer, type OpenCodeMcpServer } from "../src/server/mcp.js";
import {
  APP_MIME_TYPE,
  APP_URI,
  CONVERSATION_META_KEY,
  MANAGED_BY_KEY,
  MANAGED_BY_VALUE,
  MAX_CALL_TOOL_RESULT_BYTES,
  MAX_RETRY_TYPE_CHARS,
  MAX_SESSION_ERROR_CHARS,
  MAX_TOOL_SUMMARY_CHARS,
  MAX_USER_PART_CHARS,
  PANE_URI,
  ROOT_CONVERSATION_META_KEY,
  ROOT_CONVERSATION_METADATA_KEY,
} from "../src/shared/constants.js";
import { OpenCodeGateway, type OpenCodeGatewayApi } from "../src/shared/contracts.js";
import { FakeGateway } from "./fake-gateway.js";

const MIB = 1_048_576;

let root: string;
let workspace: string;
let appHtml: string;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ag-opencode-mcp-")));
  workspace = join(root, "repo");
  await mkdir(join(workspace, "packages", "app"), { recursive: true });
  await writeFile(join(workspace, "packages", "app", "main.ts"), "export {};\n");
  appHtml = join(root, "app.html");
  await writeFile(appHtml, "<!doctype html><title>card</title>");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("MCP server", () => {
  let fake: FakeGateway;
  let mcp: OpenCodeMcpServer;
  let client: Client;

  beforeEach(async () => {
    fake = new FakeGateway();
    mcp = createMcpServer(Layer.succeed(OpenCodeGateway, fake), appHtml);
    client = new Client({ name: "test", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await mcp.server.connect(serverSide);
    await client.connect(clientSide);
  });

  afterEach(async () => {
    await client.close();
    await mcp.dispose();
  });

  /** Calls a tool and checks the envelope budget every result must respect. */
  async function call(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) {
    const result = CallToolResultSchema.parse(
      await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }),
    );
    const size = Buffer.byteLength(JSON.stringify(result), "utf8");
    expect(size).toBeLessThanOrEqual(MAX_CALL_TOOL_RESULT_BYTES);
    expect(size).toBeLessThan(MIB);
    const summary = result.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n");
    return { ...result, summary };
  }

  it("offers exactly four tools, none of them app-only", async () => {
    const { tools } = await client.listTools();

    expect(tools.map((listed) => listed.name).sort()).toEqual([
      "cancel",
      "start",
      "status",
      "wait",
    ]);
    for (const listed of tools) {
      const ui = listed._meta?.["ui"] as { visibility?: string[] } | undefined;
      expect(ui?.visibility).toBeUndefined();
    }
  });

  it("serves separate card and side-pane resources with surface-specific host metadata", async () => {
    const cardMeta = {
      ui: { permissions: { clipboardWrite: {} }, prefersBorder: true },
      "com.google.antigravity/ui": { scrollable: false },
    };
    const paneMeta = {
      ui: { permissions: { clipboardWrite: {} }, prefersBorder: false },
    };

    const { resources } = await client.listResources();
    const card = await client.readResource({ uri: APP_URI });
    const pane = await client.readResource({ uri: PANE_URI });

    expect(resources).toMatchObject([
      { uri: APP_URI, _meta: cardMeta },
      { uri: PANE_URI, _meta: paneMeta },
    ]);
    expect(card.contents).toEqual([
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: "<!doctype html><title>card</title>",
        _meta: cardMeta,
      },
    ]);
    expect(pane.contents).toEqual([
      {
        uri: PANE_URI,
        mimeType: APP_MIME_TYPE,
        text: "<!doctype html><title>card</title>",
        _meta: paneMeta,
      },
    ]);
  });

  it("scopes tools to the conversation in _meta, whatever the arguments claim", async () => {
    const inConversation = (id: string) => ({ [ROOT_CONVERSATION_META_KEY]: id });
    const started = await call(
      "start",
      { prompt: "do it", directory: workspace },
      inConversation("  conv_a  "),
    );
    const sessionID = started.structuredContent?.["sessionID"];
    expect(started.structuredContent).toMatchObject({ conversationID: "conv_a" });

    const own = await call("status", {}, inConversation("conv_a"));
    const spoofed = await call("status", { conversationID: "conv_a" }, inConversation("conv_b"));
    const echoed = await call("status", { conversationID: "conv_a", watch: true });
    const unscoped = await call("status", {}, inConversation("   "));

    expect(own.structuredContent).toMatchObject({ sessions: [{ sessionID }] });
    expect(spoofed.structuredContent).toMatchObject({ scoped: true, sessions: [] });
    expect(echoed.structuredContent).toMatchObject({ sessions: [{ sessionID }] });
    expect(unscoped.structuredContent).toMatchObject({ scoped: false, sessions: [] });
    expect(unscoped.summary).toContain("scoped: false");
  });

  it("falls back to the host's conversation, below the root and the view's echo", async () => {
    const root = (id: string) => ({ [ROOT_CONVERSATION_META_KEY]: id });
    const own = (id: string) => ({ [CONVERSATION_META_KEY]: id });
    const startIn = async (meta: Record<string, unknown>) =>
      (await call("start", { prompt: "do it", directory: workspace }, meta)).structuredContent?.[
        "sessionID"
      ];
    const chat = await startIn(root("conv_chat"));
    // A start that carries only the host's conversation is stamped with it, and root beats it.
    const nested = await startIn(own("  conv_nested  "));
    const rooted = await startIn({ ...root("conv_rooted"), ...own("conv_nested") });
    const listed = async (args: Record<string, unknown>, meta: Record<string, unknown>) =>
      (await call("status", args, meta)).structuredContent;
    const only = (sessionID: unknown) => ({ scoped: true, sessions: [{ sessionID }] });

    // A manual `+` launch.
    expect(await listed({}, own("conv_nested"))).toMatchObject(only(nested));
    expect(await listed({ watch: true }, own("conv_nested"))).toMatchObject(only(nested));
    // The view's echo of the root chat, from inside a subagent.
    expect(await listed({ conversationID: "conv_chat" }, own("conv_nested"))).toMatchObject(
      only(chat),
    );
    // The host's root, over an echo.
    expect(
      await listed(
        { conversationID: "conv_chat" },
        { ...root("conv_rooted"), ...own("conv_nested") },
      ),
    ).toMatchObject(only(rooted));
    for (const meta of [{}, own("   "), { ...root(" "), ...own("") }]) {
      for (const args of [{}, { conversationID: "  " }]) {
        expect(await listed(args, meta)).toMatchObject({ scoped: false, sessions: [] });
      }
    }
  });

  it("returns a full tool call without repeating it to the model", async () => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    const output = "SECRET ".repeat(10_000);
    fake.reply(sessionID, {
      text: "",
      tools: [{ id: "call_1", name: "bash", status: "completed", summary: "ls", output }],
    });

    const result = await call("status", { sessionID, toolID: "call_1" });
    const unknown = await call("status", { sessionID, toolID: "call_2" });

    expect(result.structuredContent).toMatchObject({ mode: "tool", tool: { output } });
    expect(result.summary).toBe(
      "Tool bash (call_1) [completed]: full output attached in structuredContent.",
    );
    expect(unknown.isError).toBe(true);
    expect(unknown.summary).toContain("UnknownToolError");
  });

  it.each([
    [
      "clipped to the budget",
      { output: "o".repeat(20_000) },
      "output clipped to fit response budget; pass a larger maxBytes (up to 900000) or inspect in OpenCode.",
    ],
    [
      "truncated upstream",
      { output: "short", upstreamTruncated: true },
      "output was truncated upstream by OpenCode (exceeded tool output limit).",
    ],
    [
      "both",
      { output: "o".repeat(20_000), upstreamTruncated: true },
      "truncated upstream by OpenCode and clipped to fit response budget.",
    ],
  ])("never calls a tool output full when it is %s", async (_label, fields, notice) => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    fake.reply(sessionID, {
      text: "",
      tools: [{ id: "call_1", name: "bash", status: "completed", summary: "ls", ...fields }],
    });

    const result = await call("status", { sessionID, toolID: "call_1", maxBytes: 4_096 });

    expect(result.summary).toBe(`Tool bash (call_1) [completed]: ${notice}`);
  });

  it("tells the model that an unconfirmed interrupt is only a request", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    fake.onInterrupt = () => {};

    const result = await call("cancel", { sessionID, messageID });

    expect(result.structuredContent).toMatchObject({
      outcome: "interrupt_requested",
      state: "running",
    });
    expect(result.summary).toContain("has not recorded that the turn stopped");
  }, 10_000);

  it("counts the tool calls a result had to drop", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    const tools = Array.from({ length: 1_000 }, (_, index) => ({
      id: `call_${index}`,
      name: "bash",
      status: "completed" as const,
      summary: "s".repeat(500),
    }));
    fake.reply(sessionID, { text: "done", tools });
    fake.finishTurn(sessionID);

    for (const result of [
      await call("status", { sessionID, messageID, maxBytes: 16_384 }),
      await call("wait", { sessionID, messageID }),
    ]) {
      const kept = ((result.structuredContent?.["tools"] ?? []) as unknown[]).length;
      expect(kept).toBeLessThan(1_000);
      expect(result.structuredContent).toMatchObject({ omittedToolCount: 1_000 - kept });
      expect(result.summary).toContain(`1000 tool call(s) (${1_000 - kept} omitted)`);
    }
  });

  it("stops a turn only under the token status gave for it", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    const turn = { sessionID, messageID };

    const read = await call("status", { ...turn, maxBytes: 4_096 });
    const waited = await call("wait", { ...turn, timeoutSeconds: 1 });
    const stale = await call("cancel", { ...turn, expectedTurnToken: "of-another-prompt" });
    const stopped = await call("cancel", {
      ...turn,
      expectedTurnToken: read.structuredContent?.["turnToken"],
    });
    const { tools } = await client.listTools();

    expect(read.structuredContent).toHaveProperty("turnToken");
    expect(waited.structuredContent).not.toHaveProperty("turnToken");
    expect(stale.structuredContent).toMatchObject({ outcome: "stale_turn" });
    expect(stopped.structuredContent).toMatchObject({ outcome: "interrupted" });
    expect(tools.find(({ name }) => name === "cancel")?.description).toContain("expectedTurnToken");
  });

  it("says how many pending requests did not fit", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    for (let index = 0; index < 300; index++) {
      fake.askPermission(sessionID, { id: `perm_${index}`, action: "bash", resource: "make" });
    }

    const result = await call("status", { sessionID, messageID, maxBytes: 4_096 });

    expect(result.summary).toMatch(/\d+ more permission request\(s\) omitted from text summary\./);
  });

  it("keeps every pending request in a summary that huge text would overflow", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: `${"prose ".repeat(5_000)}LAST WORDS` });
    const huge = "r".repeat(30_000);
    fake.askPermission(sessionID, { id: "perm_1", action: "bash", resource: huge });
    fake.askPermission(sessionID, { id: "perm_2", action: "bash", resource: "make deploy" });
    fake.askForm(sessionID, { id: "frm_1", title: "Questions", description: "Which database?" });

    for (const name of ["status", "wait"]) {
      const { summary } = await call(name, { sessionID, messageID });

      expect(summary.length).toBeLessThanOrEqual(MAX_TOOL_SUMMARY_CHARS);
      expect(summary).toContain("Needs permission: bash make deploy");
      expect(summary).toContain("Needs an answer: Questions — Which database?");
      expect(summary).toContain("LAST WORDS");
      expect(summary).not.toContain("omitted from text summary");
    }
  });

  it("counts the requests the text summary has no room for, of each kind", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "p".repeat(40_000) });
    const long = "r".repeat(500);
    for (let index = 0; index < 100; index++) {
      fake.askPermission(sessionID, { id: `perm_${index}`, action: "bash", resource: long });
      fake.askForm(sessionID, { id: `frm_${index}`, title: long });
    }

    for (const name of ["status", "wait"]) {
      const { summary, structuredContent } = await call(name, { sessionID, messageID });
      const lines = summary.split("\n");
      const shown = (start: string) => lines.filter((line) => line.startsWith(start)).length;
      const omitted = (what: string) =>
        Number(new RegExp(`(\\d+) more ${what} omitted from text summary`).exec(summary)?.[1]);

      expect(summary.length).toBeLessThanOrEqual(MAX_TOOL_SUMMARY_CHARS);
      expect(structuredContent).not.toHaveProperty("omittedPermissionCount");
      expect(shown("Needs permission:")).toBeGreaterThan(0);
      expect(shown("Needs an answer:")).toBeGreaterThan(0);
      expect(shown("Needs permission:") + omitted("permission request\\(s\\)")).toBe(100);
      expect(shown("Needs an answer:") + omitted("question\\(s\\)")).toBe(100);
    }
  });

  it.each(["failed", "succeeded"] as const)(
    "says that a repeated clientTurnID already %s",
    async (outcome) => {
      const args = { prompt: "do it", directory: workspace, clientTurnID: "msg_done" };
      const first = await call("start", args);
      expect(first.summary).toContain("Started turn msg_done");
      const sessionID = String(first.structuredContent?.["sessionID"]);
      fake.finishTurn(sessionID, outcome);

      const again = await call("start", args);

      expect(again.structuredContent).toMatchObject({ state: outcome });
      expect(again.summary).toBe(
        `Turn msg_done in session ${sessionID} has already ended (${outcome}). Call status({ sessionID: "${sessionID}", messageID: "msg_done" }) to inspect it.`,
      );
    },
  );

  it.each(["failed", "interrupted"] as const)(
    "says that a repeated clientTurnID is still queued after the session %s",
    async (outcome) => {
      const sessionID = fake.addSession(workspace);
      fake.queuePrompts = true;
      const args = { prompt: "do it", directory: workspace, sessionID, clientTurnID: "msg_parked" };
      await call("start", args);
      fake.finishTurn(sessionID, outcome);

      const again = await call("start", args);

      expect(again.structuredContent).toMatchObject({ state: outcome, queued: true });
      expect(again.summary).toBe(
        `Turn msg_parked in session ${sessionID} is still queued and has not run (session ${outcome}). Call cancel before resending.`,
      );
    },
  );

  it("says that a turn started behind another is queued, on a retry too", async () => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    fake.queuePrompts = true;
    const args = { prompt: "next", directory: workspace, sessionID, clientTurnID: "msg_next" };

    for (const attempt of [await call("start", args), await call("start", args)]) {
      expect(attempt.structuredContent).toMatchObject({ state: "running", queued: true });
      expect(attempt.summary).toBe(
        `Turn msg_next in session ${sessionID} is queued behind an earlier turn in ${workspace}. Call wait with this messageID.`,
      );
    }
  });

  it("does not call a new prompt behind a blocked turn a reused one", async () => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    fake.askPermission(sessionID, { id: "perm_1", action: "bash", resource: "make" });
    fake.queuePrompts = true;

    const started = await call("start", {
      prompt: "next",
      directory: workspace,
      sessionID,
      clientTurnID: "msg_next",
    });

    expect(started.structuredContent).toMatchObject({ state: "needs_input" });
    expect(started.summary).toBe(
      `Turn msg_next in session ${sessionID} is waiting for user input (needs_input) in ${workspace}. Call wait or status for pending requests.`,
    );
  });

  it("drops or counts whole requests when the byte budget leaves the summary little room", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "漢".repeat(500_000) });
    // A control character is escaped to six bytes, so whole requests outgrow what is left of 950 kB.
    const resources = Array.from(
      { length: 39 },
      (_, index) => `${"漢\u0001".repeat(185)} #${index}`,
    );
    for (const [index, resource] of resources.entries()) {
      fake.askPermission(sessionID, { id: `perm_${index}`, action: "bash", resource });
    }

    const result = await call("status", { sessionID, messageID, maxBytes: 900_000 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty("omittedPermissionCount");
    const lines = result.summary.split("\n");
    const whole = resources.filter((resource) =>
      lines.includes(`Needs permission: bash ${resource}`),
    ).length;
    const omitted = Number(
      /(\d+) more permission request\(s\) omitted from text summary\./.exec(result.summary)?.[1] ??
        0,
    );
    expect(omitted).toBeGreaterThan(0);
    expect(whole + omitted).toBe(39);
    expect(lines.filter((line) => line.startsWith("Needs permission:"))).toHaveLength(whole);
  });

  it("tells the model about a queued turn blocked on a form", async () => {
    const sessionID = fake.addSession(workspace);
    fake.beginTurn(sessionID);
    const messageID = fake.enqueueTurn(sessionID);
    fake.askForm(sessionID, { id: "frm_1", title: "Questions", description: "Which database?" });

    for (const name of ["status", "wait"]) {
      const result = await call(name, { sessionID, messageID });
      expect(result.summary).toContain("needs_input");
      expect(result.summary).toContain("Queued behind an earlier turn.");
      expect(result.summary).toContain("Which database?");
    }
  });

  it("tells the model that a parked turn has not run", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.enqueueTurn(sessionID);
    fake.finishTurn(sessionID, "failed", "no credentials");

    // Without a `messageID` too: the summary is then the only place a CLI caller reads it from.
    for (const [name, args] of [
      ["status", { sessionID, messageID }],
      ["status", { sessionID }],
      ["wait", { sessionID, messageID }],
      ["wait", { sessionID }],
    ] as const) {
      const result = await call(name, args);
      expect(result.summary).toContain(
        `Still queued and not run: the session stopped first. Call cancel({ sessionID: "${sessionID}", messageID: "${messageID}" }) to remove it.`,
      );
      expect(result.summary).toContain("no credentials");
      expect(result.summary).not.toContain("Queued behind an earlier turn.");
    }
  });

  it("runs a turn through start, status, wait and cancel", async () => {
    const started = await call("start", { prompt: "do it", directory: workspace });
    const turn = {
      sessionID: String(started.structuredContent?.["sessionID"]),
      messageID: String(started.structuredContent?.["messageID"]),
    };
    expect((await call("status", turn)).structuredContent).toMatchObject({ state: "running" });

    const asking = fake.reply(turn.sessionID, { text: "working" });
    fake.askPermission(turn.sessionID, {
      id: "perm_1",
      action: "bash",
      resource: "make deploy",
      message: "Deploys to production",
      sourceMessageID: asking,
    });
    const waited = await call("wait", turn);
    expect(waited.structuredContent).toMatchObject({ state: "needs_input", timedOut: false });
    expect(waited.summary).toContain("Deploys to production");
    expect((await call("status", turn)).summary).toContain("Deploys to production");

    const cancelled = await call("cancel", turn);
    expect(cancelled.structuredContent).toMatchObject({ outcome: "interrupted" });
    expect((await call("status", {})).structuredContent).toMatchObject({ mode: "list" });
  });

  it("stays under the envelope cap with megabytes of diffs and errors", async () => {
    const sessionID = fake.addSession(workspace);
    const messageID = fake.beginTurn(sessionID);
    fake.reply(sessionID, { text: "\u0000".repeat(500_000) });
    fake.setDiffs(
      sessionID,
      Array.from({ length: 7_000 }, (_, index) => ({
        file: `src/generated/${"nested/".repeat(8)}file-${index}.ts`,
        status: "modified",
        additions: 1,
        deletions: 1,
        patch: "+".repeat(300),
      })),
    );
    fake.finishTurn(sessionID, "failed", "E".repeat(2_000_000));

    for (const name of ["status", "wait"]) {
      const result = await call(name, { sessionID, messageID });
      expect(result.isError).toBeFalsy();
      expect(result.summary).toContain("more files");
      expect(result.summary.split("\n").length).toBeLessThan(200);
      expect(result.structuredContent).toMatchObject({ state: "failed", truncated: true });
    }
    const widest = await call("status", { sessionID, messageID, maxBytes: 900_000 });
    expect(widest.isError).toBeFalsy();
  });

  it.each([
    ["start", { prompt: "x", directory: `/${"d".repeat(2_000_000)}` }],
    ["status", { sessionID: "ses_missing".padEnd(2_000_000, "x") }],
    ["wait", { sessionID: "ses_missing".padEnd(2_000_000, "x") }],
    ["cancel", { sessionID: "ses_missing".padEnd(2_000_000, "x"), messageID: "msg_1" }],
  ])("bounds a huge %s error", async (name, args) => {
    const result = await call(name, args);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
  });

  it("replaces a result that cannot be bounded with a short error", async () => {
    for (let index = 0; index < 20; index++) {
      fake.addSession(workspace, { title: "T".repeat(100_000), rootConversationID: "conv_a" });
    }

    const result = await call("status", { conversationID: "conv_a" });

    expect(result.isError).toBe(true);
    expect(result.summary).toContain("ResultTooLarge");
  });

  it("disposes more than once without failing", async () => {
    await mcp.dispose();

    await expect(mcp.dispose()).resolves.toBeUndefined();
  });
});

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: unknown;
}

/** The slice of the OpenCode HTTP API the gateway uses, serving the data each test sets. */
class StubOpenCode {
  readonly requests: SeenRequest[] = [];
  readonly events = new Set<ServerResponse>();
  sessions: Record<string, unknown>[] = [];
  messages: Record<string, unknown>[] = [];
  inbox: Record<string, Record<string, unknown>[]> = {};
  diffs: Record<string, unknown>[] = [];
  /** The project root of each directory that is not in the shared workspace. */
  projects: Record<string, string> = {};
  /** Answers a sub-resource of a session, such as `diff`, with this instead of its data. */
  errors: Record<string, { status: number; body?: unknown; raw?: string }> = {};
  active: Record<string, unknown> = {};
  /** Answers every API call but discovery with this status. */
  failure: number | undefined;
  /** How many of the next API calls are refused as after a password change. */
  unauthorized = 0;
  permissions: Record<string, Record<string, unknown>[]> = {};
  forms: Record<string, Record<string, unknown>[]> = {};
  private readonly server: Server;
  /** Sessions the API was asked to create, which it serves by ID from then on. */
  private readonly created = new Map<unknown, Record<string, unknown>>();

  constructor() {
    this.server = createServer((request, response) => {
      void text(request).then((raw) => {
        const url = new URL(request.url ?? "/", "http://stub");
        const seen = {
          method: request.method ?? "GET",
          path: url.pathname,
          query: url.searchParams,
          body: raw === "" ? undefined : (JSON.parse(raw) as unknown),
        };
        this.requests.push(seen);
        this.answer(seen, response);
      });
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  publish(event: Record<string, unknown>): void {
    for (const stream of this.events) stream.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  private answer(seen: SeenRequest, response: ServerResponse): void {
    if (seen.path === "/api/event" && this.unauthorized === 0) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      this.events.add(response);
      response.on("close", () => this.events.delete(response));
      response.write(`data: ${JSON.stringify({ type: "server.connected", data: {} })}\n\n`);
      return;
    }
    const { status = 200, body, raw } = this.route(seen);
    const payload = raw ?? (body === undefined ? undefined : JSON.stringify(body));
    if (payload === undefined) {
      response.writeHead(status === 200 ? 204 : status);
      response.end();
    } else {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(payload);
    }
  }

  private route({ method, path, query, body }: SeenRequest): {
    status?: number;
    body?: unknown;
    raw?: string;
  } {
    const [, , resource, id, sub, item] = path.split("/");
    if (resource === "info") return { body: { version: "2.6.6", pid: process.pid } };
    if (this.failure) return { status: this.failure, body: { message: "stub failure" } };
    if (this.unauthorized > 0) {
      this.unauthorized -= 1;
      return { status: 401, body: { _tag: "UnauthorizedError", message: "bad password" } };
    }
    if (resource === "location") {
      const directory = query.get("location[directory]") ?? workspace;
      const root = this.projects[directory] ?? workspace;
      const project = { id: "prj", directory: root, canonical: root };
      return { body: { directory, project } };
    }
    if (id === "active") return { body: { data: this.active } };
    if (id === undefined && method === "GET") {
      const start = Number(query.get("cursor") ?? 0);
      const end = start + Number(query.get("limit"));
      return { body: { data: this.sessions.slice(start, end), cursor: { next: String(end) } } };
    }
    if (id === undefined) {
      const info = { ...sessionInfo("ses_new"), ...(body as object) };
      this.created.set(info.id, info);
      return { body: { data: info } };
    }
    if (sub === undefined) {
      const found = this.sessions.find((session) => session["id"] === id) ?? this.created.get(id);
      const missing = { _tag: "SessionNotFoundError", sessionID: id, message: "not found" };
      return found ? { body: { data: found } } : { status: 404, body: missing };
    }
    const error = this.errors[sub];
    if (error) return error;
    if (sub === "prompt") {
      // Like the server, which answers with the ID, the text and the metadata it was given.
      const { id: promptID = "msg_new", text, metadata } = body as Record<string, unknown>;
      if (!this.messages.some((message) => message["id"] === promptID)) {
        this.messages.push({ id: promptID, type: "user", time: { created: 1 }, text, metadata });
      }
      return { body: { data: { id: promptID, payload: { text, metadata } } } };
    }
    if (sub === "inbox" && item !== undefined) {
      this.inbox[id] = (this.inbox[id] ?? []).filter((queued) => queued["id"] !== item);
      return {};
    }
    const answers: Record<string, unknown> = {
      message: { data: this.messages, cursor: {} },
      inbox: { data: this.inbox[id] ?? [] },
      permission: { data: this.permissions[id] ?? [] },
      form: { data: this.forms[id] ?? [] },
      diff: { data: this.diffs },
      interrupt: { interrupted: true },
    };
    return sub in answers ? { body: answers[sub] } : { status: 404 };
  }
}

function sessionInfo(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectID: "prj",
    title: `Title ${id}`,
    location: { directory: join(workspace, "packages", "app") },
    metadata: { [MANAGED_BY_KEY]: MANAGED_BY_VALUE },
    cost: 0.5,
    tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
    time: { created: 1, updated: 2 },
    ...overrides,
  };
}

const userMessage = (id: string) => ({ id, type: "user", time: { created: 10 }, text: "go" });

/** Names a model, so that starting a session does not look up the default one. */
const newTurn = () => ({ prompt: "go", directory: workspace, model: "p/m" });

/** Fails with a clear timeout instead of hanging the run. */
const waitForCondition = (condition: () => boolean, timeoutMs: number) =>
  vi.waitUntil(condition, { timeout: timeoutMs, interval: 10 });

describe("OpenCodeGatewayLive", () => {
  let stub: StubOpenCode;
  let layer: Layer.Layer<OpenCodeGateway>;

  beforeEach(async () => {
    stub = new StubOpenCode();
    const registration = join(root, "service.json");
    const url = await stub.listen();
    await writeFile(registration, JSON.stringify({ url, pid: process.pid, version: "2.6.6" }));
    // Should discovery ever fail, this fails the test instead of starting a real service.
    layer = openCodeGatewayLayer({
      file: registration,
      command: [process.execPath, "-e", "process.exit(1)"],
    });
  });

  afterEach(async () => {
    await stub.close();
  });

  const run = <A, E>(effect: Effect.Effect<A, E, OpenCodeGateway>): Promise<A> =>
    Effect.runPromise(Effect.provide(effect, layer));

  const use = <A, E>(body: (gateway: OpenCodeGatewayApi) => Effect.Effect<A, E>): Promise<A> =>
    run(Effect.flatMap(OpenCodeGateway, body));

  it("maps message content, permissions and the inbox", async () => {
    stub.messages = [
      userMessage("msg_1"),
      {
        id: "msg_2",
        type: "assistant",
        time: { created: 11 },
        content: [
          { type: "reasoning", text: "hidden" },
          { type: "text", text: "first" },
          {
            type: "tool",
            id: "call_1",
            name: "bash",
            time: { created: 12, completed: 13 },
            state: {
              status: "completed",
              input: { command: "ls" },
              content: [{ type: "text", text: "o".repeat(9_000) }],
            },
          },
          { type: "text", text: "second" },
        ],
      },
    ];
    stub.permissions["ses_1"] = [
      {
        id: "perm_1",
        sessionID: "ses_1",
        action: "bash",
        resources: ["a", "b"],
        message: "Allow?",
        source: { type: "tool", messageID: "msg_2", id: "call_1" },
      },
    ];
    stub.inbox["ses_1"] = [
      {
        id: "msg_3",
        type: "user",
        time: { created: 14 },
        payload: { text: "next", metadata: { sentAt: 13 } },
      },
    ];

    const [messages, permissions, inbox] = await use((gateway) =>
      Effect.all([
        gateway.listMessages("ses_1"),
        gateway.listPermissions("ses_1"),
        gateway.listInbox("ses_1"),
      ]),
    );

    expect(messages[1]).toMatchObject({ text: "first\n\nsecond", outputTruncated: true });
    expect(messages[1]?.tools).toMatchObject([
      { id: "msg_2:call_1", name: "bash", summary: "ls", clipped: true },
    ]);
    expect(messages[1]?.tools[0]?.output).toHaveLength(8_001);
    expect(messages[1]?.parts).toMatchObject([
      { type: "text", id: "text:msg_2:1", text: "first" },
      { type: "tool", id: "msg_2:call_1", tool: { name: "bash" } },
      { type: "text", id: "text:msg_2:3", text: "second" },
    ]);
    const full = await use((gateway) =>
      gateway.listMessages("ses_1", workspace, { fullToolIO: true }),
    );
    expect(full[1]?.tools[0]?.output).toHaveLength(9_000);
    expect(full[1]?.tools[0]?.clipped).toBeUndefined();
    expect(full[1]).not.toHaveProperty("outputTruncated");
    expect(permissions).toEqual([
      {
        id: "perm_1",
        action: "bash",
        resource: "a, b",
        message: "Allow?",
        sourceMessageID: "msg_2",
      },
    ]);
    expect(messages[0]).toMatchObject({ promptText: "go" });
    expect(inbox).toEqual([
      { id: "msg_3", type: "user", createdAt: 14, sentAt: 13, promptText: "next" },
    ]);

    await use((gateway) => gateway.cancelInbox("ses_1", "msg_3"));
    expect(stub.requests.at(-1)).toMatchObject({
      method: "DELETE",
      path: "/api/session/ses_1/inbox/msg_3",
    });
  });

  it("sends and reads the ownership metadata", async () => {
    stub.sessions = [sessionInfo("ses_1"), sessionInfo("ses_2", { metadata: {} })];
    const metadata = { [MANAGED_BY_KEY]: MANAGED_BY_VALUE };

    const [managed, unmanaged] = await use((gateway) =>
      Effect.all([gateway.getSession("ses_1"), gateway.getSession("ses_2")]),
    );
    await use((gateway) =>
      gateway.createSession({
        directory: workspace,
        agent: "general",
        model: { providerID: "p", id: "m" },
        title: "t",
        permissions: [],
        metadata,
      }),
    );

    expect(managed.managedBy).toBe(MANAGED_BY_VALUE);
    expect(unmanaged.managedBy).toBeUndefined();
    expect(stub.requests.at(-1)?.body).toMatchObject({ metadata });
  });

  const inConversation = (id: string, overrides: Record<string, unknown> = {}) =>
    sessionInfo(id, {
      metadata: {
        [MANAGED_BY_KEY]: MANAGED_BY_VALUE,
        [ROOT_CONVERSATION_METADATA_KEY]: "conv_a",
      },
      ...overrides,
    });

  it("lists the conversation's sessions past the others, with their live state", async () => {
    const own = Array.from({ length: 130 }, (_, index) =>
      sessionInfo(`ses_own_${index}`, { metadata: {} }),
    );
    stub.sessions = [
      ...own,
      sessionInfo("ses_elsewhere"),
      inConversation("ses_asking", { outcome: "succeeded", time: { created: 1, updated: 9 } }),
      inConversation("ses_form", { outcome: "succeeded", time: { created: 1, updated: 8 } }),
      inConversation("ses_running", {
        outcome: "failed",
        time: { created: 1, updated: 2, busy: 7 },
      }),
      inConversation("ses_done", { outcome: "failed", time: { created: 1, updated: 2, idle: 6 } }),
      inConversation("ses_idle", { time: { created: 1, updated: 2, idle: 5 } }),
      inConversation("ses_fresh", { time: { created: 1, updated: 4 } }),
    ];
    stub.active = { ses_asking: { type: "running" }, ses_running: { type: "running" } };
    stub.permissions["ses_asking"] = [{ id: "perm_1", action: "bash", resources: ["x"] }];
    stub.forms["ses_form"] = [{ id: "frm_1", title: "Questions", fields: [] }];
    stub.inbox["ses_fresh"] = [{ id: "msg_1", type: "user", time: { created: 1 } }];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(
      sessions.map(({ sessionID, state, activityAt }) => [sessionID, state, activityAt]),
    ).toEqual([
      ["ses_asking", "needs_input", 9],
      ["ses_form", "needs_input", 8],
      ["ses_running", "running", 7],
      ["ses_done", "failed", 6],
      ["ses_idle", "succeeded", 5],
      ["ses_fresh", "running", 1],
    ]);
    await expect(use((gateway) => gateway.listSessions(20, "conv_b"))).resolves.toEqual([]);
  });

  it("lists a finished session with a queued prompt as running, above the completed cap", async () => {
    stub.sessions = [
      ...Array.from({ length: 25 }, (_, index) =>
        inConversation(`ses_done_${index}`, {
          outcome: "succeeded",
          time: { created: 1, updated: 200, idle: 100 + index },
        }),
      ),
      inConversation("ses_followup", {
        outcome: "succeeded",
        time: { created: 1, updated: 3, busy: 1, idle: 2 },
      }),
    ];
    stub.inbox["ses_followup"] = [{ id: "msg_1", type: "user", time: { created: 3 } }];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions.find((session) => session.sessionID === "ses_followup")?.state).toBe("running");
    expect(sessions).toHaveLength(21);
  });

  it.each([
    ["just ended", () => Date.now(), "running"],
    ["ended long ago", () => 6, "failed"],
  ])(
    "lists a prompt behind a same-millisecond failure that %s as %s",
    async (_label, at, state) => {
      const ended = at();
      stub.sessions = [
        inConversation("ses_tied", {
          outcome: "failed",
          time: { created: 1, updated: 2, busy: ended, idle: ended },
        }),
      ];
      stub.inbox["ses_tied"] = [{ id: "msg_1", type: "user", time: { created: 5 } }];

      await expect(use((gateway) => gateway.listSessions(20, "conv_a"))).resolves.toMatchObject([
        { sessionID: "ses_tied", state },
      ]);
    },
  );

  it("orders a resumed session by its newest queued prompt, not by its earlier turn", async () => {
    stub.sessions = [
      inConversation("ses_active", { time: { created: 1, updated: 2, busy: 10 } }),
      inConversation("ses_resumed", {
        outcome: "succeeded",
        time: { created: 1, updated: 3, busy: 4, idle: 5 },
      }),
    ];
    stub.active = { ses_active: { type: "running" } };
    stub.inbox["ses_resumed"] = [
      { id: "msg_2", type: "user", time: { created: 20 } },
      { id: "msg_1", type: "user", time: { created: 15 } },
      { id: "msg_3", type: "synthetic", time: { created: 30 } },
    ];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([
      { sessionID: "ses_resumed", state: "running", activityAt: 20 },
      { sessionID: "ses_active", state: "running", activityAt: 10 },
    ]);
  });

  it("orders running and blocked sessions by their newer queued prompt", async () => {
    const busySince = (id: string, busy: number) =>
      inConversation(id, { time: { created: 1, updated: 2, busy } });
    stub.sessions = [
      busySince("ses_active", 10),
      busySince("ses_running", 3),
      busySince("ses_permission", 4),
      busySince("ses_form", 5),
    ];
    stub.active = Object.fromEntries(
      stub.sessions.map((session) => [session["id"], { type: "running" }]),
    );
    stub.permissions["ses_permission"] = [{ id: "perm_1", action: "bash", resources: ["x"] }];
    stub.forms["ses_form"] = [{ id: "frm_1", title: "Questions", fields: [] }];
    stub.inbox["ses_running"] = [{ id: "msg_1", type: "user", time: { created: 30 } }];
    stub.inbox["ses_permission"] = [{ id: "msg_2", type: "user", time: { created: 20 } }];
    stub.inbox["ses_form"] = [{ id: "msg_3", type: "user", time: { created: 25 } }];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(
      sessions.map(({ sessionID, state, activityAt }) => [sessionID, state, activityAt]),
    ).toEqual([
      ["ses_running", "running", 30],
      ["ses_form", "needs_input", 25],
      ["ses_permission", "needs_input", 20],
      ["ses_active", "running", 10],
    ]);
  });

  it("dates a session that was never busy by its queued prompt, and by no other item", async () => {
    stub.sessions = [inConversation("ses_queued"), inConversation("ses_other")];
    stub.inbox["ses_queued"] = [{ id: "msg_1", type: "user", time: { created: 7 } }];
    stub.inbox["ses_other"] = [{ id: "msg_2", type: "synthetic", time: { created: 9 } }];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([
      { sessionID: "ses_queued", state: "running", activityAt: 7 },
      { sessionID: "ses_other", state: "succeeded", activityAt: 2 },
    ]);
  });

  it("lists an unstarted session as running only while a prompt is queued for it", async () => {
    stub.sessions = [inConversation("ses_queued"), inConversation("ses_empty")];
    stub.inbox["ses_queued"] = [{ id: "msg_1", type: "user", time: { created: 1 } }];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(Object.fromEntries(sessions.map((s) => [s.sessionID, s.state]))).toEqual({
      ses_queued: "running",
      ses_empty: "succeeded",
    });
    await expect(run(getStatus({ sessionID: "ses_empty" }))).resolves.toMatchObject({
      state: "succeeded",
    });
  });

  it.each(["failed", "interrupted"] as const)(
    "surfaces a %s execution that left a prompt queued",
    async (outcome) => {
      stub.sessions = [
        inConversation("ses_1", { outcome, time: { created: 1, updated: 9, idle: 8 } }),
      ];
      stub.messages = [
        {
          id: "msg_idle",
          type: "idle",
          outcome,
          time: { created: 8 },
          error: { type: "unknown", message: "no credentials" },
        },
      ];
      stub.inbox["ses_1"] = [{ id: "msg_1", type: "user", time: { created: 7 } }];
      const expected = { state: outcome, queued: true, error: "no credentials" };

      const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));
      const read = await run(getStatus({ sessionID: "ses_1", messageID: "msg_1" }));
      const waited = await run(waitForTurn({ sessionID: "ses_1", timeoutSeconds: 5 }));

      expect(sessions).toMatchObject([{ sessionID: "ses_1", state: outcome, activityAt: 8 }]);
      expect(read).toMatchObject(expected);
      expect(waited).toMatchObject({ ...expected, timedOut: false });
    },
  );

  it("keeps a waiting prompt running while its failed session is still active", async () => {
    stub.sessions = [
      inConversation("ses_1", { outcome: "failed", time: { created: 1, updated: 9, idle: 8 } }),
    ];
    stub.messages = [{ id: "msg_idle", type: "idle", outcome: "failed", time: { created: 8 } }];
    stub.inbox["ses_1"] = [{ id: "msg_1", type: "user", time: { created: 7 } }];
    stub.active = { ses_1: { type: "running" } };

    await expect(run(getStatus({ sessionID: "ses_1", messageID: "msg_1" }))).resolves.toMatchObject(
      { state: "running", queued: true },
    );
  });

  it.each([
    ["succeeded behind it", { outcome: "succeeded", time: { created: 1, updated: 9, idle: 8 } }],
    ["failed before it", { outcome: "failed", time: { created: 1, updated: 9, idle: 6 } }],
    ["started again", { outcome: "failed", time: { created: 1, updated: 9, idle: 8, busy: 9 } }],
  ])("lists a queued prompt as running when its session %s", async (_label, session) => {
    stub.sessions = [inConversation("ses_1", session)];
    stub.inbox["ses_1"] = [{ id: "msg_1", type: "user", time: { created: 7 } }];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([{ sessionID: "ses_1", state: "running" }]);
  });

  it("lists a session whose directory was removed while it was being read", async () => {
    stub.sessions = [inConversation("ses_1")];
    const gone = {
      status: 404,
      body: { _tag: "LocationNotFoundError", directory: workspace, message: "gone" },
    };
    stub.errors = { permission: gone, form: gone, inbox: gone };

    await expect(use((gateway) => gateway.listSessions(20, "conv_a"))).resolves.toMatchObject([
      { sessionID: "ses_1", state: "succeeded" },
    ]);
    await expect(use((gateway) => gateway.listPermissions("ses_1"))).resolves.toEqual([]);
  });

  it.each([
    ["a child", { parentID: "ses_parent" }],
    ["a fork", { fork: { sessionID: "ses_parent", boundary: { type: "through" } } }],
  ])("refuses %s session that inherited the ownership metadata", async (_label, lineage) => {
    stub.sessions = [inConversation("ses_own"), inConversation("ses_derived", lineage)];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));
    const error = await run(Effect.flip(getStatus({ sessionID: "ses_derived" })));

    expect(sessions.map((session) => session.sessionID)).toEqual(["ses_own"]);
    expect(error._tag).toBe("SessionAccessError");
  });

  it.each([
    [409, { _tag: "ConflictError", message: "rejected" }],
    [400, { _tag: "InvalidRequestError", message: "rejected" }],
    [502, { _tag: "SkillLoadError", skill: "s", message: "rejected" }],
  ])("gives no retry advice for a prompt rejected with HTTP %i", async (status, body) => {
    stub.errors["prompt"] = { status, body };

    const error = await run(Effect.flip(startTurn(newTurn())));

    expect(error._tag).toBe("UpstreamProtocolError");
    expect(error.message).toBe("OpenCode session.prompt failed: rejected");
  });

  it.each([
    ["the server fails", { status: 500, body: {} }],
    ["the answer cannot be read", { status: 200, raw: "{" }],
  ])("names the turn to check when %s on a prompt", async (_label, answer) => {
    stub.errors["prompt"] = answer;

    const error = await run(Effect.flip(startTurn(newTurn())));

    expect(error._tag).toBe("OpenCodeServiceError");
    expect(error.message).toContain('First call status({ sessionID: "ses_new"');
  });

  it("gives no retry advice for a prompt refused with HTTP 401", async () => {
    stub.errors["prompt"] = {
      status: 401,
      body: { _tag: "UnauthorizedError", message: "bad password" },
    };

    const error = await run(Effect.flip(startTurn(newTurn())));

    expect(error._tag).toBe("UpstreamProtocolError");
    expect(error.message).toBe("OpenCode session.prompt failed: bad password");
  });

  it("reads again with a fresh connection after the password changed", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    const gateway = await Effect.runPromise(Effect.provide(OpenCodeGateway, layer));
    await Effect.runPromise(gateway.getSession("ses_1"));
    stub.requests.length = 0;
    stub.unauthorized = 1;

    await expect(Effect.runPromise(gateway.getSession("ses_1"))).resolves.toMatchObject({
      id: "ses_1",
    });
    // The refused read, the service discovered again, then the read that passed.
    expect(stub.requests.map((seen) => seen.path)).toEqual([
      "/api/session/ses_1",
      "/api/info",
      "/api/session/ses_1",
    ]);
  });

  it("subscribes again after the password changed", async () => {
    const controller = new AbortController();
    const seen: unknown[] = [];
    stub.unauthorized = 1;
    const subscription = use((gateway) =>
      gateway.subscribeEvents(["form.created"], controller.signal, (event) => seen.push(event)),
    );
    try {
      await waitForCondition(() => seen.length === 1, 2_000);
    } finally {
      controller.abort();
      await subscription;
    }

    expect(seen).toEqual([{ type: "server.connected" }]);
  });

  it("treats a read refused twice as transient, after one retry", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    stub.unauthorized = 3;

    const error = await use((gateway) => Effect.flip(gateway.getSession("ses_1")));

    expect(error._tag).toBe("OpenCodeServiceError");
    expect(stub.unauthorized).toBe(1);
  });

  it("does not send a refused prompt again", async () => {
    stub.errors["prompt"] = {
      status: 401,
      body: { _tag: "UnauthorizedError", message: "bad password" },
    };

    await run(Effect.flip(startTurn(newTurn())));

    expect(stub.requests.filter((seen) => seen.path.endsWith("/prompt"))).toHaveLength(1);
  });

  it.each([
    ["an empty object", "{}"],
    ["no prompt ID", '{"data":{}}'],
    ["no data", '{"data":null}'],
    ["a null body", "null"],
    ["an empty ID", '{"data":{"id":""}}'],
    ["another prompt's ID", '{"data":{"id":"msg_other","payload":{"text":"go"}}}'],
  ])("names the turn to check when a prompt is answered with %s", async (_label, raw) => {
    stub.errors["prompt"] = { status: 200, raw };

    const error = await run(Effect.flip(startTurn(newTurn())));

    expect(error._tag).toBe("OpenCodeServiceError");
    expect(error.message).toContain('First call status({ sessionID: "ses_new"');
  });

  it.each([
    ["no payload", {}],
    ["no text", { payload: {} }],
    ["a text that is not a string", { payload: { text: 1 } }],
  ])("names the turn to check when a prompt is admitted with %s", async (_label, admitted) => {
    stub.errors["prompt"] = { status: 200, body: { data: { id: "msg_mine", ...admitted } } };

    const error = await run(Effect.flip(startTurn({ ...newTurn(), clientTurnID: "msg_mine" })));

    expect(error._tag).toBe("OpenCodeServiceError");
    expect(error.message).toContain('First call status({ sessionID: "ses_');
  });

  it("stores the prompt's hash in its metadata and reads it back", async () => {
    await run(startTurn({ ...newTurn(), clientTurnID: "msg_mine" }));
    const promptHash = createHash("sha256").update("go").digest("hex");
    const sent = stub.requests.find((seen) => seen.path.endsWith("/prompt"));
    expect(sent?.body).toMatchObject({ metadata: { promptHash } });

    // What a `prompt` hook leaves: another text beside the same metadata.
    stub.messages = stub.messages.map((message) => ({ ...message, text: "rewritten" }));

    await expect(run(startTurn({ ...newTurn(), clientTurnID: "msg_mine" }))).resolves.toMatchObject(
      { messageID: "msg_mine" },
    );
    const error = await run(
      Effect.flip(startTurn({ ...newTurn(), prompt: "another", clientTurnID: "msg_mine" })),
    );
    expect(error._tag).toBe("PromptMismatchError");
  });

  it("reports the text OpenCode admitted under a prompt ID", async () => {
    stub.errors["prompt"] = {
      status: 200,
      body: { data: { id: "msg_taken", payload: { text: "the first prompt" } } },
    };

    const sent = await use((gateway) =>
      gateway.sendPrompt({ sessionID: "ses_1", text: "another", id: "msg_taken" }),
    );
    const error = await run(Effect.flip(startTurn({ ...newTurn(), clientTurnID: "msg_taken" })));

    expect(sent).toEqual({ messageID: "msg_taken", promptText: "the first prompt" });
    expect(error._tag).toBe("PromptMismatchError");
  });

  it("returns to the session of a clientTurnID without creating or prompting again", async () => {
    const start = startTurn({ ...newTurn(), clientTurnID: "msg_again" });

    const first = await run(start);
    const second = await run(start);

    const posted = (path: string) =>
      stub.requests.filter((seen) => seen.method === "POST" && seen.path === path);
    expect(posted("/api/session")).toMatchObject([{ body: { id: first.sessionID } }]);
    expect(posted(`/api/session/${first.sessionID}/prompt`)).toHaveLength(1);
    expect(second.sessionID).toBe(first.sessionID);
  });

  it("caps finished sessions by activity but never unfinished ones", async () => {
    const finished = [3, 1, 2].map((idle) =>
      inConversation(`ses_done_${idle}`, {
        outcome: "succeeded",
        time: { created: 1, updated: 10, idle },
      }),
    );
    const running = ["a", "b"].map((id) =>
      inConversation(`ses_${id}`, { time: { created: 1, updated: 10, busy: 9 } }),
    );
    stub.sessions = [...finished, ...running];
    stub.active = { ses_a: { type: "running" }, ses_b: { type: "running" } };

    const sessions = await use((gateway) => gateway.listSessions(2, "conv_a"));

    expect(sessions.map((session) => session.sessionID)).toEqual([
      "ses_a",
      "ses_b",
      "ses_done_3",
      "ses_done_2",
    ]);
  });

  it("lists a session busy since it was last idle as running, whatever it did before", async () => {
    stub.sessions = [
      inConversation("ses_again", {
        outcome: "succeeded",
        time: { created: 1, updated: 9, busy: 8, idle: 5 },
      }),
    ];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([{ state: "running", activityAt: 8 }]);
  });

  it("finds a running session beyond the pages it scans", async () => {
    stub.sessions = [
      ...Array.from({ length: 1_050 }, (_, index) => sessionInfo(`ses_other_${index}`)),
      inConversation("ses_old", { time: { created: 1, updated: 2, busy: 3 } }),
    ];
    stub.active = {
      ses_old: { type: "running" },
      // Deleted between the two reads.
      ses_gone: { type: "running" },
      // Running, but not this conversation's.
      ses_other_1040: { type: "running" },
    };

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([{ sessionID: "ses_old", state: "running" }]);
    const listed = stub.requests.filter((seen) => seen.path === "/api/session");
    expect(listed).toHaveLength(10);
  });

  it("keeps a finished-looking session with a pending form, however many finished after it", async () => {
    stub.sessions = [
      ...Array.from({ length: 25 }, (_, index) =>
        inConversation(`ses_done_${index}`, {
          outcome: "succeeded",
          time: { created: 1, updated: 200, idle: 100 + index },
        }),
      ),
      inConversation("ses_form", {
        outcome: "succeeded",
        time: { created: 1, updated: 3, idle: 2 },
      }),
    ];
    stub.forms["ses_form"] = [{ id: "frm_1", title: "Questions", fields: [] }];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions.find((session) => session.sessionID === "ses_form")?.state).toBe("needs_input");
    expect(sessions.filter((session) => session.state === "succeeded")).toHaveLength(20);
    expect(sessions).toHaveLength(21);
  });

  it("builds nothing from earlier turns while the named one is queued", async () => {
    const patching = {
      type: "tool",
      id: "call_1",
      name: "edit",
      time: { created: 12 },
      state: {
        status: "completed",
        input: {},
        content: [],
        metadata: {
          files: [{ file: "main.ts", status: "modified", patch: "+x" }],
        },
      },
    };
    stub.sessions = [sessionInfo("ses_1")];
    stub.messages = [
      userMessage("msg_1"),
      { id: "msg_2", type: "assistant", time: { created: 11 }, content: [patching] },
    ];
    stub.inbox["ses_1"] = [{ id: "msg_queued", type: "user", time: { created: 14 } }];

    for (const targetMessageID of ["msg_queued", "msg_unknown"]) {
      const messages = await use((gateway) =>
        gateway.listMessages("ses_1", workspace, { targetMessageID }),
      );

      expect(messages.map((message) => message.id)).toEqual(["msg_1", "msg_2"]);
      // Only the prompts, which cost nothing to build.
      expect(messages.flatMap((message) => message.tools)).toEqual([]);
      expect(messages.flatMap((message) => message.parts.map((part) => part.type))).toEqual([
        "user",
      ]);
    }
    await expect(
      run(getStatus({ sessionID: "ses_1", messageID: "msg_queued" })),
    ).resolves.toMatchObject({ queued: true, tools: [] });
  });

  const rateLimit = {
    type: "rate_limit",
    message: "Provider request failed",
    status: 429,
    response: { body: '{"error":"insufficient_quota"}' },
  };

  const retryingStep = (overrides: Record<string, unknown> = {}) => ({
    id: "msg_2",
    type: "assistant",
    time: { created: 11 },
    content: [],
    retry: { attempt: 3, at: 12, error: rateLimit },
    ...overrides,
  });

  it("maps prompts, retries, errors and compactions", async () => {
    stub.messages = [
      {
        ...userMessage("msg_1"),
        text: "p".repeat(MAX_USER_PART_CHARS + 1),
        metadata: { sentAt: 9 },
      },
      retryingStep(),
      {
        id: "msg_3",
        type: "assistant",
        time: { created: 13, completed: 14 },
        content: [],
        finish: "error",
        error: { type: "auth", message: "Invalid API key", status: 401 },
      },
      {
        id: "msg_4",
        type: "compaction",
        time: { created: 15 },
        status: "running",
        reason: "auto",
        summary: "",
      },
      {
        id: "msg_5",
        type: "compaction",
        time: { created: 16 },
        status: "completed",
        reason: "auto",
        summary: "s",
      },
      {
        id: "msg_6",
        type: "compaction",
        time: { created: 17 },
        status: "failed",
        reason: "manual",
        error: { type: "unknown", message: "no room" },
      },
      { id: "msg_7", type: "idle", time: { created: 18 }, outcome: "failed", error: rateLimit },
    ];
    const explained = `Provider request failed: ${rateLimit.response.body}`;

    const messages = await use((gateway) => gateway.listMessages("ses_1"));

    expect(messages[0]).toMatchObject({ text: "", sentAt: 9 });
    expect(messages[0]?.parts).toMatchObject([
      { type: "user", id: "msg_1", createdAt: 9, clipped: true },
    ]);
    expect(messages[1]?.retry).toEqual({
      attempt: 3,
      at: 12,
      message: explained,
      type: "rate_limit",
      status: 429,
    });
    expect(messages[1]).not.toHaveProperty("completedAt");
    expect(messages[2]).toMatchObject({
      error: "Invalid API key",
      errorStatus: 401,
      completedAt: 14,
      finish: "error",
    });
    expect(messages.slice(3, 6).flatMap((message) => message.parts)).toEqual([
      { type: "notice", id: "msg_4", level: "info", text: "Compacting context…" },
      { type: "notice", id: "msg_5", level: "info", text: "Context compacted" },
      { type: "notice", id: "msg_6", level: "error", text: "Context compaction failed: no room" },
    ]);
    expect(messages[5]).toMatchObject({ compactionStatus: "failed", error: "no room" });
    expect(messages[6]).toMatchObject({ error: explained, errorStatus: 429 });
  });

  const newestReads = () =>
    stub.requests.filter(
      (seen) => seen.path.endsWith("/message") && seen.query.get("limit") === "1",
    );

  it("lists an executing session that waits on a retry as retrying, asking no other", async () => {
    stub.sessions = [
      inConversation("ses_busy", { time: { created: 1, updated: 2, busy: 3 } }),
      inConversation("ses_done", { outcome: "failed", time: { created: 1, updated: 2, idle: 3 } }),
    ];
    stub.active = { ses_busy: { type: "running" } };
    stub.messages = [retryingStep()];

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([
      {
        sessionID: "ses_busy",
        state: "retrying",
        error: `HTTP 429: Provider request failed: ${rateLimit.response.body}`,
      },
      { sessionID: "ses_done", state: "failed" },
    ]);
    expect(newestReads().map((seen) => seen.path)).toEqual(["/api/session/ses_busy/message"]);
    expect(newestReads()[0]?.query.get("order")).toBe("desc");
  });

  it.each([
    [
      "during a retry",
      retryingStep(),
      `HTTP 429: Provider request failed: ${rateLimit.response.body}`,
    ],
    [
      "on an error",
      retryingStep({ retry: undefined, error: { type: "auth", message: "No key", status: 401 } }),
      "HTTP 401: No key",
    ],
    ["on a step that finished in error", retryingStep({ retry: undefined, finish: "error" }), null],
    [
      "on a failed compaction",
      {
        id: "msg_2",
        type: "compaction",
        time: { created: 11 },
        status: "failed",
        reason: "auto",
        error: { type: "unknown", message: "no room" },
      },
      "no room",
    ],
  ])("lists a session no longer executing that stopped %s as failed", async (_l, newest, error) => {
    stub.sessions = [inConversation("ses_busy", { time: { created: 1, updated: 2, busy: 3 } })];
    stub.messages = [newest];

    const [session] = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(session).toMatchObject({ state: "failed", activityAt: 11 });
    expect(session?.error ?? null).toBe(error);
  });

  it.each([
    ["another execution has started since", { busy: 50 }, () => [retryingStep()]],
    ["its newest step has not failed", { busy: 3 }, () => [retryingStep({ retry: undefined })]],
    ["its newest message is no step", { busy: 3 }, () => [userMessage("msg_3")]],
  ])("lists a busy session as running when %s", async (_label, time, messages) => {
    stub.sessions = [inConversation("ses_busy", { time: { created: 1, updated: 2, ...time } })];
    stub.messages = messages();

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([{ state: "running" }]);
  });

  it("makes a retry fit what a result promises", async () => {
    const error = { type: "t".repeat(500), message: "slow down", status: 429.5 };
    stub.messages = [
      userMessage("msg_1"),
      retryingStep({ retry: { attempt: 0.5, at: 12, error } }),
    ];

    const [, reply] = await use((gateway) => gateway.listMessages("ses_1"));

    expect(reply?.retry).toEqual({
      attempt: 1,
      at: 12,
      message: "slow down",
      type: `${"t".repeat(MAX_RETRY_TYPE_CHARS)}…`,
    });
  });

  it("cuts a long retry reason in the list", async () => {
    stub.sessions = [inConversation("ses_busy")];
    stub.active = { ses_busy: { type: "running" } };
    const error = { type: "unknown", message: "x".repeat(1_000) };
    stub.messages = [retryingStep({ retry: { attempt: 1, at: 12, error } })];

    const [session] = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(session?.error).toHaveLength(MAX_SESSION_ERROR_CHARS);
  });

  it.each([
    ["the step has completed", () => [retryingStep({ time: { created: 11, completed: 12 } })]],
    ["the newest message is no step", () => [userMessage("msg_3")]],
  ])("lists an executing session as running once %s", async (_label, messages) => {
    stub.sessions = [inConversation("ses_busy")];
    stub.active = { ses_busy: { type: "running" } };
    stub.messages = messages();

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([{ state: "running" }]);
  });

  it("still lists a session whose newest message cannot be read", async () => {
    stub.sessions = [inConversation("ses_busy")];
    stub.active = { ses_busy: { type: "running" } };
    stub.errors["message"] = { status: 500, body: { message: "broken" } };

    const sessions = await use((gateway) => gateway.listSessions(20, "conv_a"));

    expect(sessions).toMatchObject([{ state: "running" }]);
  });

  it("tells the model about a stalled retry and how to wait past it", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    stub.messages = [userMessage("msg_1"), retryingStep()];
    stub.active = { ses_1: { type: "running" } };
    const mcp = createMcpServer(layer, appHtml);
    const client = new Client({ name: "test", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await mcp.server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const result = CallToolResultSchema.parse(
        await client.callTool({
          name: "wait",
          arguments: { sessionID: "ses_1", messageID: "msg_1", includeDiff: false },
        }),
      );
      const [content] = result.content;
      const summary = content?.type === "text" ? content.text : "";

      expect(result.structuredContent).toMatchObject({ state: "retrying", errorStatus: 429 });
      expect(summary).toContain("wait with afterRetryAt: 12 to keep waiting");
      expect(summary).toContain("Provider retry: attempt 3");
      expect(summary).toContain("Error (HTTP 429): Provider request failed");
    } finally {
      await client.close();
      await mcp.dispose();
    }
  });

  it("creates a session with a cleaned explicit title", async () => {
    await use((gateway) =>
      gateway.createSession({
        directory: workspace,
        agent: "general",
        model: { providerID: "p", id: "m" },
        title: "## Fix **the** parser\nThen the rest",
        permissions: [],
        metadata: {},
      }),
    );

    expect(stub.requests.at(-1)?.body).toMatchObject({ title: "Fix the parser" });
  });

  it.each([undefined, " \n ", "## "])(
    "omits title on session.create for %j so OpenCode auto-names the session",
    async (title) => {
      await use((gateway) =>
        gateway.createSession({
          directory: workspace,
          agent: "general",
          model: { providerID: "p", id: "m" },
          ...(title === undefined ? {} : { title }),
          permissions: [],
          metadata: {},
        }),
      );

      expect(stub.requests.at(-1)?.body).not.toHaveProperty("title");
    },
  );

  it.each([
    ["# Review `gateway.ts`", "Review gateway.ts"],
    ["", "ses_1"],
  ])("reads the title %j cleanly", async (title, expected) => {
    stub.sessions = [sessionInfo("ses_1", { title })];

    await expect(use((gateway) => gateway.getSession("ses_1"))).resolves.toMatchObject({
      title: expected,
    });
  });

  it("reports a session OpenCode does not have as SessionNotFoundError", async () => {
    const mcp = createMcpServer(layer, appHtml);
    const client = new Client({ name: "test", version: "0.0.0" });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await mcp.server.connect(serverSide);
    await client.connect(clientSide);
    try {
      const result = await client.callTool({
        name: "status",
        arguments: { sessionID: "ses_missing" },
      });

      expect(result).toMatchObject({
        isError: true,
        content: [{ type: "text", text: "SessionNotFoundError: not found" }],
      });
    } finally {
      await client.close();
      await mcp.dispose();
    }
  });

  it("builds content only for the named turn and unclips only the named tool", async () => {
    const reply = (id: string, ...calls: string[]) => ({
      id,
      type: "assistant",
      time: { created: 11 },
      content: calls.map((call) => ({
        type: "tool",
        id: call,
        name: "bash",
        time: { created: 12 },
        state: {
          status: "completed",
          input: {},
          content: [{ type: "text", text: "o".repeat(9_000) }],
        },
      })),
    });
    const idle = { id: "msg_idle", type: "idle", outcome: "failed", time: { created: 13 } };
    stub.messages = [
      userMessage("msg_1"),
      reply("msg_2", "call_1"),
      idle,
      userMessage("msg_3"),
      reply("msg_4", "call_2", "call_3"),
      userMessage("msg_5"),
      reply("msg_6", "call_4"),
    ];

    const messages = await use((gateway) =>
      gateway.listMessages("ses_1", workspace, {
        fullToolIO: true,
        targetMessageID: "msg_3",
        targetToolID: "msg_4:call_3",
      }),
    );

    expect(messages.map(({ id, type }) => [id, type])).toEqual(
      stub.messages.map(({ id, type }) => [id, type]),
    );
    expect(messages[2]).toMatchObject({ outcome: "failed", createdAt: 13 });
    expect(messages.map((message) => message.tools.map((tool) => tool.id))).toEqual([
      [],
      [],
      [],
      [],
      ["msg_4:call_2", "msg_4:call_3"],
      [],
      [],
    ]);
    expect(messages[4]?.tools.map((tool) => tool.output?.length)).toEqual([8_001, 9_000]);

    const latest = await use((gateway) => gateway.listMessages("ses_1", workspace));
    expect(latest.flatMap((message) => message.tools.map((tool) => tool.id))).toEqual([
      "msg_6:call_4",
    ]);
  });

  it("tells apart two steps of one turn that reuse a call ID", async () => {
    const step = (id: string, name: string, output: string) => ({
      id,
      type: "assistant",
      time: { created: 11 },
      content: [
        // A call ID that looks like a text part's position.
        { type: "text", text: `${name} next` },
        {
          type: "tool",
          id: "call_1",
          name,
          time: { created: 12 },
          state: { status: "completed", input: {}, content: [{ type: "text", text: output }] },
        },
      ],
    });
    stub.sessions = [sessionInfo("ses_1")];
    stub.messages = [
      userMessage("msg_1"),
      step("msg_a1", "read", "r".repeat(9_000)),
      step("msg_a2", "edit", "edited"),
    ];
    const turn = { sessionID: "ses_1", messageID: "msg_1" };

    const detail = await run(getStatus(turn));
    const read = await run(getStatus({ ...turn, toolID: "msg_a1:call_1" }));
    const edit = await run(getStatus({ ...turn, toolID: "msg_a2:call_1" }));

    expect(detail).toMatchObject({
      tools: [
        { id: "msg_a1:call_1", name: "read" },
        { id: "msg_a2:call_1", name: "edit" },
      ],
      parts: [
        { type: "user", id: "msg_1" },
        { id: "text:msg_a1:0" },
        { id: "msg_a1:call_1", tool: { name: "read" } },
        { id: "text:msg_a2:0" },
        { id: "msg_a2:call_1", tool: { name: "edit" } },
      ],
    });
    expect(read).toMatchObject({ tool: { name: "read", output: "r".repeat(9_000) } });
    expect(edit).toMatchObject({ tool: { name: "edit", output: "edited" } });
  });

  it.each([
    ["the move says where from", true],
    ["the move does not say where from", false],
  ])("never links an earlier turn into a moved session, when %s", async (_label, recorded) => {
    const [worktreeA, worktreeB] = [join(root, "worktree-a"), join(root, "worktree-b")];
    for (const worktree of [worktreeA, worktreeB]) {
      await mkdir(join(worktree, "src"), { recursive: true });
      await writeFile(join(worktree, "src", "index.ts"), "export {};\n");
      stub.projects[worktree] = worktree;
    }
    const change = { status: "modified", additions: 1, deletions: 0, patch: "+x" };
    const file = "src/index.ts";
    stub.sessions = [sessionInfo("ses_1", { location: { directory: worktreeB } })];
    stub.diffs = [{ ...change, file }];
    stub.messages = [
      { ...userMessage("msg_1"), metadata: { sentAt: 9 } },
      {
        id: "msg_2",
        type: "assistant",
        time: { created: 11 },
        content: [
          {
            type: "tool",
            id: "call_1",
            name: "edit",
            time: { created: 12 },
            state: {
              status: "completed",
              input: {},
              content: [],
              metadata: { files: [{ ...change, file }] },
            },
          },
        ],
      },
      { id: "msg_3", type: "idle", outcome: "succeeded", time: { created: 13 } },
      {
        id: "msg_4",
        type: "location-switched",
        time: { created: 14 },
        location: { directory: worktreeB },
        ...(recorded ? { previous: { location: { directory: worktreeA } } } : {}),
      },
    ];

    const messages = await use((gateway) => gateway.listMessages("ses_1", worktreeB));
    const output = await run(getStatus({ sessionID: "ses_1", messageID: "msg_1" }));

    expect(messages[0]).toMatchObject({ sentAt: 9 });
    expect(messages.at(-1)).toMatchObject({
      directory: worktreeB,
      previousDirectory: recorded ? worktreeA : undefined,
    });
    const fileUri = recorded ? pathToFileURL(join(worktreeA, file)).href : null;
    expect(output).toMatchObject({
      directory: recorded ? worktreeA : worktreeB,
      diffs: [{ fileUri }],
      tools: [{ patches: [{ fileUri }] }],
    });
    expect((output as { workspaceUri?: string }).workspaceUri).toBe(
      recorded ? pathToFileURL(worktreeA).href : undefined,
    );
  });

  const textReply = (id: string, text: string) => ({
    id,
    type: "assistant",
    time: { created: 3 },
    content: [{ type: "text", text }],
  });

  it("loads the last delivered turn, not the newest sent one", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    stub.messages = [
      { ...userMessage("msg_newer"), metadata: { sentAt: 200 } },
      textReply("msg_2", "newer answer"),
      { ...userMessage("msg_older"), metadata: { sentAt: 100 } },
      textReply("msg_4", "older answer"),
    ];

    await expect(run(getStatus({ sessionID: "ses_1" }))).resolves.toMatchObject({
      messageID: "msg_older",
      text: "older answer",
    });
  });

  it.each([
    [
      "past a synthetic message",
      { id: "msg_s", type: "synthetic", time: { created: 4 }, text: "s" },
      "answer2",
    ],
    [
      "up to the end marker only",
      { id: "msg_i", type: "idle", outcome: "succeeded", time: { created: 4 } },
      "",
    ],
  ])("builds content %s", async (_label, boundary, after) => {
    stub.messages = [
      userMessage("msg_1"),
      textReply("msg_2", "answer1"),
      boundary,
      textReply("msg_3", "answer2"),
    ];

    for (const targetMessageID of ["msg_1", undefined]) {
      const messages = await use((gateway) =>
        gateway.listMessages(
          "ses_1",
          workspace,
          targetMessageID === undefined ? {} : { targetMessageID },
        ),
      );

      expect(messages.map((message) => message.text)).toEqual(["", "answer1", "", after]);
    }
  });

  it.each([
    ["elsewhere", () => join(root, "elsewhere")],
    ["nowhere it names", () => undefined],
  ])("sends nothing while the inbox holds a move to %s", async (_label, target) => {
    const directory = target();
    stub.sessions = [sessionInfo("ses_1", { location: { directory: workspace } })];
    stub.inbox["ses_1"] = [
      {
        id: "msg_move",
        type: "move",
        time: { created: 1 },
        payload: { location: directory === undefined ? {} : { directory }, projectID: "prj" },
      },
    ];

    await expect(use((gateway) => gateway.listInbox("ses_1"))).resolves.toEqual([
      { id: "msg_move", type: "move", createdAt: 1, directory },
    ]);
    await expect(
      run(Effect.flip(startTurn({ ...newTurn(), sessionID: "ses_1" }))),
    ).resolves.toMatchObject({ _tag: "SessionAccessError" });
    expect(stub.requests.filter((request) => request.path.endsWith("/prompt"))).toEqual([]);
  });

  it("says the diff failed when OpenCode does not know the message", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    stub.messages = [userMessage("msg_1")];
    stub.errors["diff"] = {
      status: 404,
      body: {
        _tag: "MessageNotFoundError",
        sessionID: "ses_1",
        messageID: "msg_1",
        message: "no such message",
      },
    };

    const error = await use((gateway) => Effect.flip(gateway.getDiff("ses_1", workspace, "msg_1")));
    const output = await run(getStatus({ sessionID: "ses_1", messageID: "msg_1" }));

    expect(error._tag).toBe("UpstreamProtocolError");
    expect(output).toMatchObject({ diffs: [], diffFailed: true });
  });

  it("maps pending forms", async () => {
    stub.forms["ses_1"] = [
      {
        id: "frm_1",
        sessionID: "ses_1",
        title: "Questions",
        metadata: { kind: "question", tool: { messageID: "msg_2", id: "call_1" } },
        fields: [{ key: "q0", type: "string", description: "Which database?" }],
      },
    ];

    await expect(use((gateway) => gateway.listForms("ses_1"))).resolves.toEqual([
      {
        id: "frm_1",
        title: "Questions",
        description: "Which database?",
        sourceMessageID: "msg_2",
      },
    ]);
    await expect(use((gateway) => gateway.listForms("ses_2"))).resolves.toEqual([]);
  });

  it("reads the session of a form event from inside the form", async () => {
    const controller = new AbortController();
    const seen: unknown[] = [];
    const subscription = use((gateway) =>
      gateway.subscribeEvents(["form.created"], controller.signal, (event) => seen.push(event)),
    );
    try {
      await waitForCondition(() => seen.length === 1, 2_000);
      stub.publish({ type: "form.created", data: { form: { id: "frm_1", sessionID: "ses_1" } } });
      await waitForCondition(() => seen.length === 2, 2_000);
    } finally {
      controller.abort();
      await subscription;
    }

    expect(seen.at(-1)).toEqual({ type: "form.created", sessionID: "ses_1" });
  });

  it("parses the patches of edit and patch tools, linking only workspace files", async () => {
    const directory = join(workspace, "packages", "app");
    const toolPart = (id: string, name: string, metadata: Record<string, unknown>) => ({
      type: "tool",
      id,
      name,
      time: { created: 12 },
      state: { status: "completed", input: {}, content: [{ type: "text", text: "ok" }], metadata },
    });
    const change = { status: "modified", additions: 1, deletions: 0 };
    stub.messages = [
      {
        id: "msg_2",
        type: "assistant",
        time: { created: 11 },
        content: [
          toolPart("call_1", "edit", {
            files: [{ ...change, file: "main.ts", patch: "+".repeat(20_000) }],
          }),
          toolPart("call_2", "patch", {
            files: [
              { filePath: "../../../outside.ts", diff: "+x" },
              { patch: "no file" },
              { file: "no-patch.ts" },
              null,
            ],
            truncated: true,
          }),
          toolPart("call_3", "bash", { files: [{ ...change, file: "main.ts", patch: "+x" }] }),
        ],
      },
    ];

    const messages = await use((gateway) => gateway.listMessages("ses_1", directory));
    const [edit, patch, bash] = messages[0]?.tools ?? [];

    expect(edit).toMatchObject({
      clipped: true,
      patches: [
        {
          ...change,
          file: "main.ts",
          clipped: true,
          fileUri: pathToFileURL(join(directory, "main.ts")).href,
        },
      ],
    });
    expect(edit?.patches?.[0]?.patch).toHaveLength(16_001);
    expect(patch?.upstreamTruncated).toBe(true);
    expect(patch?.patches).toEqual([
      {
        file: "../../../outside.ts",
        status: "modified",
        additions: 0,
        deletions: 0,
        patch: "+x",
        fileUri: null,
      },
    ]);
    expect(bash?.patches).toBeUndefined();
  });

  it("diffs from the prompt only and links files relative to the project root", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    stub.messages = [userMessage("msg_1"), userMessage("msg_2")];
    const change = { status: "modified", additions: 1, deletions: 0, patch: "+x" };
    stub.diffs = [
      { ...change, file: "packages/app/main.ts" },
      { ...change, file: "packages/app/gone.ts" },
    ];

    const output = await run(getStatus({ sessionID: "ses_1", messageID: "msg_1" }));

    expect(output).toMatchObject({
      diffs: [
        { fileUri: pathToFileURL(join(workspace, "packages", "app", "main.ts")).href },
        { fileUri: null },
      ],
    });
    const request = stub.requests.find((seen) => seen.path.endsWith("/diff"));
    expect(Object.fromEntries(request?.query ?? [])).toEqual({ from: "msg_1", context: "3" });
  });

  it("wakes a wait from the event stream", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    stub.messages = [userMessage("msg_1")];

    const controller = new AbortController();
    const startedAt = performance.now();
    const pending = Effect.runPromise(
      Effect.provide(
        waitForTurn({ sessionID: "ses_1", messageID: "msg_1", includeDiff: false }),
        layer,
      ),
      { signal: controller.signal },
    );
    try {
      await waitForCondition(() => stub.events.size > 0, 2_000);
      await delay(100);
      stub.messages.push({
        id: "msg_2",
        type: "idle",
        outcome: "succeeded",
        time: { created: 11 },
      });
      stub.publish({ type: "session.idle", data: { sessionID: "ses_1" } });

      await expect(pending).resolves.toMatchObject({ state: "succeeded", timedOut: false });
      // Below WAIT_FALLBACK_POLL_MS, so the event woke it rather than the fallback poll.
      expect(performance.now() - startedAt).toBeLessThan(2_000);
    } finally {
      controller.abort();
      await pending.catch(() => {});
    }
  });

  it.each([
    [500, "OpenCodeServiceError"],
    [503, "OpenCodeServiceError"],
    [400, "UpstreamProtocolError"],
    [418, "UpstreamProtocolError"],
  ])("classifies HTTP %i as %s", async (status, tag) => {
    stub.failure = status;

    const error = await use((gateway) => Effect.flip(gateway.getSession("ses_1")));

    expect(error._tag).toBe(tag);
  });

  it("does not remember a failed connection", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    const registration = join(root, "service.json");
    const contents = await readFile(registration, "utf8");
    await rm(registration);
    const gateway = await Effect.runPromise(Effect.provide(OpenCodeGateway, layer));

    const failed = await Effect.runPromise(Effect.flip(gateway.getSession("ses_1")));
    await writeFile(registration, contents);

    expect(failed._tag).toBe("OpenCodeServiceError");
    await expect(Effect.runPromise(gateway.getSession("ses_1"))).resolves.toMatchObject({
      id: "ses_1",
    });
  });

  it("finds the service again after it moves", async () => {
    stub.sessions = [sessionInfo("ses_1")];
    const moved = new StubOpenCode();
    moved.sessions = [sessionInfo("ses_1", { title: "moved" })];
    const gateway = await Effect.runPromise(Effect.provide(OpenCodeGateway, layer));
    await Effect.runPromise(gateway.getSession("ses_1"));

    await stub.close();
    await writeFile(
      join(root, "service.json"),
      JSON.stringify({ url: await moved.listen(), pid: process.pid, version: "2.6.6" }),
    );

    const lost = await Effect.runPromise(Effect.flip(gateway.getSession("ses_1")));
    expect(lost._tag).toBe("OpenCodeServiceError");
    await expect(Effect.runPromise(gateway.getSession("ses_1"))).resolves.toMatchObject({
      title: "moved",
    });
    await moved.close();
  });
});
