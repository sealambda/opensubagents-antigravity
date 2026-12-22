// SPDX-License-Identifier: MPL-2.0
import type { StatusDetailOutput, StatusInput, StatusToolOutput } from "../shared/schema.js";
import { isCurrentCopy, isFinishedTool, isTerminalState } from "./helpers.js";
import { fetchStatus, type HostApp, messageOf, withoutPatchLinks } from "./host.js";
import { listedToolIDs, loadedStatus, type ToolLoad } from "./transcript.js";

/** What loading a tool call needs from the view that shows it. */
export interface ToolLoadContext {
  readonly app: HostApp;
  readonly document: Document;
  /** Aborted when the view is torn down. */
  readonly lifetime: AbortSignal;
  /** The turn on screen. */
  readonly detail: () => StatusDetailOutput | null;
  readonly scope: () => Pick<StatusInput, "conversationID">;
  readonly render: () => void;
  readonly announce: (message: string) => void;
}

export interface ToolLoads {
  readonly copies: ReadonlyMap<string, ToolLoad>;
  /** Reads a call the reader asked for. */
  readonly request: (toolID: string) => void;
  /** Keeps the copy the host loaded of a call of the turn on screen. */
  readonly adopt: (output: StatusToolOutput) => void;
  /** Holds the copies against a newer snapshot of the same or a first turn. */
  readonly reconcile: (detail: StatusDetailOutput) => void;
  /** Reads again the copies that the end of the turn left unfinished. */
  readonly refreshOutrun: () => void;
  /** Drops everything, as the turn on screen is left behind. */
  readonly clear: () => void;
}

/**
 * The full copies of the selected turn's tool calls, read one at a time: the host caps the
 * concurrent calls of a view.
 */
export function createToolLoads({
  app,
  document,
  lifetime,
  detail,
  scope,
  render,
  announce,
}: ToolLoadContext): ToolLoads {
  const copies = new Map<string, ToolLoad>();
  /** The newest source of each call's copy, so an older read that answers late is dropped. */
  const sources = new Map<string, number>();
  /** Never reused, so a read from before `clear` cannot match a source taken after it. */
  let sourceCount = 0;
  const queue: string[] = [];
  let draining = false;
  /** Aborts the read that is out. */
  let reading: AbortController | null = null;

  function clear(): void {
    copies.clear();
    sources.clear();
    queue.length = 0;
    reading?.abort();
    reading = null;
  }

  function takeSource(toolID: string): number {
    sourceCount += 1;
    sources.set(toolID, sourceCount);
    return sourceCount;
  }

  /**
   * An unfinished copy of a call that the ended turn's parts leave out: no preview will replace
   * it, so it would read as running for good. A failed refresh waits for the reader to retry.
   */
  function isOutrun(toolID: string): boolean {
    const turn = detail();
    if (!turn || !isTerminalState(turn.state)) return false;
    const load = copies.get(toolID);
    return (
      load?.state === "loaded" &&
      !load.final &&
      !load.refreshing &&
      load.refreshError === undefined &&
      !isFinishedTool(load.tool.status) &&
      !listedToolIDs(turn.parts).has(toolID)
    );
  }

  /** False once something else, such as the host's copy, has settled a queued call. */
  function isDue(toolID: string): boolean {
    const load = copies.get(toolID);
    if (load?.state === "loading") return true;
    return (load?.state === "loaded" && load.refreshing === true) || isOutrun(toolID);
  }

  /** Shows a call as being read. A copy already on screen stays there meanwhile. */
  function markReading(toolID: string): void {
    const shown = copies.get(toolID);
    copies.set(
      toolID,
      shown?.state === "loaded"
        ? { ...shown, refreshing: true, refreshError: undefined }
        : {
            state: "loading",
            retrying: shown?.state === "error" || (shown?.state === "loading" && shown.retrying),
          },
    );
  }

  /** A copy already on screen stays there if reading it again fails. */
  async function read(toolID: string): Promise<void> {
    const turn = detail();
    if (!turn) return;
    const { sessionID, messageID, workspaceUri: workspaceAtStart } = turn;
    const source = takeSource(toolID);
    const atTerminal = isTerminalState(turn.state);
    const shown = copies.get(toolID);
    // The reader was told of a failure, so the success of a retry has to be said too.
    const retrying =
      shown?.state === "loading"
        ? shown.retrying === true
        : shown?.state === "loaded" &&
          (shown.refreshing === true || shown.refreshError !== undefined);
    markReading(toolID);
    render();
    const request = new AbortController();
    reading = request;
    let load: ToolLoad;
    try {
      const prompt = messageID === null ? {} : { messageID };
      const output = await fetchStatus(
        app,
        { mode: "tool", input: { ...scope(), sessionID, ...prompt, toolID } },
        AbortSignal.any([lifetime, request.signal]),
      );
      if (output.sessionID !== sessionID || output.tool.id !== toolID) {
        throw new Error("status returned another tool call");
      }
      // A workspace dropped or moved while the read was out, or another one in the answer, cannot
      // vouch for its links.
      const workspace = detail()?.workspaceUri;
      const vouched =
        workspace !== undefined &&
        workspace === workspaceAtStart &&
        output.workspaceUri === workspace;
      load = {
        state: "loaded",
        tool: vouched ? output.tool : withoutPatchLinks(output.tool),
        messageID: output.messageID,
        workspaceUri: output.workspaceUri,
        final: atTerminal,
        source: "ui",
      };
    } catch (error) {
      // Read now: a newer preview may have dropped the copy, which must then stay dropped.
      const copy = copies.get(toolID);
      load =
        copy?.state === "loaded"
          ? {
              ...copy,
              refreshing: false,
              refreshError: `Could not refresh output: ${messageOf(error)}`,
            }
          : { state: "error", message: `Could not load the output: ${messageOf(error)}` };
    } finally {
      if (reading === request) reading = null;
    }
    // Dropped if the turn was left behind, or if the host's copy superseded this read.
    if (lifetime.aborted || sources.get(toolID) !== source) return;
    copies.set(toolID, load);
    // A first success is read out by the focus moving to its confirmation, if the focus is still
    // on the call. A retry's focus is there already, so only the live region can say it.
    const active = document.activeElement;
    const movedAway =
      shown?.state === "loading" &&
      !(active instanceof HTMLElement && active.dataset["focus"] === `load:${toolID}`);
    const failed = load.state === "error" ? load.message : undefined;
    const problem = load.state === "loaded" ? load.refreshError : failed;
    if (problem !== undefined) announce(problem);
    else if (load.state === "loaded" && (retrying || movedAway)) announce(loadedStatus(load.tool));
    render();
    // The turn may have ended while this read was out.
    refreshOutrun();
  }

  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    try {
      while (!lifetime.aborted && queue.length > 0) {
        const toolID = queue.shift();
        if (toolID !== undefined && isDue(toolID)) await read(toolID);
      }
    } finally {
      draining = false;
    }
  }

  /** The reader's press shows at once and goes ahead of the background refreshes. */
  function request(toolID: string): void {
    if (!detail()) return;
    markReading(toolID);
    const queued = queue.indexOf(toolID);
    if (queued !== -1) queue.splice(queued, 1);
    queue.unshift(toolID);
    render();
    void drain();
  }

  function refreshOutrun(): void {
    for (const toolID of copies.keys()) {
      if (isOutrun(toolID) && !queue.includes(toolID)) queue.push(toolID);
    }
    void drain();
  }

  function adopt({ messageID, tool, workspaceUri }: StatusToolOutput): void {
    const shown = copies.get(tool.id);
    // The host may have asked with a smaller `maxBytes`: never trade a whole copy for a clipped one.
    const downgrade =
      tool.clipped === true &&
      shown?.state === "loaded" &&
      shown.messageID === messageID &&
      !shown.tool.clipped &&
      isCurrentCopy(shown.tool, tool);
    if (downgrade) return;
    // Supersedes any read of this call still out.
    takeSource(tool.id);
    // The host may have prepared its copy before the session moved. Before any detail is here,
    // `reconcile` checks the workspace.
    const turn = detail();
    const vouched =
      workspaceUri !== undefined && (turn === null || workspaceUri === turn.workspaceUri);
    copies.set(tool.id, {
      state: "loaded",
      tool: vouched ? tool : withoutPatchLinks(tool),
      messageID,
      workspaceUri,
      source: "host",
    });
  }

  function reconcile({ messageID, parts, workspaceUri }: StatusDetailOutput): void {
    const listed = listedToolIDs(parts);
    for (const [toolID, load] of copies) {
      if (load.state !== "loaded") continue;
      // A call the host loaded before any detail arrived can prove to be another turn's.
      const otherTurn = load.messageID !== null && load.messageID !== messageID;
      // A full copy of a running call would freeze it, so a newer preview replaces it.
      if (otherTurn || (listed.has(toolID) && !isFinishedTool(load.tool.status))) {
        copies.delete(toolID);
      } else if (load.workspaceUri !== workspaceUri) {
        // An unnamed or changed workspace cannot vouch for file links on cached tool copies.
        copies.set(toolID, { ...load, tool: withoutPatchLinks(load.tool) });
      }
    }
  }

  return { copies, request, adopt, reconcile, refreshOutrun, clear };
}
