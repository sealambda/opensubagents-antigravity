// SPDX-License-Identifier: MPL-2.0
import type { OpenCodeEvent } from "@opencode/client";

declare const __SERVER_VERSION__: string | undefined;

export const SERVER_NAME = "opensubagents-antigravity";
export const SERVER_VERSION: string =
  typeof __SERVER_VERSION__ === "string" ? __SERVER_VERSION__ : "0.0.0-dev";

export const MANAGED_BY_KEY = "managedBy";
export const MANAGED_BY_VALUE = "opensubagents-antigravity";
export const LOG_LEVEL_ENV_KEY = "OPENSUBAGENTS_ANTIGRAVITY_LOG_LEVEL";
export const ROOT_CONVERSATION_META_KEY = "antigravity.google/root_conversation_id";
/** Undocumented Antigravity 2.42+ host key sent on manual `+` aux_pane launches; fails closed if absent. */
export const CONVERSATION_META_KEY = "antigravity.google/conversation_id";
export const ROOT_CONVERSATION_METADATA_KEY = "rootConversationID";
/**
 * Prompt metadata: when this plugin sent it. OpenCode keeps prompt metadata on delivery but
 * replaces the inbox `time.created` with the delivery time, so the send time is recorded here.
 */
export const SENT_AT_METADATA_KEY = "sentAt";
/** Prompt metadata: the hash of the text this plugin sent, which a retry is compared by. */
export const PROMPT_HASH_METADATA_KEY = "promptHash";

export const APP_URI = "ui://opencode/card.html";
export const PANE_URI = "ui://opencode/pane.html";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
export const AUX_PANE_TITLE = "OpenSubagents";
export const OPENCODE_URL = "https://opencode.ai";
export const SEALAMBDA_URL = "https://www.sealambda.com/";

export const DEFAULT_AGENT = "general";
export const DEFAULT_DIFF_CONTEXT_LINES = 3;
export const MAX_WAIT_MS = 4_000;
export const DEFAULT_WAIT_TIMEOUT_SECONDS = 3_000;
export const MAX_WAIT_TIMEOUT_SECONDS = 3_500;
export const WAIT_FALLBACK_POLL_MS = 2_500;
export const STALLED_RETRY_WAIT_MS = 60_000;
export const STALLED_RETRY_ATTEMPTS = 3;
export const STALE_ACTIVITY_HINT_MS = 60_000;
export const MAX_TURN_OUTLINES = 30;
export const MAX_USER_PART_CHARS = 8_000;
export const MAX_RETRY_MESSAGE_CHARS = 2_000;
export const MAX_RETRY_TYPE_CHARS = 120;
export const MAX_SESSION_ERROR_CHARS = 160;
/**
 * How long an execution that started in the millisecond the last one ended counts as a restart
 * without showing as active. After that it counts as ended, e.g. one that failed as it started.
 */
export const SAME_MS_RESTART_GRACE_MS = 1_500;
export const MAX_CALL_TOOL_RESULT_BYTES = 950_000;
export const MAX_RESULT_BYTES = 900_000;
export const MIN_RESULT_BYTES = 4_096;
export const DEFAULT_MAX_BYTES = 256_000;
export const MAX_COMPLETED_SESSIONS = 20;
/** Longest plain-text summary of a tool result. */
export const MAX_TOOL_SUMMARY_CHARS = 32_000;

export const UI_POLL_RETRY_BASE_MS = 1_000;
export const UI_POLL_RETRY_MAX_MS = 10_000;

/**
 * States a turn that ran ends in. A queued (`queued: true`) turn shown as `failed` or `interrupted`
 * has not run yet and may still run, so the UI keeps polling it: see its `isSettledTurn`.
 */
export const TERMINAL_STATES = new Set<string>(["succeeded", "failed", "interrupted"]);

/** States where `wait` returns control to the orchestrator (includes `needs_input`). */
export const WAIT_STOP_STATES = new Set<string>([
  "succeeded",
  "failed",
  "interrupted",
  "needs_input",
]);

export const PERMANENT_ERROR_TAGS = [
  "InvalidDirectoryError",
  "InvalidModelError",
  "SessionAccessError",
  "SessionNotFoundError",
  "UnknownTurnError",
  "UnknownToolError",
  "PromptMismatchError",
  "UpstreamProtocolError",
  "ResultTooLarge",
] as const;

export const DEFAULT_SUBAGENT_PERMISSIONS = [
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" },
] as const;

export type DoorbellEventType = Exclude<OpenCodeEvent["type"], "server.connected">;

/** Session-rail lifecycle events (excludes high-frequency tool/text/usage deltas). */
export const OPENCODE_LIST_DOORBELL_EVENTS: readonly DoorbellEventType[] = [
  "session.created",
  "session.deleted",
  "session.renamed",
  "session.metadata.updated",
  "session.model.selected",
  "session.moved",
  "session.idle",
  "session.status",
  "session.inbox.enqueued",
  "session.inbox.delivered",
  "session.inbox.cancelled",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.retry.scheduled",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
];

/** Events that end a retry: they concern a session list only while it shows that retry. */
export const OPENCODE_RETRY_END_EVENTS: readonly DoorbellEventType[] = [
  "session.step.started",
  "session.step.ended",
];

/** Full turn-detail doorbell events (includes step, tool, text, and usage lifecycle). */
export const OPENCODE_DOORBELL_EVENTS: readonly DoorbellEventType[] = [
  ...OPENCODE_LIST_DOORBELL_EVENTS,
  ...OPENCODE_RETRY_END_EVENTS,
  "session.step.failed",
  "session.compaction.started",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.tool.called",
  "session.tool.progress",
  "session.tool.success",
  "session.tool.failed",
  "session.text.ended",
  "session.usage.updated",
];
