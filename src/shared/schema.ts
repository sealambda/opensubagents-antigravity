// SPDX-License-Identifier: MPL-2.0
import { z } from "zod";
import { MAX_WAIT_MS, MAX_WAIT_TIMEOUT_SECONDS } from "./constants.js";

/**
 * Single Source of Truth for all wire contracts (MCP server validation,
 * structured tool outputs, and browser MCP App decoding). Zero Node/Effect imports.
 */

export const RunStateSchema = z.enum([
  "running",
  "retrying",
  "succeeded",
  "failed",
  "interrupted",
  "needs_input",
]);
export type RunState = z.infer<typeof RunStateSchema>;

export const RetryViewSchema = z.object({
  attempt: z.number().int().positive(),
  at: z.number(),
  message: z.string(),
  type: z.string(),
  status: z.number().int().optional(),
});
export type RetryView = z.infer<typeof RetryViewSchema>;

export const ToolCallStatusSchema = z.enum([
  "pending",
  "streaming",
  "running",
  "completed",
  "error",
]);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const FileDiffViewSchema = z.object({
  file: z.string(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
  patch: z.string(),
  fileUri: z.string().nullable().optional(),
  clipped: z.boolean().optional(),
});
export type FileDiffView = z.infer<typeof FileDiffViewSchema>;

export const ToolCallViewSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: ToolCallStatusSchema,
  summary: z.string(),
  input: z.string().optional(),
  output: z.string().optional(),
  error: z.string().optional(),
  patches: z.array(FileDiffViewSchema).optional(),
  clipped: z.boolean().optional(),
  upstreamTruncated: z.boolean().optional(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
});
export type ToolCallView = z.infer<typeof ToolCallViewSchema>;

export const TurnUserPartSchema = z.object({
  type: z.literal("user"),
  id: z.string(),
  text: z.string(),
  createdAt: z.number().optional(),
  queued: z.boolean().optional(),
  clipped: z.boolean().optional(),
});
export type TurnUserPart = z.infer<typeof TurnUserPartSchema>;

export const TurnTextPartSchema = z.object({
  type: z.literal("text"),
  id: z.string(),
  text: z.string(),
  clipped: z.boolean().optional(),
});

export const TurnToolPartSchema = z.object({
  type: z.literal("tool"),
  id: z.string(),
  tool: ToolCallViewSchema,
});

export const TurnNoticePartSchema = z.object({
  type: z.literal("notice"),
  id: z.string(),
  level: z.enum(["info", "error"]),
  text: z.string(),
});
export type TurnNoticePart = z.infer<typeof TurnNoticePartSchema>;

export const TurnPartSchema = z.discriminatedUnion("type", [
  TurnUserPartSchema,
  TurnTextPartSchema,
  TurnToolPartSchema,
  TurnNoticePartSchema,
]);
export type TurnPart = z.infer<typeof TurnPartSchema>;

export const TurnOutlineSchema = z.object({
  messageID: z.string(),
  preview: z.string(),
  startedAt: z.number(),
  state: RunStateSchema,
});
export type TurnOutline = z.infer<typeof TurnOutlineSchema>;

export const TokenUsageViewSchema = z.object({
  input: z.number(),
  output: z.number(),
  reasoning: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
});
export type TokenUsageView = z.infer<typeof TokenUsageViewSchema>;

export const PendingPermissionViewSchema = z.object({
  id: z.string(),
  action: z.string(),
  resource: z.string(),
  message: z.string().optional(),
  sourceMessageID: z.string().optional(),
});
export type PendingPermissionView = z.infer<typeof PendingPermissionViewSchema>;

export const PendingFormViewSchema = z.object({
  id: z.string(),
  title: z.string(),
  description: z.string().optional(),
  sourceMessageID: z.string().optional(),
});
export type PendingFormView = z.infer<typeof PendingFormViewSchema>;

export const SessionSummarySchema = z.object({
  sessionID: z.string(),
  title: z.string(),
  directory: z.string(),
  model: z.string().optional(),
  state: RunStateSchema,
  error: z.string().optional(),
  createdAt: z.number(),
  activityAt: z.number(),
  updatedAt: z.number(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const StartInputSchema = z.object({
  prompt: z.string().min(1).describe("Task for the OpenCode subagent"),
  directory: z.string().min(1).describe("Absolute path of the project directory"),
  title: z
    .string()
    .min(1)
    .optional()
    .describe("Optional short 2-6 word label for a new session; omit to let OpenCode auto-name it"),
  model: z.string().min(1).optional().describe("provider/model[#variant]; new sessions only"),
  agent: z.string().min(1).optional().describe("Agent for a new session"),
  sessionID: z
    .string()
    .min(1)
    .optional()
    .describe("Continue an existing managed session instead of creating one"),
  clientTurnID: z
    .string()
    .startsWith("msg_")
    .optional()
    .describe(
      "Optional idempotency ID (must start with msg_), one per task. While OpenCode holds the prompt, queued or delivered, repeating the same call reuses the session and turn, and a changed prompt fails with PromptMismatchError. Cancelling a queued prompt deletes it, so reusing its ID then starts a new turn.",
    ),
});
export type StartInput = z.infer<typeof StartInputSchema>;

export const StartOutputSchema = z.object({
  sessionID: z.string(),
  messageID: z.string(),
  state: RunStateSchema,
  /** The turn read back under a `clientTurnID` is still waiting in the inbox. */
  queued: z.boolean().optional(),
  model: z.string(),
  directory: z.string(),
  startedAt: z.number(),
  conversationID: z.string().optional(),
  ownerConversationID: z.string().optional(),
});
export type StartOutput = z.infer<typeof StartOutputSchema>;

export const StatusInputSchema = z.object({
  sessionID: z
    .string()
    .min(1)
    .optional()
    .describe("OpenCode session ID; omit to list sessions in this conversation"),
  messageID: z.string().min(1).optional().describe("Turn ID returned by start"),
  conversationID: z
    .string()
    .min(1)
    .optional()
    .describe("Conversation scope echoed by the UI when the host omits _meta"),
  watch: z
    .boolean()
    .optional()
    .describe("Combined side-pane watch returning scoped sessions and optional selected detail"),
  afterVersion: z
    .string()
    .min(1)
    .optional()
    .describe("Previous detail or list snapshot version for SSE short long-polling"),
  afterListVersion: z
    .string()
    .min(1)
    .optional()
    .describe("Previous session-list version for combined side-pane watch"),
  toolID: z
    .string()
    .min(1)
    .optional()
    .describe("Load one tool call's full input/output/patches on demand"),
  waitMs: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(`Max ms to wait for a change when version matches (clamped to ${MAX_WAIT_MS})`),
  includeDiff: z
    .boolean()
    .optional()
    .describe("Include net changed files and patches (default true)"),
  maxBytes: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Maximum serialized byte budget for detail or tool payload (clamped to 4096..900000)",
    ),
});
export type StatusInput = z.infer<typeof StatusInputSchema>;

export const StatusDetailOutputSchema = z.object({
  mode: z.literal("detail"),
  sessionID: z.string(),
  messageID: z.string().nullable(),
  turnToken: z.string().min(1).optional(),
  title: z.string(),
  conversationID: z.string().optional(),
  ownerConversationID: z.string().optional(),
  version: z.string(),
  unchanged: z.boolean(),
  state: RunStateSchema,
  queued: z.boolean(),
  model: z.string().optional(),
  directory: z.string(),
  workspaceUri: z.string().optional(),
  startedAt: z.number(),
  completedAt: z.number().optional(),
  updatedAt: z.number(),
  parts: z.array(TurnPartSchema),
  tools: z.array(ToolCallViewSchema),
  omittedToolCount: z.number().optional(),
  diffs: z.array(FileDiffViewSchema),
  omittedDiffCount: z.number().optional(),
  diffFailed: z.boolean(),
  text: z.string(),
  textClipped: z.boolean().optional(),
  pendingPermissions: z.array(PendingPermissionViewSchema),
  omittedPermissionCount: z.number().optional(),
  pendingForms: z.array(PendingFormViewSchema),
  omittedFormCount: z.number().optional(),
  tokens: TokenUsageViewSchema,
  cost: z.number(),
  retry: RetryViewSchema.optional(),
  error: z.string().nullable(),
  errorStatus: z.number().int().optional(),
  turns: z.array(TurnOutlineSchema).optional(),
  omittedTurnCount: z.number().optional(),
  truncated: z.boolean(),
});
export type StatusDetailOutput = z.infer<typeof StatusDetailOutputSchema>;

export const StatusListOutputSchema = z.object({
  mode: z.literal("list"),
  scoped: z.boolean(),
  conversationID: z.string().optional(),
  version: z.string(),
  unchanged: z.boolean(),
  sessions: z.array(SessionSummarySchema),
});
export type StatusListOutput = z.infer<typeof StatusListOutputSchema>;

export const StatusWatchOutputSchema = z.object({
  mode: z.literal("watch"),
  scoped: z.boolean(),
  conversationID: z.string().optional(),
  listVersion: z.string(),
  detailVersion: z.string().optional(),
  listChanged: z.boolean(),
  detailChanged: z.boolean(),
  unchanged: z.boolean(),
  sessions: z.array(SessionSummarySchema).optional(),
  detail: StatusDetailOutputSchema.optional(),
});
export type StatusWatchOutput = z.infer<typeof StatusWatchOutputSchema>;

export const StatusToolOutputSchema = z.object({
  mode: z.literal("tool"),
  sessionID: z.string(),
  messageID: z.string().nullable(),
  conversationID: z.string().optional(),
  workspaceUri: z.string().optional(),
  tool: ToolCallViewSchema,
});
export type StatusToolOutput = z.infer<typeof StatusToolOutputSchema>;

export const StatusOutputSchema = z.discriminatedUnion("mode", [
  StatusDetailOutputSchema,
  StatusListOutputSchema,
  StatusWatchOutputSchema,
  StatusToolOutputSchema,
]);
export type StatusOutput = z.infer<typeof StatusOutputSchema>;

export const WaitInputSchema = z.object({
  sessionID: z.string().min(1).describe("OpenCode session ID returned by start"),
  messageID: z.string().min(1).optional().describe("Turn ID returned by start"),
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(MAX_WAIT_TIMEOUT_SECONDS)
    .optional()
    .describe(`Default 3000, max ${MAX_WAIT_TIMEOUT_SECONDS}`),
  includeDiff: z.boolean().optional().describe("Include file diffs (default true)"),
  afterRetryAt: z
    .number()
    .optional()
    .describe(
      "Resume waiting past a stalled retry scheduled at this epoch ms (from a prior retrying wakeup)",
    ),
});
export type WaitInput = z.infer<typeof WaitInputSchema>;

export const WaitOutputSchema = z.object({
  sessionID: z.string(),
  messageID: z.string().nullable(),
  state: RunStateSchema,
  queued: z.boolean(),
  timedOut: z.boolean(),
  directory: z.string(),
  model: z.string().optional(),
  text: z.string(),
  tools: z.array(ToolCallViewSchema),
  omittedToolCount: z.number().optional(),
  diffs: z.array(FileDiffViewSchema),
  omittedDiffCount: z.number().optional(),
  diffFailed: z.boolean(),
  pendingPermissions: z.array(PendingPermissionViewSchema),
  omittedPermissionCount: z.number().optional(),
  pendingForms: z.array(PendingFormViewSchema),
  omittedFormCount: z.number().optional(),
  tokens: TokenUsageViewSchema,
  cost: z.number(),
  retry: RetryViewSchema.optional(),
  error: z.string().nullable(),
  errorStatus: z.number().int().optional(),
  truncated: z.boolean(),
});
export type WaitOutput = z.infer<typeof WaitOutputSchema>;

export const CancelInputSchema = z.object({
  sessionID: z.string().min(1).describe("OpenCode session ID returned by start"),
  messageID: z.string().min(1).describe("Turn ID returned by start"),
  expectedTurnToken: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Optional turnToken from status; returns stale_turn if a different prompt reused the same messageID.",
    ),
});
export type CancelInput = z.infer<typeof CancelInputSchema>;

export const CancelOutcomeSchema = z.enum([
  "interrupted",
  "interrupt_requested",
  "already_completed",
  "stale_turn",
]);
export type CancelOutcome = z.infer<typeof CancelOutcomeSchema>;

export const CancelOutputSchema = z.object({
  sessionID: z.string(),
  messageID: z.string(),
  outcome: CancelOutcomeSchema,
  state: RunStateSchema,
});
export type CancelOutput = z.infer<typeof CancelOutputSchema>;
