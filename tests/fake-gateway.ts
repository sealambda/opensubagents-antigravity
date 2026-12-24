// SPDX-License-Identifier: MPL-2.0
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Clock, Effect } from "effect";
import {
  type OpenCodeServiceError,
  SessionNotFoundError,
  type UpstreamProtocolError,
} from "../src/server/errors.js";
import { belongsToConversation, summaryState } from "../src/server/validation.js";
import {
  MANAGED_BY_KEY,
  MANAGED_BY_VALUE,
  PROMPT_HASH_METADATA_KEY,
  ROOT_CONVERSATION_METADATA_KEY,
  SENT_AT_METADATA_KEY,
} from "../src/shared/constants.js";
import type {
  HeldPrompt,
  ListMessagesOptions,
  OpenCodeGatewayApi,
  RawGatewayEvent,
  RawInboxItem,
  RawSession,
  RawTurnMessage,
} from "../src/shared/contracts.js";
import type {
  FileDiffView,
  PendingFormView,
  PendingPermissionView,
  TokenUsageView,
  ToolCallView,
  TurnPart,
} from "../src/shared/schema.js";

export const TOKENS: TokenUsageView = {
  input: 1200,
  output: 340,
  reasoning: 56,
  cacheRead: 800,
  cacheWrite: 90,
};
export const COST = 0.0425;

interface QueuedPrompt extends RawInboxItem {
  readonly text: string;
}

interface SessionRecord {
  session: RawSession;
  messages: RawTurnMessage[];
  inbox: QueuedPrompt[];
  permissions: PendingPermissionView[];
  forms: PendingFormView[];
  diffs: FileDiffView[];
}

interface Reply {
  readonly text: string;
  readonly tools?: readonly ToolCallView[];
  readonly outputTruncated?: boolean;
  /** Overrides the default of the text followed by the tool calls. */
  readonly parts?: readonly TurnPart[];
}

type CreateSessionInput = Parameters<OpenCodeGatewayApi["createSession"]>[0];
type SendPromptInput = Parameters<OpenCodeGatewayApi["sendPrompt"]>[0];
type Outcome = NonNullable<RawSession["outcome"]>;

interface DiffRequest {
  readonly sessionID: string;
  readonly from: string | undefined;
  readonly context: number | undefined;
}

interface MessageRequest {
  readonly sessionID: string;
  readonly workspaceDir: string | undefined;
  readonly options: ListMessagesOptions | undefined;
}

/**
 * In-memory OpenCode server: prompts wait in an inbox until delivered, messages are chronological
 * and a turn ends with an `idle` marker.
 */
export class FakeGateway implements OpenCodeGatewayApi {
  defaultModelId: string | null = "anthropic/claude-sonnet-5-6";
  /** Leave prompts in the inbox, as while the session is busy. */
  queuePrompts = false;
  promptError: OpenCodeServiceError | UpstreamProtocolError | undefined;
  archiveError: OpenCodeServiceError | SessionNotFoundError | UpstreamProtocolError | undefined;
  /** Accepts the prompt, then fails with this, as when the response is lost. */
  promptResponseError: OpenCodeServiceError | undefined;
  /** Rewrites the admitted text, as an OpenCode `prompt` hook can. */
  rewritePrompt: ((text: string) => string) | undefined;
  /** Holds a prompt back until it resolves. */
  onPrompt: ((input: SendPromptInput) => Promise<void>) | undefined;
  /** Runs once, after the next inbox read has taken its snapshot. */
  afterInboxRead: (() => void) | undefined;
  /** The same for the next message read. */
  afterMessageRead: (() => void) | undefined;
  /** And for the next session read. */
  afterSessionRead: (() => void) | undefined;
  /** Message and permission reads that never answer. */
  hangMessages = false;
  hangPermissions = false;
  subscriptionError: UpstreamProtocolError | undefined;
  diffError: UpstreamProtocolError | undefined;
  /** Diff reads that never answer. */
  hangDiffs = false;
  /** Fails the next message read only, as while the service restarts. */
  messageError: OpenCodeServiceError | undefined;
  /** What `interrupt` answers when nothing is running. */
  nothingToInterrupt = false;
  /** Runs instead of the interruption, e.g. to finish the turn just before it lands. */
  onInterrupt: ((sessionID: string) => void) | undefined;
  /** Runs before an inbox cancellation, e.g. to deliver the prompt first. */
  onCancelInbox: ((sessionID: string, inboxID: string) => void) | undefined;
  readonly created: CreateSessionInput[] = [];
  readonly prompts: SendPromptInput[] = [];
  readonly interrupts: string[] = [];
  readonly cancelledInbox: string[] = [];
  readonly diffRequests: DiffRequest[] = [];
  readonly defaultModelCalls: string[] = [];
  readonly listRequests: { readonly limit: number; readonly conversationID: string }[] = [];
  readonly messageRequests: MessageRequest[] = [];
  readonly signals: AbortSignal[] = [];

  private readonly records = new Map<string, SessionRecord>();
  /** The `promptHash` metadata each prompt was admitted with. */
  private readonly promptHashes = new Map<string, string>();
  private readonly sentAt = new Map<string, number>();
  /** The sessions OpenCode is executing, as `session.active` lists them. */
  private readonly active = new Set<string>();
  private readonly listeners = new Set<(event: RawGatewayEvent) => void>();
  private subscriptionWaiters: (() => void)[] = [];
  private sequence = 0;
  private clock = Date.now();

  addSession(
    directory: string,
    {
      model = "anthropic/claude-sonnet-5-6",
      managedBy = MANAGED_BY_VALUE,
      title,
      rootConversationID,
      parentID,
      fork,
      id = this.nextID("ses"),
    }: {
      model?: string;
      managedBy?: string | null;
      title?: string;
      rootConversationID?: string | undefined;
      parentID?: string;
      fork?: boolean;
      id?: string | undefined;
    } = {},
  ): string {
    const now = this.tick();
    this.records.set(id, {
      session: {
        id,
        title: title ?? `Session ${id}`,
        directory,
        model,
        ...(managedBy === null ? {} : { managedBy }),
        ...(rootConversationID === undefined ? {} : { rootConversationID }),
        ...(parentID === undefined ? {} : { parentID }),
        ...(fork === undefined ? {} : { fork }),
        createdAt: now,
        updatedAt: now,
        tokens: TOKENS,
        cost: COST,
      },
      messages: [],
      inbox: [],
      permissions: [],
      forms: [],
      diffs: [],
    });
    return id;
  }

  enqueueTurn(sessionID: string, text = "do the work", id = this.nextID("msg")): string {
    this.record(sessionID).inbox.push({ id, type: "user", createdAt: this.tick(), text });
    return id;
  }

  deliverTurn(sessionID: string, inboxID: string): void {
    const record = this.record(sessionID);
    const item = record.inbox.find((queued) => queued.id === inboxID);
    if (item === undefined) throw new Error(`FakeGateway has no queued prompt ${inboxID}`);
    record.inbox = record.inbox.filter((queued) => queued !== item);
    this.beginTurn(sessionID, item.text, item.id);
  }

  beginTurn(sessionID: string, text = "do the work", id = this.nextID("msg")): string {
    const record = this.record(sessionID);
    const now = this.tick();
    record.messages.push({
      id,
      type: "user",
      createdAt: now,
      ...this.sentAtOf(id),
      parts: [],
      tools: [],
      text,
    });
    record.session = { ...record.session, busyAt: now, updatedAt: now };
    this.active.add(sessionID);
    return id;
  }

  /** An execution that has started and recorded no message yet. */
  startExecution(sessionID: string): void {
    const record = this.record(sessionID);
    record.session = { ...record.session, busyAt: this.tick() };
    this.active.add(sessionID);
  }

  /** Keeps a session active past its `idle` marker, as while it hands over to a waiting turn. */
  setActive(sessionID: string, active: boolean): void {
    this.record(sessionID);
    if (active) this.active.add(sessionID);
    else this.active.delete(sessionID);
  }

  /** Restarts the session in the millisecond its last execution ended, before it shows as active. */
  restartAtIdle(sessionID: string): void {
    const record = this.record(sessionID);
    const { idleAt } = record.session;
    if (idleAt === undefined) throw new Error("FakeGateway has no ended execution to restart");
    record.session = { ...record.session, busyAt: idleAt };
  }

  /** A message OpenCode adds itself, which starts or joins an execution without a prompt. */
  addSynthetic(sessionID: string): void {
    this.record(sessionID).messages.push({
      id: this.nextID("msg"),
      type: "synthetic",
      createdAt: this.tick(),
      parts: [],
      tools: [],
      text: "",
    });
  }

  /** A move waiting in the inbox; without a directory, as an unreadable one. */
  enqueueMove(sessionID: string, directory: string | undefined): void {
    this.record(sessionID).inbox.push({
      id: this.nextID("msg"),
      type: "move",
      createdAt: this.tick(),
      directory,
      text: "",
    });
  }

  /** Applies the waiting move, as OpenCode does between two turns. */
  deliverMove(sessionID: string): void {
    const record = this.record(sessionID);
    const move = record.inbox.find((item) => item.type === "move");
    if (move?.directory === undefined) throw new Error("FakeGateway has no move to deliver");
    record.inbox = record.inbox.filter((item) => item !== move);
    this.switchLocation(sessionID, move.directory);
  }

  /** The send time of a prompt added by hand: call it before the prompt is delivered. */
  setSentAt(promptID: string, sentAt: number): void {
    this.sentAt.set(promptID, sentAt);
  }

  /** Removes the plugin's ownership marker, as another client can. */
  disown(sessionID: string): void {
    const record = this.record(sessionID);
    const { managedBy, ...session } = record.session;
    record.session = session;
  }

  /** Returns the assistant message ID, which permission requests point back to. */
  reply(sessionID: string, reply: Reply): string {
    const record = this.record(sessionID);
    const now = this.tick();
    const id = this.nextID("msg");
    record.messages.push({
      id,
      type: "assistant",
      createdAt: now,
      parts: reply.parts ?? [
        ...(reply.text === ""
          ? []
          : [{ type: "text" as const, id: `${id}:text`, text: reply.text }]),
        ...(reply.tools ?? []).map((tool) => ({ type: "tool" as const, id: tool.id, tool })),
      ],
      tools: reply.tools ?? [],
      text: reply.text,
      ...(reply.outputTruncated ? { outputTruncated: true } : {}),
    });
    record.session = { ...record.session, updatedAt: now };
    return id;
  }

  finishTurn(sessionID: string, outcome: Outcome = "succeeded", error?: string): void {
    const record = this.record(sessionID);
    const now = this.tick();
    record.messages.push({
      id: this.nextID("msg"),
      type: "idle",
      outcome,
      createdAt: now,
      parts: [],
      tools: [],
      text: "",
      ...(error === undefined ? {} : { error }),
    });
    record.session = { ...record.session, outcome, idleAt: now, updatedAt: now };
    this.active.delete(sessionID);
  }

  askPermission(sessionID: string, permission: PendingPermissionView): void {
    this.record(sessionID).permissions.push(permission);
  }

  askForm(sessionID: string, form: PendingFormView): void {
    this.record(sessionID).forms.push(form);
  }

  setDiffs(sessionID: string, diffs: FileDiffView[]): void {
    this.record(sessionID).diffs = diffs;
  }

  moveSession(sessionID: string, directory: string): void {
    const record = this.record(sessionID);
    record.session = { ...record.session, directory };
  }

  /** A move as the server records it: the session changes and a `location-switched` message says so. */
  switchLocation(sessionID: string, directory: string, { recordPrevious = true } = {}): void {
    const record = this.record(sessionID);
    const previousDirectory = record.session.directory;
    record.messages.push({
      id: this.nextID("msg"),
      type: "location-switched",
      createdAt: this.tick(),
      directory,
      ...(recordPrevious ? { previousDirectory } : {}),
      parts: [],
      tools: [],
      text: "",
    });
    this.moveSession(sessionID, directory);
  }

  deleteSession(sessionID: string): void {
    this.record(sessionID);
    this.records.delete(sessionID);
    this.active.delete(sessionID);
  }

  emit(type: string, sessionID: string): void {
    for (const listener of this.listeners) listener({ type, sessionID });
  }

  /** Resolves when the next event subscription opens; call it before the code under test. */
  nextSubscription(): Promise<void> {
    return new Promise((resolve) => this.subscriptionWaiters.push(resolve));
  }

  openSubscriptions(): number {
    return this.listeners.size;
  }

  readonly defaultModel: OpenCodeGatewayApi["defaultModel"] = (directory) =>
    Effect.sync(() => {
      this.defaultModelCalls.push(directory);
      return this.defaultModelId;
    });

  readonly listSessions: OpenCodeGatewayApi["listSessions"] = (limit, conversationID) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      this.listRequests.push({ limit, conversationID });
      return [...this.records.values()]
        .filter(({ session }) => belongsToConversation(session, conversationID))
        .map(({ session, inbox, permissions, forms }) => {
          const queued = inbox.filter(({ type }) => type === "user").map((item) => item.createdAt);
          return {
            sessionID: session.id,
            title: session.title,
            directory: session.directory,
            ...(session.model === undefined ? {} : { model: session.model }),
            state: summaryState(
              session,
              permissions.length + forms.length > 0,
              this.active.has(session.id),
              queued.length === 0 ? undefined : Math.max(...queued),
              now,
            ),
            createdAt: session.createdAt,
            activityAt: session.idleAt ?? session.updatedAt,
            updatedAt: session.updatedAt,
          };
        });
    });

  readonly isSessionActive: OpenCodeGatewayApi["isSessionActive"] = (sessionID) =>
    Effect.sync(() => this.active.has(sessionID));

  readonly getSession: OpenCodeGatewayApi["getSession"] = (sessionID) =>
    this.lookup(sessionID).pipe(
      Effect.map((record) => {
        const { session } = record;
        const after = this.afterSessionRead;
        this.afterSessionRead = undefined;
        after?.();
        return session;
      }),
    );

  readonly archived: string[] = [];

  /** Like the server, returns an existing session unchanged when its ID is named again. */
  readonly createSession: OpenCodeGatewayApi["createSession"] = (input) =>
    Effect.sync(() => {
      this.created.push(input);
      const existing = input.id === undefined ? undefined : this.records.get(input.id);
      if (existing) return existing.session;
      const { providerID, id, variant } = input.model;
      const suffix = variant === undefined ? "" : `#${variant}`;
      const sessionID = this.addSession(input.directory, {
        id: input.id,
        model: `${providerID}/${id}${suffix}`,
        managedBy: input.metadata[MANAGED_BY_KEY] ?? null,
        rootConversationID: input.metadata[ROOT_CONVERSATION_METADATA_KEY],
      });
      return this.record(sessionID).session;
    });

  readonly archiveSession: OpenCodeGatewayApi["archiveSession"] = (sessionID) =>
    Effect.suspend(() => {
      if (this.archiveError) return Effect.fail(this.archiveError);
      return this.lookup(sessionID).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            this.archived.push(sessionID);
          }),
        ),
        Effect.asVoid,
      );
    });

  readonly sendPrompt: OpenCodeGatewayApi["sendPrompt"] = (input) =>
    Effect.suspend(() => {
      this.prompts.push(input);
      if (this.promptError) return Effect.fail(this.promptError);
      const accept = Effect.suspend(() => {
        const { messages, inbox } = this.record(input.sessionID);
        const open = this.queuePrompts ? this.enqueueTurn : this.beginTurn;
        // Like the server, the same ID again returns the original prompt instead of a second one.
        const original = [...messages, ...inbox].find((item) => item.id === input.id);
        const text = this.rewritePrompt?.(input.text) ?? input.text;
        // Like the server, the metadata stays with the prompt from the inbox to its message.
        const sentAt = input.metadata?.[SENT_AT_METADATA_KEY];
        if (original === undefined && input.id !== undefined && typeof sentAt === "number") {
          this.sentAt.set(input.id, sentAt);
        }
        const messageID = original?.id ?? open.call(this, input.sessionID, text, input.id);
        const sent = input.metadata?.[PROMPT_HASH_METADATA_KEY];
        if (original === undefined && typeof sent === "string") {
          this.promptHashes.set(messageID, sent);
        }
        const promptText = original?.text ?? text;
        const promptHash = this.promptHashes.get(messageID);
        return this.promptResponseError
          ? Effect.fail(this.promptResponseError)
          : Effect.succeed({
              messageID,
              promptText,
              ...(promptHash === undefined ? {} : { promptHash }),
              ...this.sentAtOf(messageID),
            });
      });
      const held = this.onPrompt?.(input);
      return held ? Effect.promise(() => held).pipe(Effect.andThen(accept)) : accept;
    });

  readonly listMessages: OpenCodeGatewayApi["listMessages"] = (sessionID, workspaceDir, options) =>
    Effect.suspend((): ReturnType<OpenCodeGatewayApi["listMessages"]> => {
      this.messageRequests.push({ sessionID, workspaceDir, options });
      if (this.hangMessages) return Effect.never;
      const error = this.messageError;
      this.messageError = undefined;
      return error
        ? Effect.fail(error)
        : this.lookup(sessionID).pipe(
            Effect.map((record) => {
              const messages = record.messages.map((message) =>
                message.type === "user"
                  ? { ...message, ...this.heldPromptOf(message.id, message.text) }
                  : message,
              );
              const after = this.afterMessageRead;
              this.afterMessageRead = undefined;
              after?.();
              return messages;
            }),
          );
    });

  readonly listInbox: OpenCodeGatewayApi["listInbox"] = (sessionID) =>
    this.lookup(sessionID).pipe(
      Effect.map((record) => {
        const items = record.inbox.map(({ id, type, createdAt, directory, text }) => ({
          id,
          type,
          createdAt,
          ...(type === "move" ? { directory } : {}),
          ...(type === "user" ? this.heldPromptOf(id, text) : {}),
          ...this.sentAtOf(id),
        }));
        const after = this.afterInboxRead;
        this.afterInboxRead = undefined;
        after?.();
        return items;
      }),
    );

  /** Like the server, succeeds without doing anything once the prompt has left the inbox. */
  readonly cancelInbox: OpenCodeGatewayApi["cancelInbox"] = (sessionID, inboxID) =>
    this.lookup(sessionID).pipe(
      Effect.andThen((record) =>
        Effect.sync(() => {
          this.onCancelInbox?.(sessionID, inboxID);
          this.cancelledInbox.push(inboxID);
          record.inbox = record.inbox.filter((item) => item.id !== inboxID);
          // Like the server, the metadata goes with the prompt.
          this.promptHashes.delete(inboxID);
          this.sentAt.delete(inboxID);
        }),
      ),
    );

  /** Like the gateway, a session that no longer exists has no pending requests. */
  readonly listPermissions: OpenCodeGatewayApi["listPermissions"] = (sessionID) =>
    Effect.suspend(() =>
      this.hangPermissions
        ? Effect.never
        : Effect.succeed([...(this.records.get(sessionID)?.permissions ?? [])]),
    );

  readonly listForms: OpenCodeGatewayApi["listForms"] = (sessionID) =>
    Effect.sync(() => [...(this.records.get(sessionID)?.forms ?? [])]);

  readonly getDiff: OpenCodeGatewayApi["getDiff"] = (sessionID, workspaceDir, from, context) =>
    this.lookup(sessionID).pipe(
      Effect.andThen((record) => {
        this.diffRequests.push({ sessionID, from, context });
        if (this.hangDiffs) return Effect.never;
        if (this.diffError) return Effect.fail(this.diffError);
        return Effect.succeed(
          record.diffs.map((diff) => ({
            fileUri:
              workspaceDir === undefined ? null : pathToFileURL(join(workspaceDir, diff.file)).href,
            ...diff,
          })),
        );
      }),
    );

  readonly interruptSession: OpenCodeGatewayApi["interruptSession"] = (sessionID) =>
    Effect.sync(() => {
      this.interrupts.push(sessionID);
      if (this.onInterrupt) this.onInterrupt(sessionID);
      else if (!this.nothingToInterrupt) this.finishTurn(sessionID, "interrupted");
      return { interrupted: !this.nothingToInterrupt };
    });

  readonly subscribeEvents: OpenCodeGatewayApi["subscribeEvents"] = (types, signal, onEvent) =>
    Effect.callback<void, UpstreamProtocolError>((resume) => {
      this.signals.push(signal);
      if (this.subscriptionError) {
        resume(Effect.fail(this.subscriptionError));
        return;
      }
      if (signal.aborted) {
        resume(Effect.void);
        return;
      }
      const subscribed = new Set<string>(types);
      const listener = (event: RawGatewayEvent) => {
        if (subscribed.has(event.type)) onEvent(event);
      };
      const close = () => {
        this.listeners.delete(listener);
        resume(Effect.void);
      };
      this.listeners.add(listener);
      signal.addEventListener("abort", close, { once: true });
      for (const resolve of this.subscriptionWaiters.splice(0)) resolve();
      // The real client replays this to every new subscriber, whatever the type filter.
      onEvent({ type: "server.connected" });
      return Effect.sync(() => {
        this.listeners.delete(listener);
        signal.removeEventListener("abort", close);
      });
    });

  /** A missing session fails as the gateway reports OpenCode's `SessionNotFoundError`. */
  private lookup(sessionID: string): Effect.Effect<SessionRecord, SessionNotFoundError> {
    const record = this.records.get(sessionID);
    return record === undefined
      ? Effect.fail(new SessionNotFoundError({ sessionID, message: "Session not found" }))
      : Effect.succeed(record);
  }

  private heldPromptOf(promptID: string, promptText: string): HeldPrompt {
    const promptHash = this.promptHashes.get(promptID);
    return { promptText, ...(promptHash === undefined ? {} : { promptHash }) };
  }

  private sentAtOf(promptID: string): { sentAt?: number } {
    const sentAt = this.sentAt.get(promptID);
    return sentAt === undefined ? {} : { sentAt };
  }

  private record(sessionID: string): SessionRecord {
    const record = this.records.get(sessionID);
    if (record === undefined) throw new Error(`FakeGateway has no session ${sessionID}`);
    return record;
  }

  private nextID(prefix: string): string {
    this.sequence += 1;
    return `${prefix}_${String(this.sequence).padStart(4, "0")}`;
  }

  /** Never behind the wall clock, which stamps when the plugin sends a prompt. */
  private tick(): number {
    this.clock = Math.max(this.clock + 1, Date.now());
    return this.clock;
  }
}
