// SPDX-License-Identifier: MPL-2.0
import type { Effect } from "effect";
import { Context } from "effect";
import type {
  OpenCodeServiceError,
  SessionNotFoundError,
  UpstreamProtocolError,
} from "../server/errors.js";
import type { DoorbellEventType } from "./constants.js";
import type {
  FileDiffView,
  PendingFormView,
  PendingPermissionView,
  RetryView,
  SessionSummary,
  TokenUsageView,
  ToolCallView,
  TurnPart,
} from "./schema.js";

export interface ModelSpec {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export interface PermissionRule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

export interface RawSession {
  readonly id: string;
  readonly title: string;
  readonly directory: string;
  readonly model?: string;
  readonly managedBy?: string;
  readonly rootConversationID?: string;
  readonly parentID?: string;
  readonly fork?: boolean;
  readonly outcome?: "succeeded" | "failed" | "interrupted";
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly busyAt?: number;
  readonly idleAt?: number;
  readonly tokens: TokenUsageView;
  readonly cost: number;
}

/** What OpenCode holds of a prompt, which tells a retry from another prompt under its ID. */
export interface HeldPrompt {
  readonly promptText?: string;
  /** The hash this plugin stored with the prompt; absent for any other one. */
  readonly promptHash?: string;
}

export interface RawTurnMessage extends HeldPrompt {
  readonly id: string;
  readonly type: string;
  readonly outcome?: "succeeded" | "failed" | "interrupted";
  /** For a prompt, when it was delivered rather than sent. */
  readonly createdAt?: number;
  /** When a delivered prompt was sent; known only for the ones this plugin sent. */
  readonly sentAt?: number;
  /** Where a `location-switched` message moved the session. */
  readonly directory?: string | undefined;
  /** Where it moved the session from, if OpenCode recorded that. */
  readonly previousDirectory?: string | undefined;
  readonly parts: readonly TurnPart[];
  readonly tools: readonly ToolCallView[];
  readonly text: string;
  readonly retry?: RetryView;
  readonly error?: string;
  readonly errorStatus?: number;
  readonly completedAt?: number;
  readonly finish?: string;
  readonly compactionStatus?: "running" | "completed" | "failed";
  readonly outputTruncated?: boolean;
}

export interface RawInboxItem extends HeldPrompt {
  readonly id: string;
  readonly type: string;
  readonly createdAt: number;
  /** When a waiting prompt was sent; known only for the ones this plugin sent. */
  readonly sentAt?: number;
  /** Where a waiting `move` takes the session. */
  readonly directory?: string | undefined;
}

export interface RawGatewayEvent {
  readonly type: string;
  readonly sessionID?: string;
}

export interface ListMessagesOptions {
  /** When true, return full tool input/output without the 8,000-char preview clip. */
  readonly fullToolIO?: boolean;
  /** Optional turn ID hint so historical turns do not incur full patch/realpath conversion. */
  readonly targetMessageID?: string;
  /** Optional tool ID hint so only that tool call skips preview clipping. */
  readonly targetToolID?: string;
}

export interface OpenCodeGatewayApi {
  readonly defaultModel: (
    directory: string,
  ) => Effect.Effect<string | null, OpenCodeServiceError | UpstreamProtocolError>;
  /**
   * Lists managed sessions belonging to `conversationID`, returning all active sessions (including
   * those beyond the 1,000-session global history scan via `session.active`), every `needs_input`
   * session discovered within the scanned history, plus up to `completedLimit` finished sessions.
   */
  readonly listSessions: (
    completedLimit: number,
    conversationID: string,
  ) => Effect.Effect<readonly SessionSummary[], OpenCodeServiceError | UpstreamProtocolError>;
  readonly getSession: (
    sessionID: string,
  ) => Effect.Effect<
    RawSession,
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  /** Whether OpenCode is executing the session now, the handover to a waiting prompt included. */
  readonly isSessionActive: (
    sessionID: string,
  ) => Effect.Effect<boolean, OpenCodeServiceError | UpstreamProtocolError>;
  readonly createSession: (input: {
    /** A session that already has this ID is returned unchanged. */
    readonly id?: string;
    readonly directory: string;
    readonly agent: string;
    readonly model: ModelSpec;
    /** Omit to let OpenCode auto-generate the session title. */
    readonly title?: string;
    readonly permissions: readonly PermissionRule[];
    readonly metadata: Readonly<Record<string, string>>;
  }) => Effect.Effect<RawSession, OpenCodeServiceError | UpstreamProtocolError>;
  readonly sendPrompt: (input: {
    readonly sessionID: string;
    readonly text: string;
    readonly id?: string;
    readonly metadata?: Readonly<Record<string, string | number>>;
  }) => Effect.Effect<
    HeldPrompt & {
      readonly messageID: string;
      readonly promptText: string;
      /** The send time the admitted prompt holds: the original's when its ID was used before. */
      readonly sentAt?: number;
    },
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  readonly listMessages: (
    sessionID: string,
    workspaceDir?: string,
    options?: ListMessagesOptions,
  ) => Effect.Effect<
    readonly RawTurnMessage[],
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  readonly listInbox: (
    sessionID: string,
  ) => Effect.Effect<
    readonly RawInboxItem[],
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  readonly cancelInbox: (
    sessionID: string,
    inboxID: string,
  ) => Effect.Effect<void, OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError>;
  readonly listPermissions: (
    sessionID: string,
  ) => Effect.Effect<
    readonly PendingPermissionView[],
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  readonly listForms: (
    sessionID: string,
  ) => Effect.Effect<
    readonly PendingFormView[],
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  readonly getDiff: (
    sessionID: string,
    /** Where the turn ran; without it the diffs have no file links. */
    workspaceDir: string | undefined,
    fromMessageID?: string,
    contextLines?: number,
  ) => Effect.Effect<
    readonly FileDiffView[],
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  readonly interruptSession: (
    sessionID: string,
  ) => Effect.Effect<
    { readonly interrupted: boolean },
    OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError
  >;
  /**
   * Opens an abortable SSE subscription. Must invoke `onEvent({ type: "server.connected" })`
   * once subscribed so callers can safely perform a compensating post-subscribe read.
   */
  readonly subscribeEvents: (
    types: readonly DoorbellEventType[],
    signal: AbortSignal,
    onEvent: (event: RawGatewayEvent) => void,
  ) => Effect.Effect<void, OpenCodeServiceError | UpstreamProtocolError>;
}

export class OpenCodeGateway extends Context.Service<OpenCodeGateway, OpenCodeGatewayApi>()(
  "OpenCodeGateway",
) {}
