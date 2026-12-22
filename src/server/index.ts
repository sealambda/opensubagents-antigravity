// SPDX-License-Identifier: MPL-2.0
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SERVER_VERSION } from "../shared/constants.js";
import { openCodeGatewayLayer } from "./gateway.js";
import { logEventNow } from "./logging.js";
import { createMcpServer } from "./mcp.js";

// stdout carries MCP JSON-RPC only; all logging goes to stderr. A client may close its end of that
// pipe, and an unhandled EPIPE would end the process.
process.stderr.on("error", () => {});

const { server, dispose } = createMcpServer(openCodeGatewayLayer());

let stopping = false;

async function shutdown(signal: "SIGINT" | "SIGTERM" | "stdin_eof"): Promise<void> {
  if (stopping) return;
  stopping = true;
  logEventNow("Info", "server.stopping", { signal });
  try {
    await dispose();
    process.exit(0);
  } catch (error) {
    logEventNow("Error", "server.stop_failed", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    process.exit(1);
  }
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
// A client ends a stdio session by closing stdin, which the transport does not watch.
process.stdin.once("end", () => shutdown("stdin_eof"));

await server.connect(new StdioServerTransport());
logEventNow("Info", "server.ready", { version: SERVER_VERSION, node: process.version });
