// SPDX-License-Identifier: MPL-2.0
import type { AppEventMap } from "@modelcontextprotocol/ext-apps";
import {
  AUX_PANE_TITLE,
  MAX_WAIT_MS,
  UI_POLL_RETRY_BASE_MS,
  UI_POLL_RETRY_MAX_MS,
} from "../shared/constants.js";
import {
  type CancelOutcome,
  CancelOutputSchema,
  type RunState,
  type SessionSummary,
  type StatusDetailOutput,
  type StatusInput,
  StatusInputSchema,
  StatusOutputSchema,
  type StatusToolOutput,
  type StatusWatchOutput,
} from "../shared/schema.js";
import { cleanSessionTitle } from "../shared/title.js";
import { diffFailedNote } from "./changes.js";
import type { StopTarget } from "./elements.js";
import {
  externalUrl,
  incarnationOf,
  isSettledTurn,
  isTerminalState,
  STATE_LABELS,
  validateFileUri,
} from "./helpers.js";
import {
  codeOf,
  delay,
  detailKey,
  fetchStatus,
  type HostApp,
  isPermanent,
  type LiveRegions,
  MAX_READ_ATTEMPTS,
  METHOD_NOT_FOUND,
  messageOf,
  OpenFileResultSchema,
  RAIL_TICK_MS,
  type Read,
  report,
  SESSION_GONE,
  SHOW_SUBAGENTS_PROMPT,
  type Theme,
  type ToolResult,
  TURN_GONE,
  TurnResultSchema,
  toolErrorText,
  turnKey,
  WAITING,
} from "./host.js";
import {
  type BrandMarks,
  type RenderCallbacks,
  type RenderOptions,
  renderInlineCard,
  renderPlaceholder,
  renderSidePane,
  unmount,
} from "./render.js";
import { defaultSession, groupSessions } from "./sessions.js";
import { createToolLoads } from "./tool-loads.js";
import { isQueuedPrompt } from "./transcript.js";

export type { HostApp, LiveRegions };
export { report };

interface Turn {
  readonly sessionID: string;
  readonly messageID: string;
}

/** A Stop press, with what was on screen then, so a late answer cannot land on another view. */
interface Cancel {
  readonly target: StopTarget;
  readonly queued: boolean;
  readonly sessionAtPress: number;
  readonly turnAtPress: number;
}

/**
 * Follows OpenCode turns for one view: host events in, `status` reads, rendering into `root`.
 * `marks` is keyed by the host theme, which names the background the logos sit on.
 */
export function createAppController(
  app: HostApp,
  root: HTMLElement,
  marks: Readonly<Record<Theme, BrandMarks>>,
  live: LiveRegions,
) {
  const document = root.ownerDocument;
  const window = document.defaultView;

  let theme: Theme = "dark";
  let mode: "inline" | "side_pane" = "inline";
  /** A `start` or `wait` view, which stays a card whatever `status` results arrive later. */
  let startedAsInlineCard = false;
  /** A card only until a scoped result: the server could not scope the view's watch. */
  let unscopedCard = false;
  /** Only the first result answers the call that opened the view. */
  let hostResultSeen = false;
  /** The host's `status` asked for a session's latest turn, which the pane must not pin. */
  let hostNamedNoTurn = false;
  /** The turn the host's `status` input named, which its result must not unpin. */
  let hostPinnedTurn: Turn | null = null;
  /**
   * The conversation this view belongs to, which scopes the session list and is echoed on every
   * read for hosts that send no `_meta` on calls from the view. It is not the owner of the
   * inspected session.
   */
  let viewConversationID: string | undefined;

  let scoped = true;
  let sessions: readonly SessionSummary[] | null = null;
  let listVersion: string | null = null;
  let completedOpen: boolean | null = null;
  const unseen = new Set<string>();
  let activeOrder: readonly string[] = [];
  /** Sessions that could not be read because they are gone, never to be opened unasked. */
  const gone = new Set<string>();
  /** A narrow pane shows the detail of the selection instead of the list. */
  let drilledIn = false;
  /** The selection is the view's own, which neither the reader nor the host asked for. */
  let autoSelected = false;
  let turnsOpen = false;
  let raw = false;
  /** The prompt and optional title of the `start` call that opened this card, and the turn it opened. */
  let prompt: string | null = null;
  let promptTitle: string | null = null;
  let promptMessageID: string | null = null;

  let selectedSessionID: string | null = null;
  /** The pinned turn; null follows the session's latest one. */
  let selectedMessageID: string | null = null;
  /** Always a snapshot of `selectedSessionID`, or null while it loads. */
  let selectedDetail: StatusDetailOutput | null = null;
  let detailVersion: string | null = null;
  /** Counts changes of the selected session or turn, to drop answers about an earlier one. */
  let selectionGen = 0;
  /** Counts only the explicit ones: not the session moving on to a newer turn by itself. */
  let sessionGen = 0;
  /**
   * The tool call the host's `status` asked for without naming the turn that ran it. Nothing is
   * followed until the result names that turn: the session's latest one may be another.
   */
  let pendingToolInspect: { readonly sessionID: string; readonly toolID: string } | null = null;
  /** A stale snapshot is read again at once, even if its turn had finished. */
  let detailStale = false;
  /**
   * True while an explicit Retry diff read is pending: it ignores further presses, and a repeat
   * failure still speaks.
   */
  let retryingDiff = false;
  /** The selected session cannot be read, so the watch leaves it out. */
  let detailBlocked = false;
  /** A turn cancelled while queued, still on screen. OpenCode deleted it: never read it by ID. */
  let cancelledMessageID: string | null = null;
  /** Off once the reader asks to load a turn that was too large with its diffs. */
  let includeDiff = true;
  let tooLarge = false;

  let paused = false;
  /** Why updates stopped for good, until the reader or the host asks for something new. */
  let haltKind: "permanent" | "transient_exhausted" | "cancelled" | null = null;
  /** The clock shown while updates are off. */
  let frozenAt: number | null = null;
  let failures = 0;
  let polling = false;
  /** Aborts the in-flight status request or delay. */
  let interrupt: AbortController | null = null;
  /** Aborted when the view is torn down, for the requests that outlive a selection. */
  const lifetime = new AbortController();
  const toolLoads = createToolLoads({
    app,
    document,
    lifetime: lifetime.signal,
    detail: () => selectedDetail,
    scope,
    render,
    announce,
  });
  let ticker: ReturnType<typeof setInterval> | undefined;
  let tickMs: number | null = null;
  /** Prompts whose Stop is queued or in flight, by `turnKey`. */
  const stoppingTurns = new Set<string>();
  /** Queued follow-ups whose Withdraw is queued or in flight, by `followUpKey`. */
  const withdrawing = new Set<string>();
  /** `cancel` calls to send one at a time: the host caps the concurrent calls of a view. */
  const cancelQueue: (() => Promise<void>)[] = [];
  let drainingCancels = false;
  /** A message to the agent is on its way to the host. */
  let sending = false;
  let pointerDown = false;
  let disposed = false;

  let placeholder = WAITING;
  let detailError: string | null = null;
  let listError: string | null = null;
  let actionError: string | null = null;
  let announcedError: string | null = null;
  /**
   * What was announced in this task, so that a later message does not replace an earlier one, and
   * the same news from the list and the pinned turn is said once.
   */
  const spoken: Record<keyof LiveRegions, string[]> = { status: [], alert: [] };
  /** The news in `spoken`, by identity: two sessions can share a title. */
  const announcedKeys = new Set<string>();
  /** The abnormal state last said of each session, so that one episode is said once. */
  const episodes = new Map<string, RunState>();
  /** The turn whose Stop error must outlive one move to a newer turn. */
  let stickyStopErrorMessageID: string | null = null;
  /** Counts changes of scope or conversation, to drop answers that belong to an earlier one. */
  let scopeGen = 0;

  const callbacks: RenderCallbacks = {
    onStop: stopTurn,
    onWithdrawQueued: withdrawQueued,
    onRetryDiff: retryDiff,
    onOpenFile: (uri) => void openFile(uri),
    onOpenExternalLink: (url) => void openLink(url),
    onSelectSession: selectSession,
    onLoadTool: toolLoads.request,
    onTogglePause: togglePause,
    onReconnect: reconnect,
    onLoadWithoutDiffs: () => {
      includeDiff = false;
      reconnect();
    },
    onShowList: showList,
    onSelectTurn: selectTurn,
    onToggleTurns: (open) => {
      turnsOpen = open;
      render();
    },
    onToggleRaw: () => {
      raw = !raw;
      render();
    },
    onToggleCompleted: (open) => {
      completedOpen = open;
      render();
    },
    onAnnounce: announce,
    onShowSubagents: () => void showSubagents(),
  };

  function clearSpoken(): void {
    spoken.status.length = 0;
    spoken.alert.length = 0;
    announcedKeys.clear();
  }

  /** With a `dedupeKey`, the news is its identity; without one, its wording. */
  function announce(
    message: string,
    dedupeKey?: string,
    region: keyof LiveRegions = "status",
  ): void {
    if (disposed) return;
    const said = spoken[region];
    if (dedupeKey === undefined ? said.includes(message) : announcedKeys.has(dedupeKey)) return;
    if (dedupeKey !== undefined) announcedKeys.add(dedupeKey);
    if (spoken.status.length + spoken.alert.length === 0) queueMicrotask(clearSpoken);
    said.push(message);
    live[region].textContent = said.reduce((text, next) => `${text.replace(/\.?$/, ".")} ${next}`);
  }

  function clearActionError(): void {
    actionError = null;
    stickyStopErrorMessageID = null;
  }

  function isStopping(detail: StatusDetailOutput): boolean {
    return stoppingTurns.has(detailKey(detail));
  }

  function followUpKey(sessionID: string, messageID: string): string {
    return `${sessionID}:${messageID}`;
  }

  function withdrawingShown(): ReadonlySet<string> {
    const detail = selectedDetail;
    if (!detail) return new Set();
    return new Set(
      detail.parts.flatMap(({ id }) =>
        withdrawing.has(followUpKey(detail.sessionID, id)) ? [id] : [],
      ),
    );
  }

  function draw(focusKey: string | undefined): void {
    document.documentElement.dataset["surface"] = mode;
    const activeTitle =
      selectedDetail !== null
        ? cleanSessionTitle(selectedDetail.title) || selectedDetail.sessionID
        : promptTitle
          ? cleanSessionTitle(promptTitle)
          : "";
    document.title = activeTitle ? `${activeTitle} | ${AUX_PANE_TITLE}` : AUX_PANE_TITLE;
    const bannerError = actionError ?? detailError ?? listError;
    const options: RenderOptions = {
      marks: marks[theme],
      nowMs: frozenAt ?? Date.now(),
      bannerError,
      stopping: selectedDetail !== null && isStopping(selectedDetail),
      paused,
      // A card that follows no session has nothing to reconnect to.
      canReconnect: haltKind !== null && (mode === "side_pane" || selectedSessionID !== null),
      canLoadWithoutDiffs: tooLarge,
      diffsSkipped: !includeDiff,
      selectedSessionID,
      toolLoads: toolLoads.copies,
      withdrawing: withdrawingShown(),
      retryingDiff,
      pinnedMessageID: selectedMessageID,
      drilledIn,
      turnsOpen,
      raw,
      prompt:
        selectedDetail === null || selectedDetail.messageID === promptMessageID ? prompt : null,
      promptTitle,
    };
    if (mode === "side_pane") {
      const held = new Set<string>();
      if (selectedSessionID !== null) held.add(selectedSessionID);
      if (focusKey?.startsWith("session:")) held.add(focusKey.slice("session:".length));
      const groups = sessions && groupSessions(sessions, { held, previousActive: activeOrder });
      activeOrder = groups?.active.map((session) => session.sessionID) ?? [];
      // By default the completed group does not close over the row the reader is on.
      const holds = groups?.completed.some((session) => held.has(session.sessionID));
      const rail = {
        scoped,
        groups,
        completedOpen: completedOpen ?? (holds || null),
        unseen,
      };
      const canSendMessage = !scoped && Boolean(app.getHostCapabilities()?.message?.text);
      renderSidePane(root, rail, selectedDetail, callbacks, {
        ...options,
        canSendMessage,
        sending,
      });
    } else if (selectedDetail) {
      renderInlineCard(root, selectedDetail, callbacks, options);
    } else {
      renderPlaceholder(root, placeholder, callbacks, options);
    }
    if (bannerError !== announcedError) {
      // Clearing an error must not wipe news that has taken its place.
      if (bannerError !== null) live.alert.textContent = bannerError;
      else if (live.alert.textContent === announcedError) live.alert.textContent = "";
      announcedError = bannerError;
    }
  }

  function render(): void {
    if (disposed) return;
    frozenAt = paused || haltKind !== null ? (frozenAt ?? Date.now()) : null;
    const active = document.activeElement;
    const focused = active instanceof HTMLElement && root.contains(active) ? active : null;
    const focusKey = focused?.dataset["focus"];
    draw(focusKey);
    // Moving or replacing the focused node blurs it. A browser blurs a hidden one only later.
    if (focused && (document.activeElement !== focused || !isVisible(focused))) {
      restoreFocus(focused, focusKey);
    }
    syncTicker();
  }

  function isVisible(node: HTMLElement): boolean {
    return node.checkVisibility?.() !== false;
  }

  /** Opens the closed disclosures around `node`, but not one that it is the summary of. */
  function reveal(node: HTMLElement): void {
    let box = node.closest("details");
    while (box) {
      if (!box.querySelector(":scope > summary")?.contains(node)) box.open = true;
      box = box.parentElement?.closest("details") ?? null;
    }
  }

  function restoreFocus(focused: HTMLElement, focusKey: string | undefined): void {
    // The same node, only moved: a live update must not scroll the reader away.
    if (focused.isConnected && isVisible(focused)) {
      focused.focus({ preventScroll: true });
      return;
    }
    const match = focusKey === undefined ? undefined : focusable(focusKey);
    // A tool row that has just joined a group is inside it.
    if (match && focusKey?.startsWith("tool:")) reveal(match);
    const back = focusable("back");
    const fallbacks = root.querySelectorAll<HTMLElement>("[data-focus-fallback]");
    // A control that is hidden, as by a narrow pane drilling in, gives way to Back. One that is
    // gone, as Stop on a finished turn, gives way to the turn's title.
    const hidden = focused.isConnected || match !== undefined;
    const others = hidden ? [back, ...fallbacks] : [...fallbacks, back];
    const next = [match, ...others].find((node) => node !== undefined && isVisible(node));
    // It may be far from where the old node was, and the focused element has to be on screen.
    next?.focus();
    next?.scrollIntoView?.({ block: "nearest" });
  }

  /** Elapsed time ticks each second while a turn is followed; else the list's times age slowly. */
  function tickInterval(): number | null {
    if (disposed || document.hidden || frozenAt !== null) return null;
    if (selectedDetail !== null && !isTerminalState(selectedDetail.state)) return 1000;
    return mode === "side_pane" && sessions?.length ? RAIL_TICK_MS : null;
  }

  function syncTicker(): void {
    const next = tickInterval();
    if (next === tickMs) return;
    clearInterval(ticker);
    tickMs = next;
    ticker = next === null ? undefined : setInterval(render, next);
  }

  function scope(): Pick<StatusInput, "conversationID"> {
    return viewConversationID === undefined ? {} : { conversationID: viewConversationID };
  }

  /** True while a read of the selected turn would ask for a prompt that has left the inbox. */
  function withdrawn(): boolean {
    // An unpinned side pane can go on reading the session's latest turn.
    if (cancelledMessageID !== null) return mode === "inline" || selectedMessageID !== null;
    return selectedDetail?.queued === true && isStopping(selectedDetail);
  }

  /** The next request, of which only one is ever in flight. */
  function nextRead(): Read<"watch" | "detail"> | null {
    if (haltKind !== null) return null;
    const sessionID = detailBlocked || withdrawn() ? null : selectedSessionID;
    const missing = sessionID !== null && (selectedDetail === null || detailStale);
    // A paused view still loads what the reader has just asked to see.
    if (paused && !missing) return null;
    const turn: StatusInput =
      sessionID === null
        ? {}
        : {
            sessionID,
            ...(selectedMessageID === null ? {} : { messageID: selectedMessageID }),
            ...(missing || detailVersion === null ? {} : { afterVersion: detailVersion }),
          };
    const input = { ...scope(), ...turn, waitMs: MAX_WAIT_MS, includeDiff };
    if (mode === "side_pane") {
      const after = listVersion === null ? {} : { afterListVersion: listVersion };
      return { mode: "watch", input: { watch: true, ...input, ...after } };
    }
    if (sessionID === null) return null;
    if (!missing && selectedDetail && isSettledTurn(selectedDetail)) return null;
    return { mode: "detail", input };
  }

  /**
   * Says that a session wants attention or has just finished, once for the list and its turn.
   * Attention interrupts; a finish waits its turn.
   */
  function announceState(
    from: RunState | undefined,
    { sessionID, title, state }: Pick<SessionSummary, "sessionID" | "title" | "state">,
    reason?: string,
  ): void {
    if (state === "running") {
      // A retried step runs between its attempts, which are all one episode.
      if (episodes.get(sessionID) !== "retrying") episodes.delete(sessionID);
      return;
    }
    const news = `${cleanSessionTitle(title) || sessionID}: ${STATE_LABELS[state]}`;
    const key = `${sessionID}:${state}`;
    if (state === "succeeded" || state === "interrupted") {
      episodes.delete(sessionID);
      if (from !== undefined && from !== state) announce(news, key);
      return;
    }
    if (from === state || episodes.get(sessionID) === state) return;
    episodes.set(sessionID, state);
    // A failure seen for the first time is history, not news.
    if (state === "failed" && from === undefined) return;
    announce(reason ? `${news}. ${reason}` : news, key, "alert");
  }

  /** Opens a session in a pane that has sessions but shows none. */
  function autoSelect(): void {
    if (mode !== "side_pane" || selectedSessionID !== null || pendingToolInspect) return;
    const next = defaultSession(sessions ?? [], gone);
    if (next === undefined) return;
    selectedSessionID = next;
    autoSelected = true;
    unseen.delete(next);
  }

  function applySessions(next: readonly SessionSummary[]): void {
    if (sessions) {
      const before = new Map(sessions.map((session) => [session.sessionID, session.state]));
      // The list is capped, so an old finished session can scroll into it. Only later activity
      // than any listed before marks an unlisted one as news.
      const latest = Math.max(...sessions.map((session) => session.activityAt));
      for (const session of next) {
        const { sessionID, state, activityAt } = session;
        const from = before.get(sessionID);
        const finished = from ? !isTerminalState(from) : activityAt > latest;
        if (!isTerminalState(state)) unseen.delete(sessionID);
        else if (sessionID !== selectedSessionID && finished) unseen.add(sessionID);
        // One at a time, so that a pinned turn's news is recognized as already said.
        announceState(from, session, session.error);
      }
    }
    sessions = next;
    autoSelect();
  }

  /**
   * Takes the server's word on which conversation this view belongs to. In the side pane, another
   * conversation's sessions and selection must not survive the switch.
   */
  function adoptConversation(next: string | undefined): boolean {
    if (next === undefined || next === viewConversationID) return false;
    const switched = viewConversationID !== undefined && mode === "side_pane";
    viewConversationID = next;
    scopeGen += 1;
    if (switched) forgetSessions();
    return switched;
  }

  /** Drops the list and the selection, which belong to one conversation. */
  function forgetSessions(): void {
    scopeGen += 1;
    // Null, not empty: no list has arrived, so the next one is not compared against this one.
    sessions = null;
    listVersion = null;
    activeOrder = [];
    completedOpen = null;
    unseen.clear();
    gone.clear();
    episodes.clear();
    reset(null, null);
    // The screen reader regions would otherwise keep that conversation's titles and errors.
    listError = null;
    announcedError = null;
    clearSpoken();
    live.status.textContent = "";
    live.alert.textContent = "";
  }

  /** Returns whether the view changed. */
  function applyDetail(output: StatusDetailOutput): boolean {
    // A switch dropped the selection, and this detail belonged to it.
    if (adoptConversation(output.conversationID)) return true;
    const recovered = detailError !== null || detailBlocked;
    detailBlocked = false;
    detailError = null;
    detailStale = false;
    tooLarge = false;
    const previous = selectedDetail;
    // Any answer ends a Retry diff, and the button has to be redrawn.
    const wasRetryingDiff = retryingDiff;
    retryingDiff = false;
    if (cancelledMessageID !== null) {
      // Neither an older, settled turn nor a late copy of the cancelled one may replace the
      // confirmation of the cancellation. An older parked turn does, and so does another prompt,
      // even under the cancelled ID: a `clientTurnID` can be used again.
      const later = output.startedAt > (previous?.startedAt ?? 0);
      let moved = later || !isSettledTurn(output);
      if (output.messageID === cancelledMessageID) {
        // Tokens tell two prompts apart even within one millisecond.
        moved =
          previous?.turnToken !== undefined && output.turnToken !== undefined
            ? output.turnToken !== previous.turnToken
            : later;
      }
      if (!moved) return recovered || wasRetryingDiff;
      cancelledMessageID = null;
    }
    detailVersion = output.version;
    if (output.unchanged && previous) {
      if (wasRetryingDiff && previous.diffFailed) announce(diffFailedNote(previous));
      return recovered || wasRetryingDiff;
    }
    const sameTurn =
      previous !== null &&
      previous.messageID === output.messageID &&
      incarnationOf(previous) === incarnationOf(output);
    if (previous && !sameTurn) {
      selectionGen += 1;
      toolLoads.clear();
      raw = false;
      if (stickyStopErrorMessageID === null || previous.messageID !== stickyStopErrorMessageID) {
        actionError = null;
      }
      stickyStopErrorMessageID = null;
    }
    // A diff read that failed says nothing about the files, so the last ones read stay.
    const kept = sameTurn && output.diffFailed && previous?.diffs.length ? previous : null;
    // A moved or unnamed workspace cannot vouch for the links of an earlier read.
    const sameWorkspace =
      output.workspaceUri !== undefined && output.workspaceUri === kept?.workspaceUri;
    selectedDetail = kept
      ? {
          ...output,
          diffs: sameWorkspace
            ? kept.diffs
            : kept.diffs.map((diff) => ({ ...diff, fileUri: null })),
          ...(kept.omittedDiffCount === undefined
            ? {}
            : { omittedDiffCount: kept.omittedDiffCount }),
        }
      : output;
    toolLoads.reconcile(output);
    if (mode === "inline") selectedMessageID = output.messageID ?? selectedMessageID;
    // An unpinned pane announces from its list, which covers every session. A pinned turn can
    // finish while its session runs on, so the turn has to speak for itself. What wants attention
    // is said with its reason, which only the turn has.
    const attention = ["retrying", "needs_input", "failed"].includes(output.state);
    if (attention || mode === "inline" || selectedMessageID !== null) {
      const reason = output.retry?.message ?? output.error ?? undefined;
      announceState(sameTurn ? previous?.state : undefined, output, reason);
    }
    if (output.diffFailed && (wasRetryingDiff || !sameTurn || !previous?.diffFailed)) {
      announce(diffFailedNote(selectedDetail));
    }
    if (isSettledTurn(output)) stoppingTurns.delete(detailKey(output));
    toolLoads.refreshOutrun();
    return true;
  }

  /** Takes the server's verdict on which conversation this is. Returns whether it changed. */
  function applyScope(output: { scoped: boolean; conversationID?: string | undefined }): boolean {
    let changed = scoped !== output.scoped;
    if (changed) scopeGen += 1;
    // What failed while unscoped, such as asking the agent for a list, is moot now.
    if (!scoped && output.scoped) clearActionError();
    scoped = output.scoped;
    if (scoped) return adoptConversation(output.conversationID) || changed;
    // Nothing from an unknown conversation may stay on screen or be echoed back to the server.
    // Only when there is something to drop, so that later heartbeats keep the pane's own errors.
    if (viewConversationID !== undefined || sessions !== null || selectedSessionID !== null) {
      viewConversationID = undefined;
      forgetSessions();
      changed = true;
    }
    return changed;
  }

  /**
   * Returns whether the view changed. A host's `watch` answers cursors this view never sent, so
   * `fromHost` takes a version only along with the payload it describes.
   */
  function applyWatch(
    output: StatusWatchOutput,
    sessionID: string | undefined,
    fromHost = false,
  ): boolean {
    let changed = listError !== null;
    listError = null;
    const selected = sessionID !== undefined && sessionID === selectedSessionID;
    // A pane opened for one turn, which the server cannot scope, would drop it: stay its card.
    if (!output.scoped && sessions === null && selected) {
      mode = "inline";
      unscopedCard = true;
      scoped = true;
      changed = true;
    } else {
      changed = applyScope(output) || changed;
      if (!scoped) return changed;
      // Paused, the list stays as the reader left it; resuming asks for what changed since.
      if (!paused || sessions === null) {
        if (output.sessions && (output.listChanged || sessions === null)) {
          applySessions(output.sessions);
          changed = true;
        }
        // A version without a list to go with it would keep the list from ever being sent.
        if (sessions !== null && (!fromHost || output.sessions !== undefined)) {
          listVersion = output.listVersion;
        }
      }
    }
    if (sessionID === undefined || sessionID !== selectedSessionID) return changed;
    // A host's `watch` can carry the latest turn, which says nothing about a pinned one.
    const named = output.detail?.messageID;
    if (selectedMessageID !== null && named !== undefined && named !== selectedMessageID) {
      return changed;
    }
    if (output.detail?.sessionID === sessionID) {
      changed = applyDetail(output.detail) || changed;
    } else if (!fromHost && selectedDetail) {
      // Only our own read, answered without a detail, says the one on screen still holds.
      changed = detailError !== null || retryingDiff || changed;
      detailError = null;
      detailStale = false;
      retryingDiff = false;
    }
    // Our own poll takes it even when `applyDetail` discarded the payload, or it would be sent
    // again at once, forever.
    if (!fromHost || output.detail?.sessionID === sessionID) {
      detailVersion = output.detailVersion ?? detailVersion;
    }
    return changed;
  }

  /** A failed watch that named a session: the list must stay live without it. */
  function dropUnreadable(error: unknown): void {
    const text = messageOf(error);
    if (SESSION_GONE.test(text)) {
      if (selectedSessionID !== null) gone.add(selectedSessionID);
      reset(null, null);
      listVersion = null;
      announce("Selected session is no longer available");
    } else {
      detailBlocked = true;
      retryingDiff = false;
      // A snapshot that no longer updates must not look live.
      selectedDetail = null;
      // A tool read still out must not land on the detail the host supplies next.
      selectionGen += 1;
      toolLoads.clear();
      detailError = `Could not read status: ${text}`;
      tooLarge = includeDiff && text.startsWith("ResultTooLarge:");
    }
    render();
  }

  async function poll(): Promise<void> {
    if (polling) return;
    polling = true;
    while (!disposed && !document.hidden) {
      const read = nextRead();
      if (!read) break;
      const request = new AbortController();
      interrupt = request;
      const generation = selectionGen;
      const startedAt = Date.now();
      try {
        const output = await fetchStatus(app, read, request.signal);
        if (disposed || request.signal.aborted || generation !== selectionGen) continue;
        failures = 0;
        const { sessionID } = read.input;
        let changed = false;
        if (output.mode === "watch") changed = applyWatch(output, sessionID);
        else if (output.sessionID === selectedSessionID) {
          changed = applyDetail(output);
        }
        if (changed) render();
        // A blocked turn is answered at once, so the client keeps the long-poll pace itself.
        const stillMissing =
          sessionID !== undefined && sessionID === selectedSessionID && selectedDetail === null;
        if (output.unchanged || stillMissing || !scoped) {
          await delay(MAX_WAIT_MS - (Date.now() - startedAt), request.signal);
        }
      } catch (error) {
        // A failure no longer matters once nothing more is to be read.
        if (disposed || request.signal.aborted || generation !== selectionGen || !nextRead()) {
          continue;
        }
        // Not for an aborted read: the one that replaces it still answers the Retry diff press.
        retryingDiff = false;
        // A queued turn cancelled elsewhere: OpenCode deleted the prompt, so nothing is wrong.
        if (
          selectedDetail?.queued &&
          selectedMessageID !== null &&
          selectedMessageID === selectedDetail.messageID &&
          TURN_GONE.test(messageOf(error))
        ) {
          failures = 0;
          settleCancelled(selectedDetail, selectedMessageID);
          render();
          continue;
        }
        const permanent = isPermanent(error);
        if (permanent && read.mode === "watch" && read.input.sessionID !== undefined) {
          dropUnreadable(error);
          continue;
        }
        failures += 1;
        const giveUp = permanent || failures >= MAX_READ_ATTEMPTS;
        const text = `Could not read status${giveUp ? "" : ", retrying"}: ${messageOf(error)}`;
        if (read.mode === "watch") listError = text;
        else detailError = text;
        if (giveUp) {
          haltKind = permanent ? "permanent" : "transient_exhausted";
          tooLarge =
            includeDiff && read.mode === "detail" && messageOf(error).startsWith("ResultTooLarge:");
          placeholder = "Could not load this turn";
        }
        render();
        if (giveUp) continue;
        const ceiling = Math.min(UI_POLL_RETRY_MAX_MS, UI_POLL_RETRY_BASE_MS * 2 ** (failures - 1));
        await delay(Math.random() * ceiling, request.signal);
      }
    }
    polling = false;
  }

  /** Drops the current request or delay and asks again. */
  function resume(): void {
    interrupt?.abort();
    void poll();
  }

  function reset(sessionID: string | null, messageID: string | null): void {
    selectionGen += 1;
    sessionGen += 1;
    toolLoads.clear();
    if (sessionID !== selectedSessionID) turnsOpen = false;
    if (sessionID === null) drilledIn = false;
    autoSelected = false;
    raw = false;
    selectedSessionID = sessionID;
    selectedMessageID = messageID;
    selectedDetail = null;
    pendingToolInspect = null;
    detailVersion = null;
    detailStale = false;
    retryingDiff = false;
    detailBlocked = false;
    cancelledMessageID = null;
    includeDiff = true;
    tooLarge = false;
    detailError = null;
    clearActionError();
    placeholder = WAITING;
    if (sessionID !== null) unseen.delete(sessionID);
  }

  function retarget(sessionID: string, messageID: string | null): void {
    reset(sessionID, messageID);
    render();
    resume();
  }

  /** Ends a halt. Returns whether there was one. */
  function unhalt(): boolean {
    if (haltKind === null) return false;
    haltKind = null;
    failures = 0;
    tooLarge = false;
    retryingDiff = false;
    clearActionError();
    detailError = null;
    listError = null;
    return true;
  }

  /** Lets the selected session be read again after a read that blocked it. */
  function unblock(): void {
    detailBlocked = false;
    detailError = null;
    tooLarge = false;
  }

  /** `pin` holds the side pane on `messageID`, the turn the host asked about. */
  function follow(sessionID: string, messageID: string | null, pin = false): void {
    const halted = unhalt();
    drilledIn = true;
    // Otherwise the side pane follows the latest turn.
    const pinned = mode === "side_pane" && !pin ? null : messageID;
    const same =
      selectedSessionID === sessionID &&
      (pinned === null
        ? mode === "inline" || selectedMessageID === null
        : pinned === selectedMessageID);
    if (!same) {
      retarget(sessionID, pinned);
    } else if (halted || detailBlocked) {
      unblock();
      render();
      resume();
    }
  }

  function reconnect(): void {
    unhalt();
    detailBlocked = false;
    tooLarge = false;
    detailStale = selectedSessionID !== null;
    listVersion = null;
    clearActionError();
    render();
    resume();
  }

  /** Reads the turn once more, such as a finished one whose diff read failed. */
  function retryDiff(): void {
    if (retryingDiff) return;
    drilledIn = true;
    detailStale = true;
    retryingDiff = true;
    render();
    resume();
  }

  /** One more attempt after transient failures, when the reader comes back to the view. */
  function retryOnce(): void {
    if (haltKind !== "transient_exhausted" || paused) return;
    reconnect();
    failures = MAX_READ_ATTEMPTS - 1;
  }

  function togglePause(): void {
    paused = !paused;
    announce(paused ? "Live updates paused" : "Live updates resumed");
    render();
    resume();
  }

  function focusable(key: string): HTMLElement | undefined {
    return [...root.querySelectorAll<HTMLElement>("[data-focus]")].find(
      (node) => node.dataset["focus"] === key,
    );
  }

  function selectSession(sessionID: string): void {
    hostPinnedTurn = null;
    drilledIn = true;
    autoSelected = false;
    const halted = unhalt();
    // A row follows its session's latest turn, so it also releases a pinned one.
    if (
      sessionID !== selectedSessionID ||
      selectedMessageID !== null ||
      cancelledMessageID !== null
    ) {
      retarget(sessionID, null);
    } else {
      unseen.delete(sessionID);
      const retry = halted || detailBlocked;
      if (detailBlocked) unblock();
      render();
      if (retry) resume();
    }
    // A narrow pane hides the list behind the detail, and the pressed row with it.
    if (focusable(`session:${sessionID}`)?.checkVisibility?.() === false)
      focusable("back")?.focus();
  }

  function showList(): void {
    drilledIn = false;
    const sessionID = selectedSessionID;
    // The row may be inside the folded completed group.
    if (sessions?.some((s) => s.sessionID === sessionID && isTerminalState(s.state))) {
      completedOpen = true;
    }
    render();
    const row = sessionID === null ? undefined : focusable(`session:${sessionID}`);
    row?.focus();
    row?.scrollIntoView?.({ block: "nearest" });
  }

  /** Holds the pane on an earlier turn of the session, or with null follows the latest again. */
  function selectTurn(messageID: string | null): void {
    if (selectedSessionID === null) return;
    if (selectedDetail && messageID === selectedMessageID) return;
    hostPinnedTurn = null;
    drilledIn = true;
    unhalt();
    retarget(selectedSessionID, messageID);
  }

  /** Shows a cancelled queued turn as stopped without asking for it: it no longer exists. */
  function settleCancelled(detail: StatusDetailOutput, messageID: string): void {
    const { omittedPermissionCount, omittedFormCount, ...rest } = detail;
    cancelledMessageID = messageID;
    detailVersion = null;
    detailStale = false;
    detailError = null;
    actionError = null;
    selectedDetail = {
      ...rest,
      state: "interrupted",
      queued: false,
      // Its prompt no longer waits either, so it offers no Withdraw.
      parts: detail.parts.map((part) =>
        part.type === "user" && part.id === messageID ? { ...part, queued: false } : part,
      ),
      completedAt: Date.now(),
      pendingPermissions: [],
      pendingForms: [],
      // A parked prompt carries the failure that left it waiting, which is not its own.
      error: null,
    };
    announce("Queued turn cancelled");
  }

  /** The turn, if it ran after all; null once OpenCode has deleted it. Throws if it cannot tell. */
  async function readDelivered({ sessionID, messageID }: Turn): Promise<StatusDetailOutput | null> {
    const input = { ...scope(), sessionID, messageID, includeDiff };
    try {
      return await fetchStatus(app, { mode: "detail", input }, lifetime.signal);
    } catch (error) {
      if (TURN_GONE.test(messageOf(error))) return null;
      throw error;
    }
  }

  function stopTurn(target: StopTarget): void {
    // A press on the Stop of a prompt that has since been replaced must not reach the newer one.
    if (
      target.sessionID !== selectedDetail?.sessionID ||
      target.messageID !== selectedDetail.messageID ||
      target.incarnation !== incarnationOf(selectedDetail) ||
      isStopping(selectedDetail)
    ) {
      return;
    }
    const { queued } = selectedDetail;
    drilledIn = true;
    stoppingTurns.add(turnKey(target));
    const cancel = { target, queued, sessionAtPress: sessionGen, turnAtPress: selectionGen };
    cancelQueue.push(() => runStop(cancel));
    clearActionError();
    render();
    // Drop the read in flight: it fails as soon as the prompt leaves the inbox.
    if (queued) resume();
    void drainCancelQueue();
  }

  function withdrawQueued(messageID: string): void {
    const detail = selectedDetail;
    if (!detail) return;
    const { sessionID, turnToken: token } = detail;
    // The queued turn on screen is withdrawn as its Stop does it, which also settles the view.
    if (detail.messageID === messageID) {
      stopTurn({ sessionID, messageID, incarnation: incarnationOf(detail), token });
      return;
    }
    const key = followUpKey(sessionID, messageID);
    if (withdrawing.has(key)) return;
    withdrawing.add(key);
    const sessionAtPress = sessionGen;
    cancelQueue.push(() => runWithdraw(sessionID, messageID, sessionAtPress));
    clearActionError();
    render();
    void drainCancelQueue();
  }

  async function runWithdraw(
    sessionID: string,
    messageID: string,
    sessionAtPress: number,
  ): Promise<void> {
    let outcome: CancelOutcome = "interrupted";
    let failure: string | null = null;
    try {
      const result = await app.callServerTool(
        { name: "cancel", arguments: { sessionID, messageID } },
        { signal: lifetime.signal },
      );
      if (!result.isError) {
        outcome = CancelOutputSchema.parse(result.structuredContent).outcome;
      } else if (!TURN_GONE.test(toolErrorText(result))) {
        // A prompt OpenCode no longer has was withdrawn elsewhere, which is what was asked.
        throw new Error(toolErrorText(result));
      }
    } catch (error) {
      failure = `Withdraw failed: ${messageOf(error)}`;
    }
    if (disposed) return;
    withdrawing.delete(followUpKey(sessionID, messageID));
    if (sessionAtPress !== sessionGen) {
      render();
      return;
    }
    unhalt();
    if (failure !== null) {
      actionError = failure;
    } else if (outcome === "interrupted") {
      announce("Withdrew queued follow-up");
      if (selectedDetail) {
        const parts = selectedDetail.parts.filter((part) => part.id !== messageID);
        selectedDetail = { ...selectedDetail, parts };
      }
    } else if (outcome === "interrupt_requested") {
      // It was delivered before `cancel` reached it, so the press stopped a running turn.
      announce("The follow-up had already started. Stop requested.");
    } else {
      actionError = "That follow-up had already run or been replaced, so nothing was withdrawn.";
    }
    detailStale = true;
    render();
    resume();
  }

  async function drainCancelQueue(): Promise<void> {
    if (drainingCancels) return;
    drainingCancels = true;
    try {
      let next = cancelQueue.shift();
      while (!disposed && next) {
        await next();
        next = cancelQueue.shift();
      }
    } finally {
      drainingCancels = false;
    }
  }

  async function runStop(cancel: Cancel): Promise<void> {
    const { target, queued, sessionAtPress, turnAtPress } = cancel;
    const { sessionID, messageID, token } = target;
    const expected = token === undefined ? {} : { expectedTurnToken: token };
    let outcome: CancelOutcome | undefined;
    let failure: string | null = null;
    try {
      const result = await app.callServerTool(
        { name: "cancel", arguments: { sessionID, messageID, ...expected } },
        { signal: lifetime.signal },
      );
      const text = result.isError ? toolErrorText(result) : null;
      // `cancel` cannot find a prompt that has already left the inbox; the read below decides.
      if (text !== null && !(queued && TURN_GONE.test(text))) throw new Error(text);
      outcome =
        text === null ? CancelOutputSchema.parse(result.structuredContent).outcome : "interrupted";
      if (outcome === "stale_turn") {
        // A follow-up waiting behind the turn makes the server refuse to interrupt the session.
        const waiting =
          !queued && turnAtPress === selectionGen && selectedDetail?.parts.some(isQueuedPrompt);
        failure = waiting
          ? "A queued follow-up is waiting. Withdraw it first, then stop the running turn."
          : "That turn was already replaced by a newer one, so nothing was stopped.";
      }
    } catch (error) {
      failure = `Stop failed: ${messageOf(error)}`;
    }
    // The prompt may have been delivered since it was seen queued, so only a read of the turn
    // tells whether it ran. Left undefined while that is unknown.
    let delivered: StatusDetailOutput | null | undefined;
    let unconfirmed: string | null = null;
    if (queued && outcome === "interrupted" && turnAtPress === selectionGen) {
      try {
        delivered = await readDelivered(target);
      } catch (error) {
        unconfirmed = `Could not read status, retrying: ${messageOf(error)}`;
      }
    }
    if (disposed) return;
    stoppingTurns.delete(turnKey(target));
    // The reader may have selected another session or turn while `cancel` was pending.
    if (sessionAtPress !== sessionGen) {
      // The reader may be back on the turn, which must no longer read as stopping.
      render();
      return;
    }
    // The session moved on by itself: the newer turn stays, and a failure still answers the press.
    if (turnAtPress !== selectionGen) {
      if (failure !== null) actionError = failure;
      render();
      return;
    }
    unhalt();
    actionError = failure;
    // After `unhalt`, which forgets it.
    if (failure !== null) stickyStopErrorMessageID = messageID;
    if (delivered) {
      applyDetail(delivered);
    } else if (delivered === null && selectedDetail) {
      settleCancelled(selectedDetail, messageID);
    } else {
      if (outcome === "interrupt_requested") announce("Stop requested. Waiting for OpenCode…");
      detailStale = true;
      detailError = unconfirmed;
    }
    render();
    resume();
  }

  /** Reports the outcome of a request to the host, unless the selection has since changed. */
  async function askHost(
    request: () => Promise<{ isError?: boolean | undefined }>,
    refused: string,
    failed: (error: unknown) => string,
  ): Promise<void> {
    const generation = selectionGen;
    clearActionError();
    let failure: string | null = null;
    try {
      if ((await request()).isError) failure = refused;
    } catch (error) {
      failure = failed(error);
    }
    if (disposed || generation !== selectionGen) return;
    actionError = failure;
    render();
  }

  async function openFile(uri: string): Promise<void> {
    const safe = validateFileUri(uri, selectedDetail?.workspaceUri);
    if (safe === null) return;
    drilledIn = true;
    await askHost(
      () =>
        app.request(
          {
            method: "com.google.antigravity/toggle-aux-pane",
            params: { tabType: "fileView", uri: safe },
          },
          OpenFileResultSchema,
          { signal: lifetime.signal },
        ),
      "The host could not open this file.",
      (error) =>
        codeOf(error) === METHOD_NOT_FOUND
          ? "This host cannot open files from an MCP app. Open it from your editor."
          : `Could not open the file: ${messageOf(error)}`,
    );
  }

  async function openLink(url: string): Promise<void> {
    if (!externalUrl(url)) return;
    await askHost(
      () => app.openLink({ url }, { signal: lifetime.signal }),
      "The host could not open this link.",
      (error) => `Could not open the link: ${messageOf(error)}`,
    );
  }

  /** Not tied to a selection: teardown or a change of scope makes its outcome stale. */
  async function showSubagents(): Promise<void> {
    if (sending) return;
    sending = true;
    clearActionError();
    const generation = scopeGen;
    render();
    let failure: string | null = null;
    try {
      const result = await app.sendMessage(
        { role: "user", content: [{ type: "text", text: SHOW_SUBAGENTS_PROMPT }] },
        { signal: lifetime.signal },
      );
      if (result.isError) failure = "The host did not send the message to the agent.";
    } catch (error) {
      failure = `Could not ask the agent: ${messageOf(error)}`;
    }
    sending = false;
    if (disposed) return;
    if (generation !== scopeGen || scoped) {
      render();
      return;
    }
    actionError = failure;
    if (failure === null) announce("Asked the agent to show this conversation's subagents");
    render();
  }

  function showSidePane(): void {
    mode = "side_pane";
    selectedMessageID = null;
    unhalt();
  }

  function hostTool(): string | undefined {
    return app.getHostContext()?.toolInfo?.tool.name;
  }

  /**
   * Opens the pane for a `status` call about one turn, unless this view is a card. Unlike
   * `showSidePane`, it keeps the turn on screen. Returns whether it did.
   */
  function openPane(): boolean {
    if (mode === "side_pane" || startedAsInlineCard || unscopedCard || hostTool() === "start") {
      return false;
    }
    mode = "side_pane";
    drilledIn = selectedSessionID !== null && !autoSelected;
    unhalt();
    return true;
  }

  function onToolInput({ arguments: args }: AppEventMap["toolinput"]): void {
    // A `start` call has no turn yet; its result names the one to follow.
    if (args && "prompt" in args) {
      startedAsInlineCard = true;
      // Shown at once, before the server has a turn to report it in.
      prompt = typeof args["prompt"] === "string" ? args["prompt"] : null;
      promptTitle = typeof args["title"] === "string" ? args["title"].trim() || null : null;
      placeholder = "Starting OpenCode subagent…";
      render();
      return;
    }
    const input = StatusInputSchema.safeParse(args);
    if (!input.success || input.data.sessionID === undefined) return;
    const { sessionID, messageID, toolID, watch } = input.data;
    // A `watch` names no turn, so it releases no pin on the session it names.
    if (
      watch &&
      messageID === undefined &&
      toolID === undefined &&
      sessionID === selectedSessionID &&
      selectedMessageID !== null
    ) {
      follow(sessionID, selectedMessageID, true);
      return;
    }
    hostNamedNoTurn = messageID === undefined && toolID === undefined;
    hostPinnedTurn = messageID === undefined ? null : { sessionID, messageID };
    if (toolID === undefined || messageID !== undefined) {
      follow(sessionID, messageID ?? null, messageID !== undefined);
      return;
    }
    unhalt();
    reset(null, null);
    pendingToolInspect = { sessionID, toolID };
    placeholder = "Loading tool output…";
    render();
    resume();
  }

  /** Keeps a tool call the host loaded, if it belongs to the turn on screen. */
  function adoptTool(output: StatusToolOutput, first: boolean): void {
    const { sessionID, messageID, tool } = output;
    const pending = pendingToolInspect;
    if (pending && (sessionID !== pending.sessionID || tool.id !== pending.toolID)) return;
    const switched = adoptConversation(output.conversationID);
    // A card with no turn yet, a view this call opened, or a pane whose conversation it just
    // replaced shows the turn that ran it.
    const unfollowed =
      switched ||
      pending !== null ||
      ((selectedSessionID === null || autoSelected) && (mode === "inline" || first));
    if (!unfollowed) {
      const selected = selectedMessageID ?? selectedDetail?.messageID ?? null;
      if (sessionID !== selectedSessionID) return;
      if (selected !== null && messageID !== selected) return;
    }
    const opened = openPane();
    // Pinned: a follow-up queued behind that turn must not take its place.
    if (unfollowed) follow(sessionID, messageID, true);
    toolLoads.adopt(output);
    render();
    // A card may have stopped reading, and the pane's list has yet to be read.
    if (opened) resume();
    // The host's copy may predate the end of the turn.
    toolLoads.refreshOutrun();
  }

  function rejectToolResult(result: ToolResult): void {
    report("invalid_tool_result");
    placeholder = "Unrecognized tool result";
    // The side pane has no placeholder, so there the banner has to say it.
    actionError = mode === "side_pane" ? placeholder : toolErrorText(result);
  }

  function onToolResult(result: AppEventMap["toolresult"]): void {
    const first = !hostResultSeen;
    hostResultSeen = true;
    if (result.isError) {
      // Nothing on screen may stay actionable beside the failure.
      reset(null, null);
      placeholder = "OpenCode tool call failed";
      actionError = toolErrorText(result);
      render();
      resume();
      return;
    }
    const status = StatusOutputSchema.safeParse(result.structuredContent);
    if (status.success) {
      const output = status.data;
      // A scoped result lets `openPane` restore the pane an early unscoped watch had taken away.
      const rescoped = unscopedCard && output.conversationID !== undefined;
      if (rescoped) unscopedCard = false;
      switch (output.mode) {
        case "list":
          drilledIn = false;
          showSidePane();
          applyScope(output);
          if (scoped) {
            applySessions(output.sessions);
            listVersion = output.version;
          }
          break;
        case "watch":
          // It names no turn, so it must not release a pinned one. A card that follows the latest
          // turn holds that turn's ID without having pinned it.
          if (selectedMessageID !== null && !(mode === "inline" && hostNamedNoTurn)) {
            openPane();
            unhalt();
          } else {
            showSidePane();
          }
          applyWatch(output, selectedSessionID ?? undefined, true);
          break;
        case "detail":
          adoptConversation(output.conversationID);
          openPane();
          // The call that opened the view stays on the turn it named, as does one whose input
          // named this turn; any other later one does not pin.
          follow(
            output.sessionID,
            output.messageID,
            (first && !hostNamedNoTurn) ||
              (hostPinnedTurn?.sessionID === output.sessionID &&
                hostPinnedTurn.messageID === output.messageID),
          );
          // A snapshot already polled for this turn is newer than the host's copy. A cancelled turn
          // is no longer read, so there only the host's copy can show that its ID is in use again.
          if (selectedDetail && cancelledMessageID === null) detailStale = true;
          else applyDetail(output);
          break;
        case "tool":
          adoptTool(output, first);
          // The pane comes back even if the call was not of the turn on screen.
          if (rescoped && openPane()) {
            render();
            resume();
          }
          return;
      }
      render();
      resume();
      return;
    }
    // Only `status` results carry a `mode`. A malformed one names no turn to follow, though its
    // `sessionID` alone would pass for the result of another tool.
    const content: unknown = result.structuredContent;
    if (typeof content === "object" && content !== null && "mode" in content) {
      reset(null, null);
      rejectToolResult(result);
      render();
      resume();
      return;
    }
    const turn = TurnResultSchema.safeParse(content);
    if (turn.success) {
      startedAsInlineCard = true;
      promptMessageID ??= turn.data.messageID ?? null;
      hostPinnedTurn = null;
      adoptConversation(turn.data.conversationID);
      follow(turn.data.sessionID, turn.data.messageID ?? null);
      return;
    }
    rejectToolResult(result);
    render();
  }

  function onToolCancelled({ reason }: AppEventMap["toolcancelled"]): void {
    haltKind = "cancelled";
    interrupt?.abort();
    placeholder = "Tool call cancelled";
    actionError = reason ? `Tool call cancelled: ${reason}` : "Tool call cancelled.";
    render();
  }

  function onVisibilityChange(): void {
    if (document.hidden) {
      interrupt?.abort();
      syncTicker();
      return;
    }
    retryOnce();
    render();
    void poll();
  }

  function onFocus(): void {
    if (document.hidden) return;
    retryOnce();
    void poll();
  }

  // A finished session held in place by focus moves once the focus has left it. A pointer press
  // moves focus before its click, so then the click's own render does it.
  function onFocusOut(): void {
    if (mode === "side_pane" && !pointerDown) setTimeout(render, 0);
  }
  const onPointerDown = () => {
    pointerDown = true;
  };
  const onPointerUp = () => {
    pointerDown = false;
  };

  app.addEventListener("toolinput", onToolInput);
  app.addEventListener("toolresult", onToolResult);
  app.addEventListener("toolcancelled", onToolCancelled);
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.addEventListener("pointerup", onPointerUp);
  document.addEventListener("pointercancel", onPointerUp);
  window?.addEventListener("focus", onFocus);
  root.addEventListener("pointerdown", onPointerDown);
  root.addEventListener("focusout", onFocusOut);
  render();

  return {
    /** The host context is known only now: a `status` view is the pane from the start. */
    connected(): void {
      if (disposed || hostTool() !== "status" || !openPane()) return;
      render();
      resume();
    },
    setTheme(next: Theme): void {
      if (next === theme) return;
      theme = next;
      render();
    },
    connectionFailed(error: unknown): void {
      placeholder = "Not connected";
      actionError = `Could not connect to the host: ${messageOf(error)}. Reopen this view.`;
      render();
    },
    /** Ends polling, requests and timers and removes the view, when the host tears it down. */
    dispose(): void {
      if (disposed) return;
      disposed = true;
      selectionGen += 1;
      interrupt?.abort();
      lifetime.abort();
      syncTicker();
      app.removeEventListener("toolinput", onToolInput);
      app.removeEventListener("toolresult", onToolResult);
      app.removeEventListener("toolcancelled", onToolCancelled);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
      window?.removeEventListener("focus", onFocus);
      root.removeEventListener("pointerdown", onPointerDown);
      root.removeEventListener("focusout", onFocusOut);
      unmount(root);
    },
  };
}
