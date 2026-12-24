// SPDX-License-Identifier: MPL-2.0
// Smoke test of a packaged server over stdio: node scripts/smoke-stdio.mjs <path/to/server.mjs>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { deserializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";

const SHUTDOWN_TIMEOUT_MS = 3_000;
const PROTOCOL_VERSION = "2025-11-25";
const LOG_LEVEL_ENV_KEY = "OPENSUBAGENTS_ANTIGRAVITY_LOG_LEVEL";

const { version } = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "..", "package.json"), "utf8"),
);

const serverPath = process.argv[2];
if (!serverPath) {
  console.error("Usage: node scripts/smoke-stdio.mjs <path/to/server.mjs>");
  process.exit(2);
}

/**
 * One MCP session, from initialize to a clean exit. `logLevel` undefined leaves the server on its
 * default; `breakStderr` closes the reading end of stderr, so that every server write gets EPIPE.
 */
async function runSession({ logLevel, breakStderr = false } = {}) {
  const env = { ...process.env, [LOG_LEVEL_ENV_KEY]: logLevel };
  if (logLevel === undefined) delete env[LOG_LEVEL_ENV_KEY];
  // The timeout kills a server that never answers, which ends the read loop below. SIGKILL,
  // because the server exits 0 on SIGTERM and would then pass the clean-exit check.
  const child = spawn(process.execPath, [serverPath], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  const exited = once(child, "exit");
  // A failed assertion must not leave the server running; after a clean exit this does nothing.
  const kill = () => child.kill("SIGKILL");
  process.on("exit", kill);
  if (breakStderr) child.stderr.destroy();
  const stderr = breakStderr ? "" : text(child.stderr);
  const send = (message) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "smoke-stdio", version: "1.0.0" },
    },
  });

  // stdin stays open until both answers arrive: the server exits when it closes. The loop then
  // reads on until stdout closes, so that output written during shutdown is checked too.
  const results = new Map();
  let deadline;
  for await (const line of createInterface({ input: child.stdout })) {
    if (line === "") continue;
    let message;
    try {
      message = deserializeMessage(line);
    } catch (cause) {
      throw new Error(`stdout carries a line that is not JSON-RPC 2.0: ${line}`, { cause });
    }
    const { id, result, error } = message;
    assert.equal(error, undefined, `JSON-RPC error for request ${id}: ${JSON.stringify(error)}`);
    if (result === undefined) continue;
    results.set(id, result);
    if (id === 1) {
      assert.equal(result.protocolVersion, PROTOCOL_VERSION, "Unexpected MCP protocol version");
      assert.equal(result.serverInfo?.name, "opensubagents-antigravity");
      assert.equal(result.serverInfo.version, version, "Server version differs from package.json");
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/list", params: {} });
      send({ id: 3, method: "resources/read", params: { uri: "ui://opencode/card.html" } });
      send({ id: 4, method: "resources/read", params: { uri: "ui://opencode/pane.html" } });
    }
    if (!deadline && results.has(2) && results.has(3) && results.has(4)) {
      child.stdin.end();
      deadline = setTimeout(kill, SHUTDOWN_TIMEOUT_MS);
    }
  }

  const [code, signal] = await exited;
  clearTimeout(deadline);
  process.off("exit", kill);
  assert.deepEqual(
    { code, signal },
    { code: 0, signal: null },
    `Server did not exit cleanly (log level ${logLevel ?? "default"}, stderr ${breakStderr ? "closed" : "open"}):\n${await stderr}`,
  );
  assert.ok(
    results.has(2) && results.has(3) && results.has(4),
    "Server exited before it answered every request",
  );
  return { results, stderr: await stderr };
}

/** Every stderr line must be one JSON log record, and the lifecycle events must be there. */
function assertLogRecords(stderr) {
  const events = stderr
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      let record;
      try {
        record = JSON.parse(line);
      } catch (cause) {
        throw new Error(`stderr carries a line that is not JSON: ${line}`, { cause });
      }
      for (const key of ["ts", "level", "event"]) {
        assert.equal(typeof record?.[key], "string", `stderr record without "${key}": ${line}`);
      }
      return record.event;
    });
  for (const event of ["server.ready", "server.stopping"]) {
    assert.ok(events.includes(event), `stderr has no "${event}" event:\n${stderr}`);
  }
}

const { results, stderr } = await runSession();

const tools = results.get(2).tools ?? [];
assert.deepEqual(tools.map((tool) => tool.name).sort(), ["cancel", "start", "status", "wait"]);
const appOnly = tools.filter((tool) => tool._meta?.ui?.visibility?.includes("model") === false);
assert.deepEqual(
  appOnly.map((tool) => tool.name),
  [],
  "Tools hidden from the model are not allowed",
);

const card = results.get(3).contents?.[0];
assert.equal(card?.uri, "ui://opencode/card.html", "Missing ui://opencode/card.html resource");
assert.equal(card.mimeType, "text/html;profile=mcp-app");
assert.ok((card.text?.length ?? 0) > 1000, "ui://opencode/card.html is empty or truncated");
assert.ok(card._meta?.ui?.permissions?.clipboardWrite, "Missing clipboardWrite permission");
assert.equal(card._meta?.ui?.prefersBorder, true, "Inline card must request prefersBorder: true");
assert.equal(
  card._meta?.["com.google.antigravity/ui"]?.scrollable,
  false,
  "Inline card must disable internal 800px scrolling",
);

const pane = results.get(4).contents?.[0];
assert.equal(pane?.uri, "ui://opencode/pane.html", "Missing ui://opencode/pane.html resource");
assert.equal(pane.mimeType, "text/html;profile=mcp-app");
assert.equal(pane.text, card.text, "Side pane resource must serve the same UI document");
assert.equal(pane._meta?.ui?.prefersBorder, false, "Side pane must request prefersBorder: false");

assertLogRecords(stderr);
const silent = await runSession({ logLevel: "none" });
assert.equal(silent.stderr, "", `${LOG_LEVEL_ENV_KEY}=none must leave stderr empty`);
// debug writes the most, so it gives a closed stderr the best chance to break the server.
await runSession({ logLevel: "debug", breakStderr: true });

console.log(
  "Packaged server smoke test OK:",
  tools.map((tool) => tool.name).join(", "),
  `ui=${card.text.length}B`,
  "stderr=ndjson",
);
