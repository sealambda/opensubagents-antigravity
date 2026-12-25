// SPDX-License-Identifier: MPL-2.0
// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import opencodeDarkUrl from "../assets/opencode-logo-dark.svg";
import opencodeLightUrl from "../assets/opencode-logo-light.svg";
import sealambdaDarkUrl from "../assets/sealambda-logo-dark.svg";
import sealambdaLightUrl from "../assets/sealambda-logo-light.svg";
import {
  MAX_WAIT_MS,
  OPENCODE_URL,
  SEALAMBDA_URL,
  UI_POLL_RETRY_MAX_MS,
} from "../src/shared/constants.js";
import type {
  CancelOutcome,
  RunState,
  SessionSummary,
  StatusDetailOutput,
  StatusInput,
  StatusListOutput,
  ToolCallView,
  TurnPart,
} from "../src/shared/schema.js";
import { createAppController, type HostApp } from "../src/ui/controller.js";
import { DIFF_FOLD_ROWS, parseDiff } from "../src/ui/diff.js";
import {
  externalUrl,
  formatCost,
  formatDuration,
  formatTokens,
  isTerminalState,
  validateFileUri,
  workspaceRelative,
} from "../src/ui/helpers.js";
import { type RenderCallbacks, renderInlineCard, renderSidePane } from "../src/ui/render.js";
import { defaultSession, groupSessions } from "../src/ui/sessions.js";

const UI_DIR = path.resolve(import.meta.dirname, "../src/ui");

const tool = (overrides: Partial<ToolCallView> = {}): ToolCallView => ({
  id: "tool_1",
  name: "read",
  status: "completed",
  summary: "Read a file",
  ...overrides,
});

const toolPart = (overrides: Partial<ToolCallView> = {}): TurnPart => {
  const view = tool(overrides);
  return { type: "tool", id: view.id, tool: view };
};

const textPart = (text: string, id = "text_1"): TurnPart => ({ type: "text", id, text });

function turn(overrides: Partial<StatusDetailOutput> = {}): StatusDetailOutput {
  return {
    mode: "detail",
    sessionID: "ses_1",
    messageID: "msg_1",
    title: "Audit the parser",
    version: "v1",
    unchanged: false,
    state: "running",
    queued: false,
    directory: "/work/repo",
    startedAt: 1_000,
    updatedAt: 2_000,
    parts: [],
    tools: [],
    diffs: [],
    diffFailed: false,
    text: "",
    pendingPermissions: [],
    pendingForms: [],
    tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
    cost: 0.04,
    error: null,
    truncated: false,
    ...overrides,
  };
}

const summary = (
  sessionID: string,
  state: SessionSummary["state"],
  overrides: Partial<SessionSummary> = {},
): SessionSummary => ({
  sessionID,
  title: `title of ${sessionID}`,
  directory: "/work/repo",
  state,
  createdAt: 1_000,
  activityAt: 2_000,
  updatedAt: 2_000,
  ...overrides,
});

interface CallbackCall {
  readonly name: string;
  readonly args: string;
}

/** Records every callback by name, so only the names the assertions need are fixed. */
function recordingCallbacks(calls: CallbackCall[]): RenderCallbacks {
  return new Proxy({} as RenderCallbacks, {
    get:
      (_target, name) =>
      (...args: unknown[]) => {
        calls.push({ name: String(name), args: JSON.stringify(args) });
      },
  });
}

function newRoot(): HTMLElement {
  const root = document.createElement("div");
  document.body.replaceChildren(root);
  return root;
}

function buttons(root: ParentNode, label: string | RegExp): HTMLButtonElement[] {
  return [...root.querySelectorAll("button")].filter((element) =>
    typeof label === "string"
      ? element.textContent === label
      : label.test(element.textContent ?? ""),
  );
}

function button(root: ParentNode, label: string | RegExp): HTMLButtonElement {
  const [found] = buttons(root, label);
  if (!found) throw new Error(`No ${label} button was rendered`);
  return found;
}

describe("validateFileUri", () => {
  const WORKSPACE = "file:///work/repo";

  it.each([
    ["file:///work/repo/src/index.ts", "file:///work/repo/src/index.ts"],
    ["file://localhost/work/repo/a.ts", "file:///work/repo/a.ts"],
    ["file:///work/repo/docs/my%20notes.md", "file:///work/repo/docs/my%20notes.md"],
    ["file:///work/repo", "file:///work/repo"],
  ])("accepts %s", (uri, href) => {
    expect(validateFileUri(uri, WORKSPACE)).toBe(href);
  });

  it.each([
    undefined,
    null,
    "",
    "/work/repo/a.ts",
    "https://example.com/work/repo/a.ts",
    "file://evil.example/etc/passwd",
    "file://evil.example/work/repo/a.ts",
    "file:///etc/passwd",
    "file:///work/repo-evil/a.ts",
    "file:///work/repo/../repo/a.ts",
    "file:///work/repo/%2e%2e/secret",
    "file:///work/repo/..%2F..%2Fsecret",
    "file:///work/repo/a%00.ts",
    "file:///work/repo/%E0%A4%A",
  ])("rejects %j", (uri) => {
    expect(validateFileUri(uri, WORKSPACE)).toBeNull();
  });

  it("rejects everything under a workspace URI that is itself unusable", () => {
    expect(validateFileUri("file:///work/repo/a.ts", "https://work/repo")).toBeNull();
  });

  it("opens nothing when the server named no workspace to vouch for it", () => {
    expect(validateFileUri("file:///work/repo/a.ts", undefined)).toBeNull();
  });
});

describe("externalUrl", () => {
  it.each(["https://example.com/a", "http://example.com/"])("accepts %s", (href) => {
    expect(externalUrl(href)).toBe(href);
  });

  it.each(["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "a/b.md", ""])(
    "rejects %j",
    (href) => {
      expect(externalUrl(href)).toBeNull();
    },
  );
});

describe("formatting", () => {
  it.each([0, -1, Number.NaN])("has no label for a cost of %s", (cost) => {
    expect(formatCost(cost)).toBeNull();
  });

  it.each([
    [0.04, "$0.04"],
    [0.0425, "$0.0425"],
  ])("labels a cost of %s in dollars", (cost, label) => {
    expect(formatCost(cost)).toBe(label);
  });

  it.each([
    [10, "10"],
    [18_400, "18.4k"],
    [1_200_000, "1.2M"],
  ])("shortens %s tokens", (count, label) => {
    expect(formatTokens(count)).toBe(label);
  });

  it.each([
    ["/work/repo/src/a.ts", "file:///work/repo", "src/a.ts"],
    ["/work/repo-evil/a.ts", "file:///work/repo", "/work/repo-evil/a.ts"],
    ["/work/repo/a.ts", undefined, "/work/repo/a.ts"],
    ["src/a.ts", "file:///work/repo", "src/a.ts"],
  ])("shows %s under %s as %s", (file, workspace, shown) => {
    expect(workspaceRelative(file, workspace)).toBe(shown);
  });

  it("formats durations as readable, distinct labels", () => {
    const labels = [0, 5_000, 65_000, 3_600_000].map(formatDuration);

    for (const label of labels) expect(label).toMatch(/^(?!.*(NaN|undefined)).*\d/);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it.each([
    ["running", false],
    ["needs_input", false],
    ["succeeded", true],
    ["failed", true],
    ["interrupted", true],
  ] as const)("knows whether %s is terminal", (state, terminal) => {
    expect(isTerminalState(state)).toBe(terminal);
  });
});

describe("groupSessions", () => {
  const sessions = [
    summary("old_run", "running", { createdAt: 9, activityAt: 1 }),
    summary("done", "succeeded", { createdAt: 1, activityAt: 9 }),
    summary("blocked", "needs_input", { createdAt: 5, activityAt: 5 }),
  ];
  const ids = (group: readonly SessionSummary[]) => group.map((session) => session.sessionID);
  const none = { held: new Set<string>(), previousActive: [] };

  it("separates unfinished sessions, latest activity first", () => {
    const groups = groupSessions(sessions, none);

    expect(ids(groups.active)).toEqual(["blocked", "old_run"]);
    expect(ids(groups.completed)).toEqual(["done"]);
  });

  it("keeps a held session that finished in its place", () => {
    const groups = groupSessions(sessions, {
      held: new Set(["done"]),
      previousActive: ["blocked", "done", "old_run"],
    });

    expect(ids(groups.active)).toEqual(["blocked", "done", "old_run"]);
    expect(groups.completed).toEqual([]);
  });

  it.each([
    ["the latest unfinished session", sessions, [], "blocked"],
    [
      "a retrying one over a later finished one",
      [
        summary("done", "succeeded", { activityAt: 9 }),
        summary("again", "retrying", { activityAt: 1 }),
      ],
      [],
      "again",
    ],
    [
      "the latest of all when all have finished",
      [summary("old", "failed", { activityAt: 1 }), summary("new", "succeeded", { activityAt: 2 })],
      [],
      "new",
    ],
    ["another one than a session found gone", sessions, ["blocked"], "old_run"],
    ["nothing from an empty list", [], [], undefined],
  ] as const)("opens %s unasked", (_label, listed, skip, expected) => {
    expect(defaultSession(listed, new Set(skip))).toBe(expected);
  });
});

describe("parseDiff", () => {
  const code = (patch: string) =>
    parseDiff(patch).map((row) =>
      "oldLine" in row ? [row.kind, row.oldLine, row.newLine, row.text] : [row.kind, row.text],
    );

  it("counts hunk lines, so that removed `--` comments are not file headers", () => {
    const patch = [
      "--- a/q.sql",
      "+++ b/q.sql",
      "@@ -10,3 +10,3 @@ SELECT",
      " keep",
      "--- old comment",
      "+++ new comment",
      " tail",
      "",
    ].join("\n");

    expect(code(patch)).toEqual([
      ["hunk", "@@ -10,3 +10,3 @@ SELECT"],
      ["context", 10, 10, "keep"],
      ["del", 11, null, "-- old comment"],
      ["add", null, 11, "++ new comment"],
      ["context", 12, 12, "tail"],
    ]);
  });

  it("numbers several hunks, omitted counts and the missing newline note", () => {
    const patch = [
      "@@ -1 +1 @@",
      "-a",
      "\\ No newline at end of file",
      "+b",
      "@@ -5,0 +6,2 @@",
      "+c",
      "+d",
    ].join("\n");

    expect(code(patch)).toEqual([
      ["hunk", "@@ -1 +1 @@"],
      ["del", 1, null, "a"],
      ["note", "No newline at end of file"],
      ["add", null, 1, "b"],
      ["hunk", "@@ -5,0 +6,2 @@"],
      ["add", null, 6, "c"],
      ["add", null, 7, "d"],
    ]);
  });

  it("reads the next header after a hunk that was cut short", () => {
    expect(code("@@ -1,9 +1,9 @@\n a\n@@ -20 +20 @@\n+z")).toEqual([
      ["hunk", "@@ -1,9 +1,9 @@"],
      ["context", 1, 1, "a"],
      ["hunk", "@@ -20 +20 @@"],
      ["add", null, 20, "z"],
    ]);
  });

  it("reads a CRLF patch whose blank context line lost its space", () => {
    expect(code("@@ -1,3 +1,3 @@\r\n a\r\n\r\n-b\r\n+c\r\n")).toEqual([
      ["hunk", "@@ -1,3 +1,3 @@"],
      ["context", 1, 1, "a"],
      ["context", 2, 2, ""],
      ["del", 3, null, "b"],
      ["add", null, 3, "c"],
    ]);
  });

  it.each(["", "Binary files a/x and b/x differ", "rename from a\nrename to b", "+x"])(
    "finds no hunks in %j",
    (patch) => {
      expect(parseDiff(patch)).toEqual([]);
    },
  );
});

describe("source invariants", () => {
  const sources = readdirSync(UI_DIR)
    .filter((name) => /\.(ts|html)$/.test(name))
    .map((name) => [name, readFileSync(path.join(UI_DIR, name), "utf8")] as const);
  const FORBIDDEN =
    /innerHTML|outerHTML|dangerouslySetInnerHTML|insertAdjacentHTML|<svg|animate-pulse|from "effect|package\.json/;

  it("reads every UI source", () => {
    expect(sources.map(([name]) => name)).toEqual(
      expect.arrayContaining(["app.html", "controller.ts", "markdown.ts", "render.ts"]),
    );
    expect('node.innerHTML = "x"').toMatch(FORBIDDEN);
  });

  it.each(sources)("keeps %s free of HTML injection and server code", (_name, source) => {
    expect(source).not.toMatch(FORBIDDEN);
  });

  const SEPARATORS = /[\u00b7\u2014]/;

  it.each(readdirSync(UI_DIR))("keeps %s free of middle dots and em-dashes", (name) => {
    expect("a \u00b7 b").toMatch(SEPARATORS);
    expect(readFileSync(path.join(UI_DIR, name), "utf8")).not.toMatch(SEPARATORS);
  });

  it("turns motion off outside any layer, so that utilities cannot turn it back on", () => {
    const css = readFileSync(path.join(UI_DIR, "styles.css"), "utf8");
    const at = css.indexOf("@media (prefers-reduced-motion: reduce)");
    const before = css.slice(0, at);
    const depth = before.split("{").length - before.split("}").length;

    expect(at).toBeGreaterThan(-1);
    expect(depth).toBe(0);
  });

  it("mounts both live regions outside the app root", () => {
    const html = readFileSync(path.join(UI_DIR, "app.html"), "utf8");
    // Without the stylesheet link, which the test DOM would try to fetch.
    const page = new DOMParser().parseFromString(html.replace(/<link[^>]*>/, ""), "text/html");

    expect(page.querySelector('body > #live-status[role="status"]')).not.toBeNull();
    expect(page.querySelector('body > #live-alert[role="alert"]')).not.toBeNull();
    expect(page.title).toBe("OpenSubagents");
  });
});

describe("colour contrast of the fallback theme", () => {
  const css = readFileSync(path.join(UI_DIR, "styles.css"), "utf8");
  const PAIR = String.raw`light-dark\((#[\da-f]+),\s*(#[\da-f]+)\)`;

  /** The `[light, dark]` fallbacks of every `--color-<kind>-*` theme variable. */
  const palette = (kind: "fg" | "bg") =>
    [
      ...css.matchAll(
        new RegExp(String.raw`--color-(${kind}-\w+):\s*var\([\w-]+,\s*${PAIR}\)`, "g"),
      ),
    ].map(([, name = "", light = "", dark = ""]) => ({ name, colors: [light, dark] as const }));

  /** https://www.w3.org/TR/WCAG22/#dfn-relative-luminance */
  function luminance(hex: string): number {
    const digits =
      hex.length === 4 ? [...hex.slice(1)].map((d) => d + d) : hex.match(/[\da-f]{2}/g);
    const [r = 0, g = 0, b = 0] = (digits ?? []).map((pair) => {
      const channel = Number.parseInt(pair, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function contrast(a: string, b: string): number {
    const [darker = 0, lighter = 0] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return (lighter + 0.05) / (darker + 0.05);
  }

  const foregrounds = palette("fg");
  const backgrounds = palette("bg");
  const ring = css.match(
    new RegExp(String.raw`:focus-visible\s*\{\s*outline:[^;]*var\([\w-]+,\s*${PAIR}\)`),
  );
  const THEMES = [
    ["light", 0],
    ["dark", 1],
  ] as const;

  /** Every pair below `minimum`, described so that a failure names the colours to fix. */
  function failing(colors: typeof foregrounds, theme: 0 | 1, minimum: number): readonly string[] {
    return colors.flatMap((fg) =>
      backgrounds.flatMap((bg) => {
        const ratio = contrast(fg.colors[theme], bg.colors[theme]);
        return ratio >= minimum ? [] : [`${fg.name} on ${bg.name}: ${ratio.toFixed(2)}`];
      }),
    );
  }

  it("reads every fallback", () => {
    expect(foregrounds.map((color) => color.name)).toHaveLength(6);
    expect(backgrounds.map((color) => color.name)).toHaveLength(2);
    expect(ring).not.toBeNull();
    expect(contrast("#000", "#fff")).toBeCloseTo(21);
  });

  const linear = (hex: string) => {
    const digits =
      hex.length === 4 ? [...hex.slice(1)].map((d) => d + d) : hex.match(/[\da-f]{2}/g);
    return (digits ?? []).map((pair) => {
      const channel = Number.parseInt(pair, 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
  };

  /** https://bottosson.github.io/posts/oklab/ */
  function oklab(hex: string): number[] {
    const [r = 0, g = 0, b = 0] = linear(hex);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  }

  /** `color-mix(in oklab, …)` of two hex colours, as hex. */
  function mix(a: string, share: number, b: string): string {
    const other = oklab(b);
    const [light = 0, green = 0, blue = 0] = oklab(a).map(
      (value, index) => value * share + (other[index] ?? 0) * (1 - share),
    );
    const l = (light + 0.3963377774 * green + 0.2158037573 * blue) ** 3;
    const m = (light - 0.1055613458 * green - 0.0638541728 * blue) ** 3;
    const s = (light - 0.0894841775 * green - 1.291485548 * blue) ** 3;
    const channels = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    return `#${channels
      .map((channel) => {
        const clamped = Math.min(1, Math.max(0, channel));
        const encoded =
          clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
        return Math.round(encoded * 255)
          .toString(16)
          .padStart(2, "0");
      })
      .join("")}`;
  }

  /** The `[name, first, share, second]` of every `color-mix()` token. */
  const mixes = [
    ...css.matchAll(
      /--color-([\w-]+):\s*color-mix\(\s*in oklab,\s*var\(--color-([\w-]+)\) (\d+)%,\s*var\(--color-([\w-]+)\)/g,
    ),
  ].map(([, name = "", first = "", share = "", second = ""]) => ({
    name,
    first,
    share: Number(share) / 100,
    second,
  }));

  const mixed = (name: string, theme: 0 | 1) => {
    const token = mixes.find((candidate) => candidate.name === name);
    const color = (of: string) =>
      [...foregrounds, ...backgrounds].find((entry) => entry.name === of)?.colors[theme] ?? "";
    if (!token) throw new Error(`No color-mix token ${name}`);
    return mix(color(token.first), token.share, color(token.second));
  };

  // SC 1.4.11 asks 3:1; on the canvas, where most outlines sit, there is margin to spare.
  it.each(THEMES)("keeps %s control outlines visible on both surfaces", (_theme, index) => {
    const against = (name: string) => {
      const surface = backgrounds.find((color) => color.name === name)?.colors[index] ?? "";
      return contrast(mixed("line-control", index), surface);
    };

    expect(against("bg-primary")).toBeGreaterThan(3.5);
    expect(against("bg-secondary")).toBeGreaterThan(3);
  });

  it.each(THEMES)("keeps %s text readable on diff and alert tints", (_theme, index) => {
    const tints = ["diff-add-bg", "diff-del-bg", "diff-hunk-bg", "alert-warning-bg"];
    for (const tint of [...tints, "alert-danger-bg"]) {
      for (const name of ["fg-primary", "fg-secondary"]) {
        const ink = foregrounds.find((color) => color.name === name)?.colors[index] ?? "";
        expect(contrast(ink, mixed(tint, index)), `${name} on ${tint}`).toBeGreaterThan(4.5);
      }
    }
  });

  it.each(THEMES)("keeps all %s text at 7:1 or more (AAA)", (_theme, index) => {
    expect(failing(foregrounds, index, 7)).toEqual([]);
  });

  // https://opencode.ai/brand reserves these two for the OpenCode logo and wordmark.
  it("never uses the OpenCode logo inks", () => {
    const LOGO_INK = /#(?:1f1f1f|eee(?:eee)?)\b/i;

    for (const ink of ["#1F1F1F", "#eee", "#eeeeee"]) expect(ink).toMatch(LOGO_INK);
    expect(css).not.toMatch(LOGO_INK);
  });

  it.each(THEMES)("keeps the %s focus ring at 3:1 or more", (_theme, index) => {
    const colors = [ring?.[1] ?? "", ring?.[2] ?? ""] as const;

    expect(failing([{ name: "focus ring", colors }], index, 3)).toEqual([]);
  });

  it("outlines focus in the colour the ring utilities use", () => {
    const utility = css.match(
      new RegExp(String.raw`--color-ring-primary:\s*var\([\w-]+,\s*${PAIR}`),
    );

    expect(utility?.slice(1)).toEqual(ring?.slice(1));
  });
});

describe("markdown", () => {
  function markdown(source: string, calls: CallbackCall[] = []): HTMLElement {
    const root = newRoot();
    renderInlineCard(
      root,
      turn({ state: "running", parts: [textPart(source)] }),
      recordingCallbacks(calls),
    );
    const region = root.querySelector<HTMLElement>('[aria-label="Latest activity"]');
    if (!region) throw new Error("No activity was rendered");
    return region;
  }

  const headings = (root: ParentNode) =>
    [
      ...root.querySelectorAll(
        '[aria-label="Latest activity"] :is(h1,h2,h3,h4,h5,h6), [aria-label="Result"] :is(h1,h2,h3,h4,h5,h6), [aria-label="Transcript"] :is(h1,h2,h3,h4,h5,h6)',
      ),
    ].map((heading) => heading.tagName);

  it("shifts headings below the card's own", () => {
    const region = markdown("# one\n\n## two\n\n### three\n\n#### four\n\n###### six");

    expect(headings(region.parentElement as HTMLElement)).toEqual(["H2", "H3", "H4", "H5", "H6"]);
  });

  it.each([
    ["inline card", ["H2", "H3"]],
    ["side pane", ["H3", "H4"]],
  ])("starts the headings of the %s one level under the title", (view, levels) => {
    const root = newRoot();
    // Prose that opens at `##` must not skip a level either.
    const detail = turn({ state: "succeeded", parts: [textPart("## one\n\n> ### two")] });
    if (view === "inline card") renderInlineCard(root, detail);
    else {
      const rail = {
        scoped: true,
        groups: null,
        completedOpen: null,
        unseen: new Set<string>(),
      };
      renderSidePane(root, rail, detail);
    }

    expect(headings(root)).toEqual(levels);
  });

  it("renders the allowlisted blocks and inline marks", () => {
    const region = markdown(
      "- [x] done\n- [ ] open\n\n3. three\n\n> quoted\n\n```ts\nconst a = 1 < 2;\n```\n\n" +
        "**bold** *em* ~~del~~ `a &amp; b`\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n---",
    );

    expect(region.querySelectorAll("ul > li")).toHaveLength(2);
    expect(
      [...region.querySelectorAll<HTMLInputElement>("input")].map((box) => [
        box.checked,
        box.disabled,
        box.getAttribute("aria-label"),
      ]),
    ).toEqual([
      [true, true, "Completed task"],
      [false, true, "Open task"],
    ]);
    expect(region.querySelector("ol")?.getAttribute("start")).toBe("3");
    expect(region.querySelector("blockquote")?.textContent).toBe("quoted");
    expect(region.querySelector("figcaption")?.textContent).toBe("ts");
    expect(region.querySelector("pre code")?.textContent).toBe("const a = 1 < 2;");
    for (const tag of ["strong", "em", "del", "hr", "table thead th", "table tbody td"]) {
      expect(region.querySelector(tag), tag).not.toBeNull();
    }
    expect(region.textContent).toContain("a &amp; b");
  });

  it("decodes character references in prose without parsing HTML", () => {
    expect(markdown("A &amp; B &#x3c;b&#62;").textContent).toContain("A & B <b>");
  });

  it("decodes named and numeric references", () => {
    expect(markdown("&mdash; &copy; &rarr; &#8212; &#x1F600;").textContent).toContain(
      "\u2014 \u00a9 \u2192 \u2014 \u{1F600}",
    );
  });

  it.each(["&constructor;", "&toString;", "&hasOwnProperty;"])("keeps %s as written", (name) => {
    expect(markdown(`see ${name} here`).textContent).toContain(`see ${name} here`);
  });

  // `marked` passes an image label through untouched, so these reach the view's own decoder.
  it.each(["&__proto__;", "&constructor;", "&#0;", "&#xD800;", "&#x110000;"])(
    "decodes nothing from %s",
    (reference) => {
      expect(markdown(`![${reference}](x)`).textContent).toContain(`[image: ${reference}]`);
    },
  );

  it("decodes the references of an image label", () => {
    expect(markdown("![&mdash;&#65;&#x42;](x)").textContent).toContain("[image: \u2014AB]");
  });

  it("leaves no invalid code point in prose", () => {
    expect(markdown("a &#0; &#xD800; &#x110000; b").textContent).toContain(
      "a \ufffd \ufffd \ufffd b",
    );
  });

  it("asks the host to open web links instead of navigating", () => {
    const calls: CallbackCall[] = [];
    const region = markdown("[docs](https://example.com/?a=1&amp;b=2) www.example.org", calls);
    const links = [...region.querySelectorAll("a")];
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    links[0]?.dispatchEvent(click);

    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/?a=1&b=2",
      "http://www.example.org/",
    ]);
    expect(click.defaultPrevented).toBe(true);
    expect(calls).toEqual([
      { name: "onOpenExternalLink", args: '["https://example.com/?a=1&b=2"]' },
    ]);
  });

  it.each([
    "[x](javascript:alert(1))",
    "[x](data:text/html,hi)",
    "[x](file:///etc/passwd)",
    "[x](relative/path.md)",
  ])("keeps %s as text", (source) => {
    const region = markdown(source);

    expect(region.querySelector("a")).toBeNull();
    expect(region.textContent).toContain(source);
  });

  it("shows raw HTML and images as text", () => {
    const region = markdown(
      '<script>window.__xss=1</script>\n\nhi <img src=x onerror="boom()"> ![a cat](https://t.example/p.png)',
    );

    expect(region.querySelector("script, img, svg, iframe")).toBeNull();
    expect(region.textContent).toContain("<script>window.__xss=1</script>");
    expect(region.textContent).toContain('<img src=x onerror="boom()">');
    expect(region.textContent).toContain("[image: a cat]");
  });
});

describe("raw markdown", () => {
  const SOURCE = "# Title\n\nbody **bold**";

  function card(
    raw = false,
    parts: TurnPart[] = [textPart(SOURCE)],
    state: StatusDetailOutput["state"] = "succeeded",
  ) {
    const root = newRoot();
    const calls: CallbackCall[] = [];
    renderInlineCard(root, turn({ state, parts }), recordingCallbacks(calls), { raw });
    const announced = () => calls.filter((c) => c.name === "onAnnounce").map((c) => c.args);
    return { root, calls, announced };
  }

  const output = (root: ParentNode) =>
    root.querySelector('[aria-label="Result"], [aria-label="Latest activity"]');

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the rendered text, or its source in raw mode", () => {
    expect(output(card().root)?.querySelector("h2")?.textContent).toBe("Title");

    const { root } = card(true);

    expect(output(root)?.querySelector("pre")?.textContent).toBe(SOURCE);
    expect(output(root)?.querySelector("h2")).toBeNull();
  });

  it("offers one raw toggle for the turn, in the overflow menu", () => {
    const { root, calls } = card(true, [textPart("a"), textPart("b", "text_2")]);
    const toggles = buttons(root, /Raw markdown/);

    expect(toggles).toHaveLength(1);
    expect(toggles[0]?.getAttribute("aria-pressed")).toBe("true");
    // The mark is for the eye only, so the accessible name stays "Raw markdown".
    expect(toggles[0]?.querySelector('[aria-hidden="true"]')?.textContent).toBe("✓");
    const menu = toggles[0]?.closest("details")?.querySelector("summary");
    expect(menu?.getAttribute("aria-label")).toBe("More actions");

    toggles[0]?.click();
    expect(calls.map((call) => call.name)).toContain("onToggleRaw");
  });

  it("copies the prose of the whole turn and says so", async () => {
    const write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const { root, announced } = card(false, [
      textPart("first"),
      toolPart(),
      textPart("second", "text_2"),
    ]);

    button(root, "Copy").click();

    await vi.waitFor(() => expect(buttons(root, "Copied")).toHaveLength(1));
    expect(write).toHaveBeenCalledWith("first\n\nsecond");
    expect(announced()).toEqual(['["Copied markdown"]']);
  });

  it("keeps Stop in the header while running and moves Copy into the overflow menu", () => {
    const { root } = card(false, [textPart(SOURCE)], "running");

    expect(buttons(root, "Stop")).toHaveLength(1);
    expect(buttons(root, /^Copy$/)).toHaveLength(0);
    expect(buttons(root, "Copy markdown")).toHaveLength(1);
  });

  it("selects the source for a manual copy when the clipboard is denied", async () => {
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    const { root, announced } = card();

    button(root, "Copy").click();

    await vi.waitFor(() => expect(getSelection()?.toString()).toBe(SOURCE));
    expect(button(root, /^Press (⌘C|Ctrl\+C)$/)).toBeDefined();
    expect(announced()[0]).toMatch(/Press (⌘C|Ctrl\+C)/);
  });

  it("offers no Copy without prose", () => {
    expect(buttons(card(false, [toolPart()]).root, "Copy")).toHaveLength(0);
  });

  it.each(["resolves", "rejects"])(
    "says nothing when the clipboard %s after the text has left the view",
    async (outcome) => {
      let settle: () => void = () => {};
      vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(
        new Promise((resolve, reject) => {
          settle = outcome === "resolves" ? () => resolve() : () => reject(new Error("denied"));
        }),
      );
      const { root, announced } = card();
      button(root, "Copy").click();

      renderInlineCard(
        root,
        turn({ sessionID: "ses_2", state: "succeeded", parts: [textPart("other")] }),
      );
      settle();
      await new Promise((resolve) => setTimeout(resolve));

      expect(announced()).toEqual([]);
    },
  );
});

describe("live updates of a turn", () => {
  const paneRail = {
    scoped: true,
    groups: null,
    completedOpen: null,
    unseen: new Set<string>(),
  };

  function renderPaneTurn(root: HTMLElement, detail: StatusDetailOutput) {
    renderSidePane(
      root,
      paneRail,
      detail,
      {},
      { selectedSessionID: detail.sessionID, drilledIn: true },
    );
  }

  it("keeps nodes, open disclosures and never wipes the view", () => {
    const root = newRoot();
    const first = turn({
      parts: [textPart("first"), toolPart({ input: "in" })],
      diffs: [{ file: "a.ts", status: "modified", additions: 1, deletions: 0, patch: "+a" }],
    });
    renderPaneTurn(root, first);
    const transcript = root.querySelector('[aria-label="Transcript"]');
    const prose = transcript?.firstElementChild;
    const disclosures = [
      ...root.querySelectorAll<HTMLDetailsElement>('[data-view="detail"] details'),
    ];
    for (const disclosure of disclosures) disclosure.open = true;
    const wipe = vi.spyOn(root, "replaceChildren");

    renderPaneTurn(root, {
      ...first,
      state: "succeeded",
      completedAt: 9_000,
      parts: [...first.parts, textPart("second", "text_2")],
    });

    expect(wipe).not.toHaveBeenCalled();
    expect(root.querySelector('[aria-label="Transcript"]')).toBe(transcript);
    expect(transcript?.firstElementChild).toBe(prose);
    expect([...root.querySelectorAll<HTMLDetailsElement>('[data-view="detail"] details')]).toEqual(
      disclosures,
    );
    expect(disclosures.every((disclosure) => disclosure.open)).toBe(true);
    expect(transcript?.textContent).toContain("second");
  });

  it("lists parts oldest first", () => {
    const root = newRoot();
    renderPaneTurn(root, turn({ parts: [textPart("alpha"), textPart("omega", "text_2")] }));
    const text = root.querySelector('[aria-label="Transcript"]')?.textContent ?? "";

    expect(text.indexOf("alpha")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("omega")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("alpha")).toBeLessThan(text.indexOf("omega"));
    expect(root.querySelector('[class*="flex-col-reverse"]')).toBeNull();
  });

  /** The pane that scrolls the turn, and the transcript inside it. */
  function scrollers(root: ParentNode) {
    const box = root.querySelector<HTMLElement>("[data-scroller]");
    const list = root.querySelector<HTMLElement>('[aria-label="Transcript"]');
    if (!box || !list) throw new Error("No transcript");
    return { box, list };
  }

  /** Effects that add the scroll listener run after the next frame. */
  const painted = () => new Promise((resolve) => setTimeout(resolve, 50));

  it("follows new output until the reader scrolls up", async () => {
    const root = newRoot();
    const parts = [textPart("one")];
    renderPaneTurn(root, turn({ parts }));
    await painted();
    const { box, list } = scrollers(root);
    // Clamps like a browser: no further than the last full view.
    let offset = 0;
    Object.defineProperties(box, {
      scrollHeight: { value: 500, configurable: true },
      clientHeight: { value: 100, configurable: true },
      scrollTop: {
        get: () => offset,
        set: (next: number) => {
          offset = Math.max(0, Math.min(next, box.scrollHeight - box.clientHeight));
        },
        configurable: true,
      },
    });
    const end = box.scrollHeight - box.clientHeight;
    box.scrollTop = end - 20;
    renderPaneTurn(root, turn({ parts: [...parts, textPart("two", "text_2")] }));
    expect(box.scrollTop).toBe(end);

    box.scrollTop = 20;
    box.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(buttons(root, "Jump to latest")).toHaveLength(1));
    renderPaneTurn(root, turn({ parts: [...parts, textPart("three", "text_3")] }));
    expect(box.scrollTop).toBe(20);

    button(root, "Jump to latest").click();
    await vi.waitFor(() => expect(buttons(root, "Jump to latest")).toHaveLength(0));
    expect(box.scrollTop).toBe(end);
    expect(document.activeElement).toBe(list);
  });

  it("jumps to the end of the transcript, not past the changed-files tray", async () => {
    const root = newRoot();
    const parts = [textPart("one")];
    renderPaneTurn(
      root,
      turn({
        parts,
        diffs: [{ file: "a.ts", status: "modified", additions: 1, deletions: 0, patch: "+a" }],
      }),
    );
    await painted();
    const { box, list } = scrollers(root);
    let offset = 0;
    Object.defineProperties(box, {
      scrollHeight: { value: 900, configurable: true },
      clientHeight: { value: 100, configurable: true },
      scrollTop: {
        get: () => offset,
        set: (next: number) => {
          offset = Math.max(0, Math.min(next, box.scrollHeight - box.clientHeight));
        },
        configurable: true,
      },
    });
    vi.spyOn(box, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 400, 100));
    // Transcript occupies y = 100..450 in scroll coordinates (changed files sit below at 450..900).
    vi.spyOn(list, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 100 - offset, 400, 350),
    );

    box.scrollTop = 0;
    box.dispatchEvent(new Event("scroll"));
    await vi.waitFor(() => expect(buttons(root, "Jump to latest")).toHaveLength(1));

    button(root, "Jump to latest").click();
    await vi.waitFor(() => expect(buttons(root, "Jump to latest")).toHaveLength(0));
    // Lands at transcript bottom (450 - 100 = 350), not document bottom (900 - 100 = 800).
    expect(box.scrollTop).toBe(350);
  });

  it("opens a long turn at its top", () => {
    const root = newRoot();
    const scroll = vi.spyOn(Element.prototype, "scrollTop", "set");

    renderPaneTurn(root, turn({ parts: [textPart("one")] }));

    expect(scroll).not.toHaveBeenCalled();
    scroll.mockRestore();
  });

  it.each(["summary", "button"])("never scrolls a focused %s out of view", async (selector) => {
    const root = newRoot();
    const parts = [textPart("one"), toolPart({ clipped: true })];
    renderPaneTurn(root, turn({ parts }));
    const { box, list } = scrollers(root);
    const control = list.querySelector<HTMLElement>(selector);
    if (!control) throw new Error(`No ${selector} in the transcript`);
    // Grows with the DOM, so the view still measures itself at the end before the new part lands.
    Object.defineProperties(box, {
      scrollHeight: { get: () => (list.childElementCount > 2 ? 700 : 500), configurable: true },
      clientHeight: { value: 100, configurable: true },
    });
    box.scrollTop = 400;
    control.focus();

    renderPaneTurn(root, turn({ parts: [...parts, textPart("two", "text_2")] }));

    expect(box.scrollTop).toBe(400);
    expect(document.activeElement).toBe(control);
    await vi.waitFor(() => expect(buttons(root, "Jump to latest")).toHaveLength(1));

    button(root, "Jump to latest").click();
    expect(box.scrollTop).toBe(600);
    expect(document.activeElement).toBe(list);
  });

  it("stays put when what the reader opened grew the transcript", async () => {
    const root = newRoot();
    const parts = [toolPart({ output: "long" })];
    renderPaneTurn(root, turn({ parts }));
    const { box } = scrollers(root);
    // Opening a tool call makes the content taller without any scroll event.
    Object.defineProperties(box, {
      scrollHeight: { value: 900, configurable: true },
      clientHeight: { value: 100, configurable: true },
    });
    box.scrollTop = 20;

    renderPaneTurn(root, turn({ parts: [...parts, textPart("two", "text_2")] }));

    expect(box.scrollTop).toBe(20);
    await vi.waitFor(() => expect(buttons(root, "Jump to latest")).toHaveLength(1));
  });

  it("never renders Jump to latest or a nested data-scroller in an inline card", () => {
    const root = newRoot();
    renderInlineCard(root, turn({ parts: [textPart("one"), textPart("two", "text_2")] }));

    expect(root.querySelector("[data-scroller]")).toBeNull();
    expect(buttons(root, "Jump to latest")).toHaveLength(0);
  });

  it("keeps narrow side-pane detail out of a phantom scroll container", () => {
    const root = newRoot();
    renderPaneTurn(root, turn({ parts: [textPart("one")] }));
    const detail = root.querySelector<HTMLElement>('[data-view="detail"]');
    const nav = root.querySelector<HTMLElement>("nav");

    expect(detail?.classList.contains("overflow-x-clip")).toBe(true);
    expect(detail?.classList.contains("overflow-x-hidden")).toBe(false);
    expect(detail?.classList.contains("@split:overscroll-contain")).toBe(true);
    expect(nav?.classList.contains("@split:overscroll-contain")).toBe(true);
  });
});

describe("card contents", () => {
  const render = (overrides: Partial<StatusDetailOutput>) => {
    const root = newRoot();
    renderInlineCard(root, turn(overrides));
    return root;
  };

  const paneRail = {
    scoped: true,
    groups: null,
    completedOpen: null,
    unseen: new Set<string>(),
  };

  const renderPane = (overrides: Partial<StatusDetailOutput>) => {
    const root = newRoot();
    const detail = turn(overrides);
    renderSidePane(
      root,
      paneRail,
      detail,
      {},
      { selectedSessionID: detail.sessionID, drilledIn: true },
    );
    return root;
  };

  it("titles the inline card under a labelled article with a compact status header band", () => {
    const root = render({ model: "anthropic/claude#high", state: "needs_input" });
    const article = root.querySelector("article");
    const header = root.querySelector("[data-card-header]");
    const heading = root.querySelector("h1");
    const status = root.querySelector('[aria-label="Subagent status"]');

    expect(heading?.textContent).toBe("Audit the parser");
    expect(article?.getAttribute("aria-labelledby")).toBe(heading?.id);
    expect(root.querySelectorAll("h1")).toHaveLength(1);
    expect(header).not.toBeNull();
    expect(status).not.toBeNull();
    for (const text of ["Needs input", "claude (high)", "$0.04", "Prompt & usage"]) {
      expect(root.textContent).toContain(text);
    }
  });

  it("collapses Activity, changed files, and Prompt & usage by default in an inline card", () => {
    const root = render({
      state: "succeeded",
      parts: [
        { type: "user", id: "u1", text: "Fix the bug" },
        toolPart({ id: "t1", name: "read" }),
        toolPart({ id: "t2", name: "edit", status: "error" }),
        textPart("Final answer\n".repeat(12)),
      ],
      diffs: [{ file: "a.ts", status: "modified", additions: 3, deletions: 1, patch: "+a" }],
    });
    const disclosures = [
      ...root.querySelectorAll<HTMLElement>(
        'summary[data-focus="activity"], summary[data-focus="changes"], summary[data-focus="prompt-usage"]',
      ),
    ].map((summary) => summary.parentElement as HTMLDetailsElement);

    expect(disclosures).toHaveLength(3);
    expect(disclosures.every((node) => !node.open)).toBe(true);
    expect(root.textContent).toContain("Activity");
    expect(root.textContent).toContain("2 steps, 1 failed");
    expect(root.textContent).toContain("1 file changed");
    expect(root.textContent).toContain("Prompt & usage");
    expect(buttons(root, "Show full result")).toHaveLength(1);
    expect(root.querySelector('[aria-label="Result"]')?.textContent).toContain("Final answer");
  });

  it("trims long Markdown results until Show full result is clicked, then collapses again", async () => {
    const body = [
      "## Summary",
      "Line 2",
      "Line 3",
      "Line 4",
      "```ts",
      "const a = 1;",
      "const b = 2;",
      "const c = 3;",
      "const d = 4;",
      "```",
      "BOTTOM_SENTINEL",
    ].join("\n");
    const root = render({ state: "succeeded", parts: [textPart(body)] });
    const result = () => root.querySelector('[aria-label="Result"]')?.textContent ?? "";

    expect(result()).toContain("Summary");
    expect(result()).not.toContain("BOTTOM_SENTINEL");
    const toggle = button(root, "Show full result");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    toggle.click();
    await vi.waitFor(() => expect(result()).toContain("BOTTOM_SENTINEL"));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Show less");

    toggle.click();
    await vi.waitFor(() => expect(result()).not.toContain("BOTTOM_SENTINEL"));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe("Show full result");
  });

  it("shows only the last 3 activity rows while running inline and expands full trace on demand", async () => {
    const root = render({
      state: "running",
      parts: [
        toolPart({ id: "t1", name: "bash", summary: "step one" }),
        toolPart({ id: "t2", name: "bash", summary: "step two" }),
        toolPart({ id: "t3", name: "bash", summary: "step three" }),
        toolPart({ id: "t4", name: "bash", summary: "step four" }),
      ],
    });
    const tail = root.querySelector('[aria-label="Latest activity"]');

    expect(tail?.textContent).not.toContain("step one");
    expect(tail?.textContent).toContain("step two");
    expect(tail?.textContent).toContain("step three");
    expect(tail?.textContent).toContain("step four");

    const activity = root.querySelector<HTMLDetailsElement>('summary[data-focus="activity"]')
      ?.parentElement as HTMLDetailsElement;
    activity.open = true;
    activity.dispatchEvent(new Event("toggle"));

    await vi.waitFor(() =>
      expect(root.querySelector('[aria-label="Transcript"]')?.textContent).toContain("step one"),
    );
    expect(root.querySelector('[aria-label="Latest activity"]')).toBeNull();
  });

  it("keeps the overflow menu last in header actions so controls never shift past it", () => {
    for (const state of ["running", "succeeded"] as const) {
      const root = render({ state, parts: [textPart("done")] });
      const menu = root.querySelector('[data-focus="menu:turn"]')?.closest("details");
      expect(menu?.parentElement?.lastElementChild).toBe(menu);
    }
  });

  it.each([
    ["", "ses_1"],
    ["## Fix the `parser` in [docs](https://example.com)\n\nmore", "Fix the parser in docs"],
  ])("titles %j as %j", (title, shown) => {
    expect(render({ title }).querySelector("h1")?.textContent).toBe(shown);
  });

  it("freezes the elapsed time at completion", () => {
    const root = render({ state: "succeeded", completedAt: 66_000, updatedAt: 999_000 });

    expect(root.querySelector("[data-elapsed]")?.textContent).toBe("1m 05s");
    // The `dt` alone names the value, so it is announced once.
    expect(root.querySelector("[data-elapsed]")?.closest("dd")?.textContent).toBe("1m 05s");
    expect(root.querySelector('[title="Elapsed"]')).toBeNull();
  });

  it.each(["![](x)", "## ``"])("titles a turn by its session when %j is all markup", (title) => {
    expect(render({ title }).querySelector("h1")?.textContent).toBe("ses_1");
  });

  it.each(["", null])("shows a failure with only an HTTP status and error %j", (error) => {
    const root = render({ state: "failed", error, errorStatus: 500 });

    expect(root.querySelector("[data-alert]")?.textContent).toBe("HTTP 500 Request failed.");
  });

  it("measures the side-pane dashboard by itself and names the session total on a section", () => {
    const dashboard = renderPane({}).querySelector("[data-dashboard]");

    expect(dashboard?.classList.contains("@container")).toBe(true);
    expect(dashboard?.querySelector('section[aria-label="Session total"] > dl')).not.toBeNull();
    expect(dashboard?.querySelector("dl[aria-label]")).toBeNull();
  });

  it("keeps the header's state fields apart for a screen reader", () => {
    vi.useFakeTimers({ now: 200_000 });
    onTestFinished(() => void vi.useRealTimers());

    const state = renderPane({ queued: true }).querySelector("h2 + div");

    expect(state?.textContent).toBe("●Running, Queued, No output for 3m");
  });

  describe("top status dashboard (side pane)", () => {
    const kpis = (root: HTMLElement) =>
      root.querySelector("[data-dashboard] > dl")?.textContent ?? "";
    const breakdown = (root: HTMLElement) =>
      root.querySelector("[data-dashboard] details")?.textContent ?? "";

    it("renders provider, model, effort, elapsed, tokens, and reported cost at the top", () => {
      const tokens = {
        input: 18_000,
        output: 400,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
      };
      const root = renderPane({ model: "anthropic/claude#high", tokens });
      const text = kpis(root);

      expect(text).toContain("Provideranthropic");
      expect(text).toContain("Modelclaude");
      expect(text).toContain("Efforthigh");
      expect(text).toContain("Tokens18.4k");
      expect(text).toContain("Cost$0.04");
    });

    it("leaves an unreported cost to the usage breakdown", () => {
      const root = renderPane({ cost: 0 });

      expect(kpis(root)).toContain("ModelDefault");
      expect(kpis(root)).toContain("Tokens10");
      expect(kpis(root)).not.toContain("Cost");
      expect(root.textContent).not.toContain("Cost not reported");
      expect(breakdown(root)).toContain("CostNot reported");
    });

    it("opens the session totals from Usage & session inside the top dashboard", () => {
      const root = renderPane({});
      const usage = root.querySelector<HTMLDetailsElement>("[data-dashboard] details");

      expect(usage?.open).toBe(false);
      expect(usage?.querySelector("summary")?.textContent).toBe("Usage & session›");
      expect(usage?.querySelector('[aria-label="Session total"]')).not.toBeNull();
      for (const entry of [
        "Input1",
        "Output2",
        "Reasoning0",
        "Cache read3",
        "Cache write4",
        "Sessionses_1",
        "Workspacerepo",
      ]) {
        expect(breakdown(root)).toContain(entry);
      }
    });

    it("places the status dashboard above the prompt and transcript", () => {
      const root = renderPane({
        parts: [
          { type: "user", id: "u1", text: "Fix the race" },
          { type: "text", id: "t1", text: "Done." },
        ],
      });
      const dashboard = root.querySelector("[data-dashboard]");
      const prompt = root.querySelector("[data-prompt]");
      const stream = root.querySelector('[aria-label="Transcript"]');

      expect(dashboard?.compareDocumentPosition(prompt as Node)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
      expect(dashboard?.compareDocumentPosition(stream as Node)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    });
  });

  it("marks an ordinary queued turn", () => {
    const status = (root: HTMLElement) => root.querySelector("header")?.textContent ?? "";

    expect(status(render({ queued: true }))).toContain("Queued");
    expect(status(render({ queued: false }))).not.toContain("Queued");
  });

  it.each([
    ["running", "●", "Running"],
    ["retrying", "▲", "Retrying"],
    ["needs_input", "◆", "Needs input"],
    ["succeeded", "✓", "Done"],
    ["failed", "✕", "Failed"],
    ["interrupted", "■", "Stopped"],
  ] as const)("says %s in a shape and a word", (state, glyph, word) => {
    const root = render({ state });
    const status = root.querySelector('[aria-label="Subagent status"]');

    expect(status?.querySelector('[aria-hidden="true"]')?.textContent).toBe(glyph);
    expect(status?.textContent).toContain(word);
  });

  it.each([
    ["running", 5 * 60_000, "No output for 5m"],
    ["running", 59_000, null],
    ["needs_input", 5 * 60_000, null],
  ] as const)("hints at silence on a %s turn after %i ms", (state, silent, hint) => {
    const root = newRoot();
    const updatedAt = 10_000;
    renderInlineCard(root, turn({ state, updatedAt }), {}, { nowMs: updatedAt + silent });
    const status = root.querySelector("header")?.textContent ?? "";

    if (hint === null) expect(status).not.toContain("No output");
    else expect(status).toContain(hint);
  });

  it("counts the pending requests the server left out", () => {
    const root = render({
      state: "needs_input",
      omittedPermissionCount: 3,
      omittedFormCount: 1,
    });

    expect(root.textContent).toContain("+ 3 more pending approval requests in OpenCode");
    expect(root.textContent).toContain("+ 1 more pending form in OpenCode");
  });

  it("adds no landmarks or tab stops to blocks, and no nested vertical scrollers", () => {
    const root = render({
      parts: [
        textPart("```\ncode\n```\n\n| a |\n|---|\n| 1 |"),
        toolPart({ input: "i", output: "o", error: "e" }),
      ],
    });
    const blocks = [...root.querySelectorAll("pre, table, :has(> table)")];

    expect(blocks.length).toBeGreaterThanOrEqual(5);
    expect(
      blocks.filter((node) => node.hasAttribute("role") || node.hasAttribute("tabindex")),
    ).toEqual([]);
    expect(root.querySelector('[class*="max-h-"]')).toBeNull();
  });

  it("explains a turn queued behind one that waits for input", () => {
    const root = render({ state: "needs_input", queued: true });

    expect(root.textContent).toContain(
      "Queued. An earlier turn in this session is waiting for input in OpenCode.",
    );
  });

  it("shows pending forms with the session to answer them in", () => {
    const root = render({
      state: "needs_input",
      pendingForms: [{ id: "form_1", title: "Pick a region", description: "Where to deploy" }],
    });
    const forms = root.querySelector('[aria-label="Pending forms"]');

    expect(forms?.textContent).toContain("Pick a regionWhere to deploy");
    expect(root.textContent).toContain("Session ses_1");
  });

  it("distinguishes a failed diff from truncated output", () => {
    const failed = render({ diffFailed: true }).textContent;
    expect(failed).toContain("Diff summary unavailable.");
    expect(failed).not.toContain("Output truncated");

    const truncated = render({ truncated: true }).textContent;
    expect(truncated).toContain("Output truncated");
    expect(truncated).not.toContain("Diff summary unavailable.");
  });

  it("shows why a tool's output is bounded, and no patch inside its row", () => {
    const root = render({
      workspaceUri: "file:///work/repo",
      parts: [
        toolPart({
          upstreamTruncated: true,
          patches: [
            {
              file: "a.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -0,0 +1 @@\n+patched",
              fileUri: "file:///work/repo/a.ts",
            },
          ],
        }),
      ],
    });
    const row = root.querySelector('[aria-label="Latest activity"] details');

    expect(row?.textContent).not.toContain("patched");
    expect(row?.querySelector("ins, del, button")).toBeNull();
    expect(row?.textContent).toContain("Truncated by OpenCode (exceeded tool output limit).");
  });

  it("can stop a blocked turn", () => {
    const root = newRoot();
    const calls: CallbackCall[] = [];
    renderInlineCard(root, turn({ state: "needs_input" }), recordingCallbacks(calls));

    button(root, "Stop").click();

    expect(calls).toEqual([
      {
        name: "onStop",
        args: '[{"sessionID":"ses_1","messageID":"msg_1","incarnation":"1000"}]',
      },
    ]);
  });
});

describe("modified files", () => {
  function chips(fileUri: string | null | undefined) {
    const root = newRoot();
    const calls: CallbackCall[] = [];
    const diff = { file: "src/a.ts", status: "modified", additions: 1, deletions: 0, patch: "" };
    renderInlineCard(
      root,
      turn({
        workspaceUri: "file:///work/repo",
        diffs: [fileUri === undefined ? diff : { ...diff, fileUri }],
      }),
      recordingCallbacks(calls),
    );
    const files = root.querySelector<HTMLElement>('[aria-label="Modified files"]');
    for (const element of files?.querySelectorAll<HTMLElement>("button") ?? []) element.click();
    return {
      actionable: buttons(root, "Open").length > 0,
      named: files?.textContent?.includes("src/a.ts"),
      opened: calls.map((call) => call.args),
    };
  }

  it("opens the URI the server validated", () => {
    expect(chips("file:///work/repo/src/a.ts")).toEqual({
      actionable: true,
      named: true,
      opened: ['["file:///work/repo/src/a.ts"]'],
    });
  });

  it.each([
    undefined,
    null,
    "https://example.com/a.ts",
    "file://evil.example/etc/passwd",
    "file:///elsewhere/a.ts",
  ])("only names a file whose URI is %s", (fileUri) => {
    expect(chips(fileUri)).toEqual({ actionable: false, named: true, opened: [] });
  });
});

describe("diff view", () => {
  async function opened(patch: string) {
    const root = newRoot();
    const diff = { file: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch };
    renderInlineCard(root, turn({ diffs: [diff] }));
    const toggle = root.querySelector<HTMLButtonElement>("button[aria-controls]");
    toggle?.click();
    await vi.waitFor(() => expect(toggle?.getAttribute("aria-expanded")).toBe("true"));
    const panel = document.getElementById(toggle?.getAttribute("aria-controls") ?? "");
    if (!panel) throw new Error("No diff panel");
    return { root, panel };
  }

  const cells = (row: Element) => [...row.children].map((cell) => cell.textContent);

  it("draws both line numbers, a marker and the code of each row", async () => {
    const { panel } = await opened("@@ -4,2 +4,2 @@\n same\n-old\n+new");

    expect([...panel.querySelectorAll("[data-diff] > div > *")].slice(1).map(cells)).toEqual([
      ["4", "4", " ", "same"],
      ["5", "", "−", "old"],
      ["", "5", "+", "new"],
    ]);
    for (const row of panel.querySelectorAll("ins, del")) {
      expect(row.classList).toContain("no-underline");
    }
    expect(panel.querySelector("[data-diff]")?.classList).toContain("overflow-x-auto");
  });

  it("folds a long diff behind a button that says how much is left", async () => {
    const added = DIFF_FOLD_ROWS + 4;
    const { panel } = await opened(`@@ -0,0 +1,${added} @@\n${"+x\n".repeat(added)}`);
    const rows = () => panel.querySelectorAll("ins").length;
    // The hunk header is a row too.
    expect(rows()).toBe(DIFF_FOLD_ROWS - 1);

    button(panel, "Show 5 more lines").click();
    await vi.waitFor(() => expect(rows()).toBe(added));

    button(panel, "Show fewer lines").click();
    await vi.waitFor(() => expect(rows()).toBe(DIFF_FOLD_ROWS - 1));
  });

  it.each([
    ["", "No line diff to show."],
    ["Binary files a/x and b/x differ", "Binary or rename-only change; there is no line diff."],
    ["rename from a\nrename to b", "Binary or rename-only change; there is no line diff."],
    ["something else", "something else"],
  ])("describes the patch %j without hunks", async (patch, shown) => {
    const { panel } = await opened(patch);

    expect(panel.textContent).toBe(shown);
    expect(panel.querySelector("[data-diff]")).toBeNull();
  });
});

describe("turn layout", () => {
  const user = (text: string, extra: { id?: string; queued?: boolean } = {}): TurnPart => ({
    type: "user",
    id: "user_1",
    text,
    ...extra,
  });

  function card(overrides: Partial<StatusDetailOutput>) {
    const root = newRoot();
    renderInlineCard(root, turn(overrides));
    return root;
  }

  const prompts = (root: ParentNode) => [...root.querySelectorAll("[data-prompt]")];

  it("shows the prompts as plain text, a queued follow-up after the running work", () => {
    const root = card({
      parts: [
        user("**first** <b>x</b>"),
        user("and then", { id: "user_2", queued: true }),
        textPart("working"),
      ],
    });
    const stream = root.querySelector('[aria-label="Latest activity"]');

    expect(prompts(root).map((node) => node.textContent)).toEqual([
      "Queued follow-upand then",
      "Prompt**first** <b>x</b>",
    ]);
    expect(root.querySelector("b, strong")).toBeNull();
    expect(stream?.lastElementChild).toBe(prompts(root)[0]);
  });

  it.each([
    ["more than four lines", "1\n2\n3\n4\n5"],
    ["more than 280 characters", "x".repeat(281)],
  ])("clamps a prompt of %s", async (_label, text) => {
    const root = card({ parts: [user(text)] });
    const shown = () => root.querySelector("[data-prompt] p:nth-of-type(2)")?.textContent;
    const toggle = button(root, "Show full prompt");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(shown()).not.toBe(text);

    toggle.click();

    await vi.waitFor(() => expect(shown()).toBe(text));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Show less");
  });

  it("leaves a short prompt whole", () => {
    expect(buttons(card({ parts: [user("short")] }), /prompt/)).toHaveLength(0);
  });

  const step = (id: string, overrides: Partial<ToolCallView> = {}) =>
    toolPart({ id, startedAt: 1_000, completedAt: 1_100, ...overrides });

  it("folds three or more finished read-only calls into one row", () => {
    const root = card({
      parts: [
        step("a"),
        step("b"),
        step("c", { name: "grep" }),
        step("d", { name: "grep" }),
        step("e"),
        step("f"),
      ],
    });
    const groups = root.querySelectorAll("[data-tool-group]");

    expect(groups).toHaveLength(1);
    expect(groups[0]?.querySelector("summary")?.textContent).toBe("✓6 steps, 4 read, 2 grep, 0.1s");
    expect(groups[0]?.querySelectorAll("details")).toHaveLength(6);
  });

  it("keeps a tool call's name, target and duration apart for a screen reader", () => {
    const root = card({ parts: [step("a", { summary: "needle" })] });

    expect(root.querySelector('[data-focus="tool:a"]')?.textContent).toBe(
      "✓Done: read, needle, 0.1s›",
    );
  });

  it("never cuts a prompt preview inside a surrogate pair", () => {
    const root = card({ parts: [user(`${"x".repeat(279)}😀tail`)] });

    expect(root.querySelector("[data-prompt]")?.textContent).toContain("x\uFFFD…");
  });

  it.each([
    ["two calls", [step("a"), step("b")]],
    ["a running call in between", [step("a"), step("b"), step("c", { status: "running" })]],
    ["a failed call in between", [step("a"), step("b", { status: "error" }), step("c")]],
    ["calls that write", [step("a", { name: "edit" }), step("b", { name: "edit" }), step("c")]],
  ])("folds nothing for %s", (_label, parts) => {
    expect(card({ parts }).querySelector("[data-tool-group]")).toBeNull();
  });

  it("shows a tool's path from the workspace, the file name apart from its directory", () => {
    const root = card({
      workspaceUri: "file:///work/repo",
      parts: [step("a", { summary: "/work/repo/src/ui/a.ts" })],
    });
    const path = root.querySelector('[title="src/ui/a.ts"]');

    expect([...(path?.children ?? [])].map((node) => node.textContent)).toEqual([
      "src/ui/",
      "a.ts",
    ]);
  });

  it("sets an error notice apart from an informational one", () => {
    const root = card({
      parts: [
        { type: "notice", id: "n1", level: "info", text: "Compacted" },
        { type: "notice", id: "n2", level: "error", text: "Provider refused" },
      ],
    });

    expect([...root.querySelectorAll("[data-alert]")].map((node) => node.textContent)).toEqual([
      "Error: Provider refused",
    ]);
    expect(root.textContent).toContain("Compacted");
  });

  it("lists the changed files once, each with a disclosure and a sibling Open button", () => {
    const diff = {
      file: "/work/repo/src/a.ts",
      status: "added",
      additions: 3,
      deletions: 1,
      patch: "@@ -0,0 +1 @@\n+x",
      fileUri: "file:///work/repo/src/a.ts",
    };
    const root = card({
      workspaceUri: "file:///work/repo",
      parts: [toolPart({ patches: [diff] })],
      diffs: [diff, { ...diff, file: "/work/repo/b.ts", fileUri: null }],
    });
    const trays = root.querySelectorAll('[aria-label="Changes"]');
    const toggles = [...root.querySelectorAll("button[aria-controls]")];

    expect(trays).toHaveLength(1);
    expect(trays[0]?.querySelector("summary")?.textContent).toBe("2 files changed, +6, −2");
    expect(toggles.map((toggle) => toggle.getAttribute("aria-expanded"))).toEqual([
      "false",
      "false",
    ]);
    expect(toggles[0]?.textContent).toBe("▸Aadded: src/a.ts, +3, −1");
    expect(toggles[0]?.nextElementSibling?.textContent).toBe("Open");
    expect(toggles[1]?.nextElementSibling).toBeNull();
    expect(root.querySelector("summary button, button button, [data-diff]")).toBeNull();
  });

  it("gives every control a target of at least 24px", () => {
    const root = card({
      workspaceUri: "file:///work/repo",
      parts: [user("1\n2\n3\n4\n5"), step("a"), step("b"), step("c")],
      diffs: [
        {
          file: "a.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: "",
          fileUri: "file:///work/repo/a.ts",
        },
      ],
    });
    const controls = [...root.querySelectorAll("button, summary")];

    expect(controls.length).toBeGreaterThan(8);
    for (const control of controls) {
      const classes = [...control.classList];
      expect(
        classes.some((name) => name === "min-h-7" || name === "min-h-8"),
        control.outerHTML,
      ).toBe(true);
    }
  });

  it("enforces DESIGN.md: zero middots or em-dashes, borderless ghost controls, and row safe zones", () => {
    const root = card({
      model: "claude-agent/sonnet#high",
      state: "retrying",
      queued: true,
      retry: { attempt: 2, at: 100_000, message: "quota reached", type: "rate_limit", status: 429 },
      error: "quota reached",
      errorStatus: 429,
      workspaceUri: "file:///work/repo",
      parts: [user("1\n2\n3\n4\n5"), step("a"), step("b"), step("c"), textPart("Reply")],
      diffs: [
        {
          file: "/work/repo/src/a.ts",
          status: "modified",
          additions: 4,
          deletions: 0,
          patch: "@@ -1 +1 @@\n-a\n+b",
          fileUri: "file:///work/repo/src/a.ts",
        },
      ],
    });

    expect(root.textContent).not.toMatch(/[·—]/);

    // Secondary inline/row controls use ghost styling (no resting border box).
    for (const label of ["Show full prompt", "Open", "Copy markdown"]) {
      expect(button(root, label).classList.contains("border")).toBe(false);
    }
    const more = root.querySelector<HTMLElement>('[data-focus="menu:turn"]');
    expect(more?.classList.contains("border")).toBe(false);
    // Stop keeps its destructive border.
    expect(button(root, "Stop").classList.contains("border")).toBe(true);
    // Changed-file row has vertical safe-zone padding around the Open control.
    const fileRow = button(root, "Open").parentElement;
    expect(fileRow?.classList.contains("py-2")).toBe(true);

    // Side pane rail uses >= 8px gap between sibling session cards and zero forbidden separators.
    const paneRoot = newRoot();
    renderSidePane(
      paneRoot,
      {
        scoped: true,
        groups: {
          active: [
            summary("ses_1", "running"),
            { ...summary("ses_2", "retrying"), error: "HTTP 429: quota reached" },
          ],
          completed: [summary("ses_3", "succeeded")],
        },
        completedOpen: false,
        unseen: new Set(),
      },
      null,
      {},
      { selectedSessionID: "ses_1" },
    );
    expect(paneRoot.textContent).not.toMatch(/[·—]/);
    expect(paneRoot.querySelector("nav ul")?.classList.contains("gap-2")).toBe(true);
  });

  describe("retry alert", () => {
    const retry = { attempt: 2, at: 100_000, message: "rate limited", type: "api", status: 429 };
    const alert = (at: number, nowMs: number, status?: number) => {
      const root = newRoot();
      const { status: _status, ...rest } = retry;
      renderInlineCard(
        root,
        turn({
          state: "retrying",
          retry: { ...rest, at, ...(status === undefined ? {} : { status }) },
          error: "rate limited",
        }),
        {},
        { nowMs },
      );
      const alerts = root.querySelectorAll("[data-alert]");
      expect(alerts).toHaveLength(1);
      return [...(alerts[0]?.children ?? [])].map((line) => line.textContent);
    };

    it("counts down to a retry less than an hour away", () => {
      const [first, second] = alert(100_000, 58_000, 429);

      expect(first).toMatch(/^▲Retrying \(attempt 2\)Next at \d\d:\d\d \(in 42s\)$/);
      expect(second).toBe("HTTP 429 rate limited");
    });

    it("gives only the time of a retry an hour or more away", () => {
      const [first, second] = alert(3_700_000, 100_000);

      expect(first).toMatch(/^▲Retrying \(attempt 2\)Next at \d\d:\d\d$/);
      expect(second).toBe("rate limited");
    });

    it("says that a due retry is under way", () => {
      expect(alert(100_000, 100_000)[0]).toBe("▲Retrying (attempt 2)Retrying now…");
    });
  });

  it("puts the failure above the output, with its HTTP status", () => {
    const root = card({
      state: "failed",
      error: "Invalid key",
      errorStatus: 401,
      parts: [textPart("partial")],
    });
    const alert = root.querySelector("[data-alert]");
    const stream = root.querySelector('[aria-label="Result"]');

    expect(alert?.textContent).toBe("HTTP 401 Invalid key");
    expect(alert?.compareDocumentPosition(stream as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });
});

const PAYLOADS = [
  '<img src=x onerror="window.__xss=1">',
  "<script>window.__xss=1</script>",
  '"><svg onload=alert(1)>',
];

const RENDERED_FIELDS = [
  "title",
  "text",
  "name",
  "summary",
  "input",
  "output",
  "toolError",
  "diff",
  "patch",
  "error",
  "action",
  "resource",
  "message",
  "form",
];

function maliciousDetail(payload: string): StatusDetailOutput {
  const diff = (file: string, fileUri?: string) => ({
    file,
    status: "modified",
    additions: 1,
    deletions: 1,
    patch: `patch:${payload}`,
    ...(fileUri === undefined ? {} : { fileUri }),
  });
  return turn({
    title: `title:${payload}`,
    state: "needs_input",
    parts: [
      textPart(`text:${payload}`),
      toolPart({
        name: `name:${payload}`,
        status: "error",
        summary: `summary:${payload}`,
        input: `input:${payload}`,
        output: `output:${payload}`,
        error: `toolError:${payload}`,
      }),
    ],
    diffs: [
      diff("src/index.ts", "file:///work/repo/src/index.ts"),
      diff(`diff:${payload}`),
      diff("../secret.txt", "file:///work/repo/../secret.txt"),
      diff("/work/repo-evil/a.ts", "file:///work/repo-evil/a.ts"),
      diff("/etc/passwd", "file://evil.example/etc/passwd"),
    ],
    workspaceUri: "file:///work/repo",
    error: `error:${payload}`,
    pendingPermissions: [
      {
        id: "perm_1",
        action: `action:${payload}`,
        resource: `resource:${payload}`,
        message: `message:${payload}`,
      },
    ],
    pendingForms: [{ id: "form_1", title: `form:${payload}` }],
  });
}

describe.each(PAYLOADS)("rendering the payload %s", (payload) => {
  /** Diffs are drawn only once opened. */
  async function openDiffs(root: HTMLElement): Promise<void> {
    for (const element of root.querySelectorAll<HTMLElement>("button[aria-controls]")) {
      element.click();
    }
    await vi.waitFor(() => expect(root.textContent).toContain(`patch:${payload}`));
  }

  function expectInert(root: HTMLElement, images: readonly string[]): void {
    expect(root.querySelectorAll("script, svg, iframe")).toHaveLength(0);
    expect([...root.querySelectorAll("img")].map((image) => image.alt)).toEqual(images);
    const handlers = [...root.querySelectorAll("*")]
      .flatMap((element) => element.getAttributeNames())
      .filter((attribute) => attribute.startsWith("on"));
    expect(handlers).toEqual([]);
    for (const field of RENDERED_FIELDS) {
      expect(root.textContent).toContain(`${field}:${payload}`);
    }
  }

  /** Clicking everything reaches each diff chip without depending on the markup. */
  function expectSafeFiles(root: HTMLElement, calls: CallbackCall[]): void {
    calls.length = 0;
    for (const element of root.querySelectorAll<HTMLElement>("*")) element.click();
    const opened = calls.filter((call) => call.name === "onOpenFile").map((call) => call.args);
    expect(opened).toContainEqual(expect.stringContaining("src/index.ts"));
    expect(opened.filter((args) => /secret\.txt|repo-evil|passwd/.test(args))).toEqual([]);
  }

  it("stays inert in the inline card", async () => {
    const root = newRoot();
    const calls: CallbackCall[] = [];
    renderInlineCard(root, maliciousDetail(payload), recordingCallbacks(calls));

    await openDiffs(root);
    expectInert(root, []);
    expectSafeFiles(root, calls);
  });

  it("stays inert in the side pane", async () => {
    const root = newRoot();
    const calls: CallbackCall[] = [];
    const sessions = [summary("ses_1", "running", { title: `title:${payload}` })];
    renderSidePane(
      root,
      {
        scoped: true,
        groups: { active: sessions, completed: [] },
        completedOpen: null,
        unseen: new Set(),
      },
      maliciousDetail(payload),
      recordingCallbacks(calls),
    );

    await openDiffs(root);
    expectInert(root, ["OpenCode", "Sealambda"]);
    expectSafeFiles(root, calls);
  });
});

const MARKS = {
  light: { opencode: opencodeLightUrl, sealambda: sealambdaLightUrl },
  dark: { opencode: opencodeDarkUrl, sealambda: sealambdaDarkUrl },
};

/** Every rendered co-branding lockup: its parts in order, with the logo sizes. */
function lockups(root: HTMLElement) {
  return [...root.querySelectorAll('img[alt="OpenCode"]')].map((logo) =>
    [...(logo.closest("a")?.parentElement?.children ?? [])].map((part) => {
      const image = part.querySelector("img");
      return image
        ? {
            href: part.getAttribute("href"),
            label: part.getAttribute("aria-label"),
            src: image.getAttribute("src"),
            width: image.getAttribute("width"),
            height: image.getAttribute("height"),
          }
        : part.textContent;
    }),
  );
}

const lockup = (opencode: string, sealambda: string) => [
  { href: OPENCODE_URL, label: "OpenCode", src: opencode, width: "16", height: "20" },
  "×",
  { href: SEALAMBDA_URL, label: "Sealambda", src: sealambda, width: "20", height: "20" },
];

const LIGHT_LOCKUP = lockup(opencodeLightUrl, sealambdaLightUrl);
const DARK_LOCKUP = lockup(opencodeDarkUrl, sealambdaDarkUrl);

type ToolResult = Awaited<ReturnType<HostApp["callServerTool"]>>;

function ok(structuredContent: object): ToolResult {
  return { content: [], structuredContent: { ...structuredContent } };
}

function failure(text: string): ToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function never(signal: AbortSignal | undefined): Promise<ToolResult> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

/** A host whose `status` answers come from `answer`, recording every request. */
function fakeHost(
  answer: (input: StatusInput, signal: AbortSignal | undefined) => ToolResult | Promise<ToolResult>,
  cancelOutcome: CancelOutcome = "interrupted",
) {
  const listeners = new Map<string, (params: never) => void>();
  const reads: { input: StatusInput; signal: AbortSignal | undefined }[] = [];
  const links: string[] = [];
  const app = {
    addEventListener: (name: string, listener: (params: never) => void) => {
      listeners.set(name, listener);
    },
    removeEventListener: (name: string) => {
      listeners.delete(name);
    },
    callServerTool: async (
      call: { name: string; arguments: Record<string, unknown> },
      options?: { signal?: AbortSignal },
    ) => {
      if (call.name === "cancel") {
        return ok({ ...call.arguments, outcome: cancelOutcome, state: "interrupted" });
      }
      const input = call.arguments as StatusInput;
      reads.push({ input, signal: options?.signal });
      return answer(input, options?.signal);
    },
    openLink: async ({ url }: { url: string }) => {
      links.push(url);
      return {};
    },
    request: async () => ({}),
    getHostCapabilities: () => ({}),
    getHostContext: () => ({}),
    sendMessage: async () => ({}),
  } as unknown as HostApp;
  const emit = (name: string, params: object) => listeners.get(name)?.(params as never);
  return { app, reads, links, listeners, emit };
}

/** Tells the view which tool call opened it, as the host context does. */
function openedBy(host: ReturnType<typeof fakeHost>, name: "start" | "status"): void {
  vi.spyOn(host.app, "getHostContext").mockReturnValue({
    toolInfo: { tool: { name, inputSchema: { type: "object" } } },
  });
}

/** Answers like the server: `unchanged` when the caller already holds the version. */
function snapshot<T extends { version: string }>(current: T, input: StatusInput): ToolResult {
  return ok({ ...current, unchanged: input.afterVersion === current.version });
}

describe("app controller", () => {
  let root: HTMLElement;
  let hidden: boolean;
  let controller: ReturnType<typeof createAppController> | undefined;
  let live: { status: HTMLElement; alert: HTMLElement };

  beforeEach(() => {
    vi.useFakeTimers();
    hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    root = newRoot();
    live = { status: document.createElement("div"), alert: document.createElement("div") };
    document.body.append(live.status, live.alert);
  });

  afterEach(() => {
    controller?.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  function setHidden(value: boolean): void {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  }

  function start(host: ReturnType<typeof fakeHost>) {
    controller = createAppController(host.app, root, MARKS, live);
    return controller;
  }

  function followTurn(host: ReturnType<typeof fakeHost>): Promise<unknown> {
    start(host);
    host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_1" } });
    return advance(0);
  }

  function liveTurn(cancelOutcome?: CancelOutcome) {
    let current: Partial<StatusDetailOutput> = {};
    const host = fakeHost(
      (input) => snapshot(turn({ ...current, version: JSON.stringify(current) }), input),
      cancelOutcome,
    );
    return {
      ...host,
      become: (next: Partial<StatusDetailOutput>) => {
        current = next;
      },
    };
  }

  it("keeps polling a blocked turn, at the long-poll pace, until it finishes", async () => {
    const host = liveTurn();
    host.become({ state: "needs_input" });
    await followTurn(host);
    const before = host.reads.length;

    await advance(MAX_WAIT_MS * 3);

    expect(host.reads.length - before).toBe(3);
    expect(button(root, "Stop")).toBeDefined();

    host.become({ state: "succeeded" });
    await advance(MAX_WAIT_MS);
    expect(root.textContent).toContain("Done");
    expect(live.status.textContent).toBe("Audit the parser: Done");
    expect(buttons(root, /updates/)).toHaveLength(0);
    const finished = host.reads.length;
    await advance(MAX_WAIT_MS * 5);
    expect(host.reads).toHaveLength(finished);
  });

  it("announces a transition once, not on every heartbeat", async () => {
    const host = liveTurn();
    await followTurn(host);
    host.become({ state: "needs_input" });
    await advance(MAX_WAIT_MS);
    expect(live.alert.textContent).toBe("Audit the parser: Needs input");

    live.alert.textContent = "";
    await advance(MAX_WAIT_MS * 3);
    expect(live.alert.textContent).toBe("");
    expect(live.status.textContent).toBe("");
  });

  it("shows the prompt and optional title at once without remounting the card on load", async () => {
    const host = liveTurn();
    openedBy(host, "start");
    start(host);
    const shown = () => [...root.querySelectorAll("[data-prompt]")].map((node) => node.textContent);

    host.emit("toolinput", {
      arguments: { prompt: "## Audit the `parser`", title: "Audit parser safety" },
    });
    const article = root.querySelector("article");
    expect(root.querySelector("h1")?.textContent).toBe("Audit parser safety");
    expect(document.documentElement.dataset["surface"]).toBe("inline");
    expect(document.title).toBe("Audit parser safety | OpenSubagents");
    expect(shown()).toEqual(["Prompt## Audit the `parser`"]);

    host.emit("toolresult", ok({ sessionID: "ses_1", messageID: "msg_1" }));
    await advance(0);
    expect(root.querySelector("article")).toBe(article);
    expect(shown()).toEqual(["Prompt## Audit the `parser`"]);

    host.become({ parts: [{ type: "user", id: "msg_1", text: "Audit the parser, please" }] });
    await advance(MAX_WAIT_MS);
    expect(root.querySelector("article")).toBe(article);
    expect(document.title).toBe("Audit the parser | OpenSubagents");
    expect(shown()).toEqual(["PromptAudit the parser, please"]);
  });

  it("ticks the elapsed time only while following", async () => {
    vi.setSystemTime(1_000);
    const host = liveTurn();
    await followTurn(host);
    const elapsed = () => root.querySelector("[data-elapsed]")?.textContent;

    await advance(3_000);
    expect(elapsed()).toBe("3s");

    button(root, "Pause updates").click();
    await advance(10_000);
    expect(elapsed()).toBe("3s");
  });

  it("pauses and resumes live updates on request", async () => {
    const host = liveTurn();
    await followTurn(host);

    button(root, "Pause updates").click();
    await advance(0);
    const paused = host.reads.length;
    await advance(MAX_WAIT_MS * 5);

    expect(host.reads).toHaveLength(paused);
    expect(host.reads.at(-1)?.signal?.aborted).toBe(true);
    // The label carries the state, so the button must not also be a toggle button.
    expect(button(root, "Resume updates").hasAttribute("aria-pressed")).toBe(false);
    expect(live.status.textContent).toBe("Live updates paused");

    button(root, "Resume updates").click();
    await advance(0);
    expect(host.reads.length).toBeGreaterThan(paused);
    expect(button(root, "Pause updates").hasAttribute("aria-pressed")).toBe(false);
    expect(live.status.textContent).toBe("Live updates resumed");
  });

  it("pauses while the document is hidden and resumes when it is shown", async () => {
    const host = liveTurn();
    await followTurn(host);

    setHidden(true);
    const paused = host.reads.length;
    await advance(MAX_WAIT_MS * 5);
    expect(host.reads).toHaveLength(paused);

    setHidden(false);
    await advance(0);
    expect(host.reads.length).toBeGreaterThan(paused);
  });

  it("stops for good when the tool call is cancelled, until asked to reconnect", async () => {
    const host = fakeHost((_input, signal) => never(signal));
    await followTurn(host);

    host.emit("toolcancelled", { reason: "user" });
    setHidden(true);
    setHidden(false);
    window.dispatchEvent(new Event("focus"));
    await advance(MAX_WAIT_MS * 5);

    expect(host.reads).toHaveLength(1);
    expect(host.reads[0]?.signal?.aborted).toBe(true);
    expect(root.textContent).toContain("Tool call cancelled: user");

    button(root, "Reconnect").click();
    await advance(0);
    expect(host.reads).toHaveLength(2);
    expect(root.textContent).not.toContain("Tool call cancelled: user");
  });

  it.each([
    ["an unknown turn", () => failure("UnknownTurnError: no such turn")],
    ["an unknown tool", () => failure("UnknownToolError: no such tool")],
    ["a foreign session", () => failure("SessionAccessError: not managed")],
    ["a result too large to send", () => failure("ResultTooLarge: over budget")],
    ["a malformed payload", () => ok({ mode: "detail" })],
  ])("gives up on %s and offers to reconnect", async (_label, answer) => {
    const host = fakeHost(answer);
    await followTurn(host);
    await advance(MAX_WAIT_MS * 5);

    expect(host.reads).toHaveLength(1);
    expect(root.textContent).toContain("Could not read status:");
    expect(live.alert.textContent).toContain("Could not read status:");
    expect(buttons(root, "Reconnect")).toHaveLength(1);
  });

  it("retries a service failure and recovers without offering to reconnect", async () => {
    let failing = true;
    const host = fakeHost((input) =>
      failing ? failure("OpenCodeServiceError: restarting") : snapshot(turn(), input),
    );
    await followTurn(host);
    expect(root.textContent).toContain("retrying");
    expect(buttons(root, "Reconnect")).toHaveLength(0);

    failing = false;
    await advance(MAX_WAIT_MS * 3);

    expect(root.textContent).not.toContain("retrying");
    expect(live.alert.textContent).toBe("");
    expect(root.textContent).toContain("Running");
  });

  it("halts after repeated failures and retries once when the reader returns", async () => {
    const host = fakeHost(() => failure("OpenCodeServiceError: down"));
    await followTurn(host);
    await advance(120_000);

    const halted = host.reads.length;
    expect(halted).toBe(8);
    expect(buttons(root, "Reconnect")).toHaveLength(1);

    window.dispatchEvent(new Event("focus"));
    await advance(120_000);
    expect(host.reads).toHaveLength(halted + 1);

    setHidden(true);
    setHidden(false);
    await advance(120_000);
    expect(host.reads).toHaveLength(halted + 2);
  });

  it("echoes the conversation the host named", async () => {
    const host = liveTurn();
    start(host);
    host.emit("toolresult", ok({ sessionID: "ses_1", messageID: "msg_1", conversationID: "c1" }));
    await advance(0);

    expect(host.reads[0]?.input).toMatchObject({ sessionID: "ses_1", conversationID: "c1" });
  });

  it("reads afresh after a stop and leaves no button stuck on stopping", async () => {
    const host = liveTurn();
    await followTurn(host);
    const before = host.reads.length;

    button(root, "Stop").click();
    await advance(0);

    // The turn still reads as running, so only clearing the stop re-enables the button.
    expect(host.reads[before]?.input).not.toHaveProperty("afterVersion");
    expect(button(root, "Stop").getAttribute("aria-disabled")).toBe("false");
  });

  it("moves the focus to the title when Stop goes away", async () => {
    const host = liveTurn();
    await followTurn(host);
    button(root, "Stop").focus();

    host.become({ state: "succeeded" });
    await advance(MAX_WAIT_MS);

    expect(document.activeElement).toBe(root.querySelector("h1"));
  });

  it("keeps a card on its own turn after a stale stop", async () => {
    const host = liveTurn("stale_turn");
    await followTurn(host);
    const before = host.reads.length;

    button(root, "Stop").click();
    await advance(0);

    expect(root.textContent).toContain("replaced by a newer one");
    expect(host.reads[before]?.input.messageID).toBe("msg_1");
  });

  it("asks the host to open the brand links of the pane", async () => {
    const host = fakeHost((_input, signal) => never(signal));
    start(host);
    host.emit("toolresult", ok(list([], false)));

    root.querySelector<HTMLElement>('a[aria-label="OpenCode"]')?.click();
    root.querySelector<HTMLElement>('a[aria-label="Sealambda"]')?.click();
    await advance(0);

    expect(host.links).toEqual([OPENCODE_URL, SEALAMBDA_URL]);
    expect(root.querySelector("h1")?.textContent).toBe("OpenSubagents");
  });

  describe("a queued follow-up behind the running turn", () => {
    const followUp: TurnPart = { type: "user", id: "msg_2", text: "and then", queued: true };
    const WAITING_NOTE =
      "A queued follow-up is waiting. Withdraw it first, then stop the running turn.";

    /** A running turn with a follow-up that `cancel` removes once `finish` lets it answer. */
    function followedTurn(outcome: CancelOutcome = "interrupted") {
      let parts: TurnPart[] = [followUp];
      let finish: (error?: Error) => void = () => {};
      const cancels: Record<string, unknown>[] = [];
      const host = fakeHost(
        (input) => snapshot(turn({ parts, version: String(parts.length) }), input),
        outcome,
      );
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        if (params.name !== "cancel") return call(params, options);
        cancels.push({ ...params.arguments });
        await new Promise<void>((resolve, reject) => {
          finish = (error) => (error ? reject(error) : resolve());
        });
        if (outcome === "interrupted") parts = [];
        return call(params, options);
      });
      return { ...host, cancels, finish: (error?: Error) => finish(error) };
    }

    it("withdraws it by its own ID, once however often it is pressed", async () => {
      const host = followedTurn();
      await followTurn(host);

      button(root, "Withdraw").click();
      button(root, "Withdraw").click();
      await advance(0);
      expect(button(root, "Withdraw").getAttribute("aria-disabled")).toBe("true");
      button(root, "Withdraw").focus();
      host.finish();
      await advance(0);

      expect(host.cancels).toEqual([{ sessionID: "ses_1", messageID: "msg_2" }]);
      expect(live.status.textContent).toBe("Withdrew queued follow-up");
      expect(buttons(root, "Withdraw")).toHaveLength(0);
      expect(root.textContent).not.toContain("and then");
      expect(button(root, "Stop").getAttribute("aria-disabled")).toBe("false");
      expect(document.activeElement).toBe(root.querySelector("h1"));
    });

    it("keeps it, and says why, when the withdrawal fails", async () => {
      const host = followedTurn();
      await followTurn(host);

      button(root, "Withdraw").click();
      await advance(0);
      host.finish(new Error("reply lost"));
      await advance(0);

      expect(root.textContent).toContain("Withdraw failed: reply lost");
      expect(button(root, "Withdraw").getAttribute("aria-disabled")).toBe("false");
    });

    it("does not claim to have withdrawn one that had already run", async () => {
      const host = followedTurn("already_completed");
      await followTurn(host);

      button(root, "Withdraw").click();
      await advance(0);
      host.finish();
      await advance(0);

      expect(root.textContent).toContain("so nothing was withdrawn");
      expect(live.status.textContent).not.toContain("Withdrew");
    });

    it("says to withdraw it first when it makes Stop stale", async () => {
      const host = fakeHost((input) => snapshot(turn({ parts: [followUp] }), input), "stale_turn");
      await followTurn(host);

      button(root, "Stop").click();
      await advance(0);

      expect(root.textContent).toContain(WAITING_NOTE);
      expect(root.textContent).not.toContain("replaced by a newer one");
    });

    it("withdraws the queued turn on screen the way Stop does", async () => {
      let cancelled = false;
      const host = fakeHost((input) =>
        cancelled
          ? failure("UnknownTurnError: Session ses_1 has no turn msg_2.")
          : snapshot(turn({ messageID: "msg_2", queued: true, parts: [followUp] }), input),
      );
      openedBy(host, "start");
      start(host);
      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_2" } });
      await advance(0);

      cancelled = true;
      button(root, "Withdraw").click();
      await advance(0);

      expect(root.textContent).toContain("Stopped");
      expect(live.status.textContent).toBe("Queued turn cancelled");
      expect(buttons(root, /Withdraw|Stop/)).toHaveLength(0);
    });
  });

  describe("a tool row the reader is on while calls finish", () => {
    const read = (id: string) => toolPart({ id });

    async function reading() {
      const host = liveTurn();
      host.become({ parts: [read("a"), read("b")] });
      await followTurn(host);
      return async (...ids: string[]) => {
        host.become({ parts: ids.map(read) });
        await advance(MAX_WAIT_MS);
      };
    }

    const summaryOf = (id: string) =>
      root.querySelector<HTMLElement>(`[data-focus="tool:${id}"]`) as HTMLElement;
    const rowOf = (id: string) => summaryOf(id).closest("details") as HTMLDetailsElement;
    const group = () => root.querySelector<HTMLDetailsElement>("[data-tool-group]");

    it("stays open and focused when it joins a group", async () => {
      const publish = await reading();
      summaryOf("b").click();
      await advance(0);
      summaryOf("b").focus();

      await publish("a", "b", "c");
      expect(group()?.open).toBe(true);
      expect(rowOf("b").open).toBe(true);
      expect(rowOf("a").open).toBe(false);
      expect(document.activeElement).toBe(summaryOf("b"));

      await publish("a", "b", "c", "d");
      expect(group()?.open).toBe(true);
      expect(rowOf("b").open).toBe(true);
    });

    it("stays in sight when it joins a group after the focus has left it", async () => {
      const publish = await reading();
      summaryOf("b").click();
      await advance(0);
      (document.activeElement as HTMLElement | null)?.blur();

      await publish("a", "b", "c");

      expect(group()?.open).toBe(true);
      expect(rowOf("b").open).toBe(true);
    });

    it("opens the group around a focused row that was closed", async () => {
      const publish = await reading();
      summaryOf("a").focus();

      await publish("a", "b", "c");

      expect(group()?.open).toBe(true);
      expect(rowOf("a").open).toBe(false);
      expect(document.activeElement).toBe(summaryOf("a"));
    });

    it("leaves a group folded that the reader neither opened nor was in", async () => {
      const publish = await reading();

      await publish("a", "b", "c");

      expect(group()?.open).toBe(false);
    });

    it("keeps a group closed that the reader closed", async () => {
      const publish = await reading();
      summaryOf("b").click();
      await advance(0);
      await publish("a", "b", "c");

      group()?.querySelector("summary")?.click();
      await advance(0);
      await publish("a", "b", "c", "d");

      expect(group()?.open).toBe(false);
    });
  });

  it("never retries a permanent failure when the reader returns", async () => {
    const host = fakeHost(() => failure("SessionAccessError: not managed"));
    await followTurn(host);

    window.dispatchEvent(new Event("focus"));
    setHidden(true);
    setHidden(false);
    await advance(MAX_WAIT_MS * 3);

    expect(host.reads).toHaveLength(1);
  });

  it("loads a turn too large to send again without its diffs", async () => {
    const host = fakeHost((input) =>
      input.includeDiff === false
        ? snapshot(turn(), input)
        : failure("ResultTooLarge: call status with a smaller maxBytes or includeDiff false."),
    );
    await followTurn(host);
    expect(buttons(root, "Reconnect")).toHaveLength(1);

    button(root, "Load without diffs").click();
    await advance(0);

    expect(host.reads.at(-1)?.input.includeDiff).toBe(false);
    expect(root.querySelector("h1")?.textContent).toBe("Audit the parser");
    expect(root.textContent).toContain("Changed files were left out to fit the size limit.");
    expect(buttons(root, /Reconnect|Load without diffs/)).toHaveLength(0);
  });

  describe("cancelling a queued turn", () => {
    /** A queued turn whose inbox item is gone once `cancel` has run, as the server reports it. */
    function queuedTurn(overrides: Partial<StatusDetailOutput> = {}) {
      let cancelled = false;
      let answer: (() => void) | undefined;
      const host = fakeHost((input) =>
        cancelled && input.messageID === "msg_1"
          ? failure("UnknownTurnError: Session ses_1 has no turn msg_1.")
          : snapshot(turn({ queued: true, ...overrides }), input),
      );
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        if (params.name !== "cancel") return call(params, options);
        cancelled = true;
        await new Promise<void>((resolve) => (answer = resolve));
        return call(params, options);
      });
      openedBy(host, "start");
      return { ...host, finishCancel: () => answer?.() };
    }

    it("lands on Stopped after one read confirms that the turn is gone", async () => {
      const host = queuedTurn();
      await followTurn(host);
      const before = host.reads.length;

      button(root, "Stop").click();
      // A status read now would already find the prompt gone.
      await advance(MAX_WAIT_MS * 2);
      host.finishCancel();
      await advance(0);
      window.dispatchEvent(new Event("focus"));
      host.emit("toolresult", ok(turn({ queued: true })));
      await advance(MAX_WAIT_MS * 5);

      expect(host.reads).toHaveLength(before + 1);
      expect(host.reads.at(-1)?.input.messageID).toBe("msg_1");
      expect(root.textContent).toContain("Stopped");
      expect(root.textContent).not.toContain("Queued");
      expect(root.textContent).not.toContain("Could not read status");
      expect(live.status.textContent).toBe("Queued turn cancelled");
      expect(live.alert.textContent).toBe("");
      expect(buttons(root, /Stop|Reconnect|updates/)).toHaveLength(0);
    });

    it("shows the turn that ran when the queued snapshot was out of date", async () => {
      let delivered = false;
      const host = fakeHost((input) =>
        snapshot(
          delivered
            ? turn({ version: "v2", state: "interrupted", parts: [textPart("it did run")] })
            : turn({ queued: true }),
          input,
        ),
      );
      await followTurn(host);
      button(root, "Pause updates").click();
      await advance(0);
      delivered = true;

      button(root, "Stop").click();
      await advance(0);

      expect(root.textContent).toContain("it did run");
      expect(root.textContent).toContain("Stopped");
      expect(live.status.textContent).not.toBe("Queued turn cancelled");
    });

    it("shows the turn delivered just before Stop while updates are live", async () => {
      let delivered = false;
      const host = fakeHost((input) =>
        snapshot(
          delivered
            ? turn({
                version: "v2",
                state: "interrupted",
                parts: [textPart("it did run"), toolPart({ name: "edit" })],
                diffs: [
                  { file: "a.ts", status: "modified", additions: 1, deletions: 0, patch: "" },
                ],
              })
            : turn({ queued: true }),
          input,
        ),
      );
      await followTurn(host);
      delivered = true;

      button(root, "Stop").click();
      await advance(0);

      expect(root.textContent).toContain("it did run");
      expect(root.textContent).toContain("1 step");
      expect(root.querySelector('[aria-label="Modified files"]')?.textContent).toContain("a.ts");
      expect(live.status.textContent).not.toBe("Queued turn cancelled");
    });

    it.each(["failed", "interrupted"] as const)(
      "withdraws a parked turn that reads %s",
      async (state) => {
        const host = queuedTurn({ state });
        await followTurn(host);

        button(root, "Stop").click();
        expect(button(root, "Stopping…").getAttribute("aria-disabled")).toBe("true");
        await advance(0);
        host.finishCancel();
        await advance(MAX_WAIT_MS);

        expect(root.textContent).toContain("Stopped");
        expect(root.textContent).not.toContain("Still queued");
        expect(live.status.textContent).toBe("Queued turn cancelled");
        expect(buttons(root, /Stop|updates/)).toHaveLength(0);
      },
    );

    it("drops the failure that had left a withdrawn prompt waiting", async () => {
      const host = queuedTurn({ state: "failed", error: "previous failure" });
      await followTurn(host);
      expect(root.textContent).toContain("previous failure");

      button(root, "Stop").click();
      await advance(0);
      host.finishCancel();
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("Stopped");
      expect(root.textContent).not.toContain("previous failure");
    });

    /** A queued turn that each test can remove from the inbox behind the view's back. */
    function removable() {
      let error: string | null = null;
      const host = fakeHost((input) =>
        error ? failure(error) : snapshot(turn({ queued: true }), input),
      );
      return {
        ...host,
        fail: (next: string | null) => {
          error = next;
        },
      };
    }

    function expectCancelled(): void {
      expect(root.textContent).toContain("Stopped");
      expect(root.textContent).not.toContain("Queued");
      expect(root.textContent).not.toContain("Could not read status");
      expect(live.status.textContent).toBe("Queued turn cancelled");
      expect(live.alert.textContent).toBe("");
      expect(buttons(root, /Stop|Reconnect|updates/)).toHaveLength(0);
    }

    it("settles a queued turn that was cancelled outside the card", async () => {
      const host = removable();
      await followTurn(host);

      host.fail("UnknownTurnError: Session ses_1 has no turn msg_1.");
      await advance(MAX_WAIT_MS);
      const settled = host.reads.length;
      await advance(MAX_WAIT_MS * 5);

      expectCancelled();
      expect(host.reads).toHaveLength(settled);
    });

    it("settles a Stop on a queued turn that was already cancelled elsewhere", async () => {
      const host = removable();
      await followTurn(host);
      const gone = "UnknownTurnError: Session ses_1 has no turn msg_1.";
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) =>
        params.name === "cancel" ? failure(gone) : call(params, options),
      );
      host.fail(gone);

      button(root, "Stop").click();
      await advance(MAX_WAIT_MS);

      expectCancelled();
      expect(root.textContent).not.toContain("Stop failed");
    });

    it("drops the failure of a Stop once the turn proves to be cancelled", async () => {
      const host = removable();
      await followTurn(host);
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) =>
        params.name === "cancel"
          ? failure("OpenCodeServiceError: reply lost")
          : call(params, options),
      );

      button(root, "Stop").click();
      await advance(0);
      expect(root.textContent).toContain("Stop failed: OpenCodeServiceError: reply lost");

      host.fail("UnknownTurnError: gone");
      await advance(MAX_WAIT_MS);

      expectCancelled();
      expect(root.textContent).not.toContain("Stop failed");
    });

    it("does not take a failed confirmation for a cancellation", async () => {
      const host = removable();
      await followTurn(host);
      vi.spyOn(Math, "random").mockReturnValue(1);
      host.fail("OpenCodeServiceError: restarting");

      button(root, "Stop").click();
      await advance(0);

      expect(root.textContent).toContain("Queued");
      expect(root.textContent).toContain("retrying: OpenCodeServiceError: restarting");
      expect(live.status.textContent).not.toBe("Queued turn cancelled");

      host.fail("UnknownTurnError: gone");
      await advance(UI_POLL_RETRY_MAX_MS);
      expectCancelled();
    });

    it("still lands on Stopped when paused and the turn is gone", async () => {
      const host = queuedTurn();
      await followTurn(host);
      button(root, "Pause updates").click();
      await advance(0);

      button(root, "Stop").click();
      host.finishCancel();
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("Stopped");
      expect(root.textContent).not.toContain("UnknownTurnError");
      expect(live.status.textContent).toBe("Queued turn cancelled");
    });
  });

  it.each(["failed", "interrupted"] as const)(
    "keeps following a parked turn that reads %s until it runs",
    async (state) => {
      const host = liveTurn();
      host.become({ state, queued: true });
      await followTurn(host);

      expect(root.textContent).toContain("Still queued and has not run.");
      expect(buttons(root, "Stop")).toHaveLength(1);
      expect(buttons(root, "Pause updates")).toHaveLength(1);
      const parked = host.reads.length;
      await advance(MAX_WAIT_MS * 2);
      expect(host.reads.length).toBeGreaterThan(parked);

      host.become({ state: "succeeded" });
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("Done");
      expect(root.textContent).not.toContain("Still queued");
      expect(buttons(root, /Stop|updates/)).toHaveLength(0);
      const settled = host.reads.length;
      await advance(MAX_WAIT_MS * 3);
      expect(host.reads).toHaveLength(settled);
    },
  );

  /** A host `status({ watch: true })` answer that carries `detail`, or only what changed. */
  const watched = (detail: StatusDetailOutput, input: Partial<StatusInput> = {}) => {
    const listChanged = input.afterListVersion !== "v0";
    const detailChanged = input.afterVersion !== detail.version;
    return ok({
      mode: "watch",
      scoped: true,
      listVersion: "v0",
      listChanged,
      detailChanged,
      unchanged: !listChanged && !detailChanged,
      detailVersion: detail.version,
      ...(listChanged ? { sessions: [summary("ses_1", "running")] } : {}),
      ...(detailChanged ? { detail } : {}),
    });
  };

  it("keeps a pinned turn, and its Stop, when a host watch result arrives", async () => {
    const pinned = turn({ title: "the pinned turn", turnToken: "tok_1" });
    const latest = turn({ messageID: "msg_2", version: "v2", title: "the latest turn" });
    const host = fakeHost((input) => {
      const detail = input.messageID === "msg_1" ? pinned : latest;
      return input.watch ? watched(detail, input) : snapshot(detail, input);
    });
    const call = vi.spyOn(host.app, "callServerTool");
    await followTurn(host);
    const before = host.reads.length;

    host.emit("toolresult", watched(latest));

    expect(root.querySelector("h2[id]")?.textContent).toBe("the pinned turn");
    button(root, "Stop").click();
    await advance(MAX_WAIT_MS * 2);

    const cancels = call.mock.calls.flatMap(([params]) =>
      params.name === "cancel" ? [params.arguments] : [],
    );
    expect(cancels).toEqual([
      { sessionID: "ses_1", messageID: "msg_1", expectedTurnToken: "tok_1" },
    ]);
    expect(host.reads.length).toBeGreaterThan(before);
    for (const { input } of host.reads.slice(before)) expect(input.messageID).toBe("msg_1");
    expect(root.textContent).not.toContain("the latest turn");
  });

  it("keeps a pinned turn, and its Stop, through a paired host watch call", async () => {
    const pinned = turn({ title: "the pinned turn", turnToken: "tok_1" });
    const latest = turn({ messageID: "msg_2", version: "v2", title: "the latest turn" });
    const host = fakeHost((input) => {
      const detail = input.messageID === "msg_1" ? pinned : latest;
      return input.watch ? watched(detail, input) : snapshot(detail, input);
    });
    const call = vi.spyOn(host.app, "callServerTool");
    await followTurn(host);
    host.emit("toolresult", ok(pinned));
    await advance(0);
    const before = host.reads.length;

    host.emit("toolinput", { arguments: { sessionID: "ses_1", watch: true } });
    host.emit("toolresult", watched(latest));
    await advance(MAX_WAIT_MS * 2);

    expect(root.querySelector("h2[id]")?.textContent).toBe("the pinned turn");
    button(root, "Stop").click();
    await advance(MAX_WAIT_MS);

    const cancels = call.mock.calls.flatMap(([params]) =>
      params.name === "cancel" ? [params.arguments] : [],
    );
    expect(cancels).toEqual([
      { sessionID: "ses_1", messageID: "msg_1", expectedTurnToken: "tok_1" },
    ]);
    expect(host.reads.length).toBeGreaterThan(before);
    for (const { input } of host.reads.slice(before)) expect(input.messageID).toBe("msg_1");
    expect(root.textContent).not.toContain("the latest turn");
  });

  it("names the prompt it showed, so that a reused ID is left running", async () => {
    let current = turn({ queued: true, title: "task A", turnToken: "tok_A" });
    const host = fakeHost((input) => snapshot(current, input), "stale_turn");
    const call = vi.spyOn(host.app, "callServerTool");
    await followTurn(host);
    button(root, "Pause updates").click();
    await advance(0);
    current = turn({ version: "v2", title: "task B", turnToken: "tok_B" });
    const cancels = () =>
      call.mock.calls.flatMap(([params]) => (params.name === "cancel" ? [params.arguments] : []));

    button(root, "Stop").click();
    await advance(0);

    expect(cancels()).toEqual([
      { sessionID: "ses_1", messageID: "msg_1", expectedTurnToken: "tok_A" },
    ]);
    expect(root.textContent).toContain("replaced by a newer one");
    expect(root.querySelector("h1")?.textContent).toBe("task B");

    button(root, "Stop").click();
    await advance(0);

    expect(cancels().at(-1)).toMatchObject({ expectedTurnToken: "tok_B" });
  });

  it("keeps the same Stop when the delivery of a prompt moves its start time", async () => {
    const host = liveTurn();
    host.become({ queued: true, turnToken: "tok_A", startedAt: 5_000 });
    const call = vi.spyOn(host.app, "callServerTool");
    await followTurn(host);
    const stop = button(root, "Stop");
    stop.focus();

    host.become({ turnToken: "tok_A", startedAt: 6_000 });
    await advance(MAX_WAIT_MS);

    expect(root.textContent).not.toContain("Queued");
    expect(button(root, "Stop")).toBe(stop);
    expect(document.activeElement).toBe(stop);
    stop.click();
    await advance(0);
    expect(call.mock.calls.flatMap(([c]) => (c.name === "cancel" ? [c.arguments] : []))).toEqual([
      { sessionID: "ses_1", messageID: "msg_1", expectedTurnToken: "tok_A" },
    ]);
  });

  it("tells a late copy of a cancelled prompt from another one under its ID", async () => {
    let current = turn({ queued: true, turnToken: "tok_A" });
    let gone = false;
    const host = fakeHost((input) =>
      gone ? failure("UnknownTurnError: gone") : snapshot(current, input),
    );
    const call = host.app.callServerTool;
    vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
      if (params.name === "cancel") gone = true;
      return call(params, options);
    });
    openedBy(host, "start");
    await followTurn(host);
    button(root, "Stop").click();
    await advance(0);
    expect(root.textContent).toContain("Stopped");

    host.emit("toolresult", ok(turn({ version: "late", turnToken: "tok_A", startedAt: 6_000 })));
    await advance(0);
    expect(root.textContent).toContain("Stopped");
    expect(buttons(root, "Stop")).toHaveLength(0);

    // Sent within the same millisecond as the cancelled one.
    current = turn({ version: "v2", turnToken: "tok_B" });
    gone = false;
    host.emit("toolresult", ok(current));
    await advance(0);
    expect(root.textContent).not.toContain("Stopped");
    expect(buttons(root, "Stop")).toHaveLength(1);
  });

  it.each(["start", "status"] as const)(
    "reopens a cancelled turn whose ID the host shows in use again, in a `%s` view",
    async (opener) => {
      let current = turn({ queued: true });
      let gone = false;
      const host = fakeHost((input) => {
        if (gone && input.messageID === "msg_1") return failure("UnknownTurnError: gone");
        if (!input.watch) return snapshot(current, input);
        // A watch that names no session gets no detail, so only its list can change.
        const held = input.sessionID === undefined ? { afterVersion: current.version } : {};
        return watched(current, { ...input, ...held });
      });
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        if (params.name === "cancel") gone = true;
        return call(params, options);
      });
      openedBy(host, opener);
      await followTurn(host);
      host.emit("toolresult", ok(current));
      await advance(0);
      button(root, "Stop").click();
      await advance(MAX_WAIT_MS);
      expect(root.textContent).toContain("Stopped");
      expect(buttons(root, "Stop")).toHaveLength(0);

      current = turn({ version: "v2", startedAt: 9_000 });
      gone = false;
      const before = host.reads.length;
      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_1" } });
      host.emit("toolresult", ok(current));
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("Running");
      expect(root.textContent).not.toContain("Stopped");
      expect(buttons(root, "Stop")).toHaveLength(1);
      expect(host.reads.length).toBeGreaterThan(before);
      expect(host.reads.at(-1)?.input).toMatchObject({ sessionID: "ses_1", messageID: "msg_1" });
    },
  );

  it("does not pin the latest turn a card holds when a watch result arrives", async () => {
    const host = fakeHost((input) =>
      input.watch ? watched(turn(), input) : snapshot(turn(), input),
    );
    start(host);
    host.emit("toolinput", { arguments: { sessionID: "ses_1" } });
    await advance(0);
    const before = host.reads.length;

    host.emit("toolresult", watched(turn()));
    await advance(MAX_WAIT_MS);

    expect(host.reads.length).toBeGreaterThan(before);
    for (const { input } of host.reads.slice(before)) {
      expect(input.watch).toBe(true);
      expect(input).not.toHaveProperty("messageID");
    }
  });

  it("waits for the record after OpenCode only accepted the stop", async () => {
    const host = liveTurn("interrupt_requested");
    await followTurn(host);

    button(root, "Stop").click();
    await advance(0);
    expect(live.status.textContent).toBe("Stop requested. Waiting for OpenCode…");
    expect(button(root, "Stop").getAttribute("aria-disabled")).toBe("false");

    host.become({ state: "interrupted" });
    await advance(MAX_WAIT_MS);
    expect(root.textContent).toContain("Stopped");
  });

  describe("a failed diff read", () => {
    const diff = (file: string) => ({
      file,
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "",
    });

    it("offers a retry that reads the finished turn once more", async () => {
      const host = liveTurn();
      openedBy(host, "start");
      host.become({ diffs: [diff("a.ts"), diff("b.ts")] });
      await followTurn(host);
      host.become({ state: "succeeded", diffFailed: true });
      await advance(MAX_WAIT_MS);
      const files = () => root.querySelector('[aria-label="Modified files"]')?.textContent;
      expect(files()).toContain("b.ts");
      expect(root.textContent).toContain("Diff summary may be out of date (latest read failed).");
      const settled = host.reads.length;
      await advance(MAX_WAIT_MS * 3);
      expect(host.reads).toHaveLength(settled);

      host.become({ state: "succeeded", diffs: [diff("final.ts")] });
      button(root, "Retry diff").focus();
      button(root, "Retry diff").click();
      await advance(MAX_WAIT_MS * 3);

      expect(host.reads).toHaveLength(settled + 1);
      expect(host.reads.at(-1)?.input).not.toHaveProperty("afterVersion");
      expect(files()).toContain("final.ts");
      expect(files()).not.toContain("a.ts");
      expect(buttons(root, "Retry diff")).toHaveLength(0);
      expect(document.activeElement).toBe(root.querySelector("h1"));
    });

    const unfixed = turn({ state: "succeeded", diffFailed: true });

    it.each([
      ["succeeds", ok(turn({ state: "succeeded", version: "v2" })), 0],
      ["fails", failure("OpenCodeServiceError: slow"), 1],
      ["fails to diff again", ok({ ...unfixed, version: "v2" }), 1],
      ["reports no change", ok({ ...unfixed, unchanged: true }), 1],
    ] as const)(
      "takes one press of Retry diff at a time, until the read %s",
      async (_outcome, answer, left) => {
        vi.spyOn(Math, "random").mockReturnValue(0.5);
        let release: ((result: ToolResult) => void) | undefined;
        let slow = false;
        const host = fakeHost((input) =>
          slow ? new Promise((resolve) => (release = resolve)) : snapshot(unfixed, input),
        );
        openedBy(host, "start");
        await followTurn(host);
        const settled = host.reads.length;
        slow = true;

        button(root, "Retry diff").focus();
        for (let press = 0; press < 3; press += 1) button(root, /^Retry/).click();
        await advance(0);

        expect(host.reads).toHaveLength(settled + 1);
        expect(host.reads.at(-1)?.signal?.aborted).toBe(false);
        const busy = button(root, "Retrying diff…");
        expect(busy.getAttribute("aria-disabled")).toBe("true");
        expect(document.activeElement).toBe(busy);

        slow = false;
        release?.(answer);
        await advance(0);

        expect(buttons(root, "Retrying diff…")).toHaveLength(0);
        expect(buttons(root, "Retry diff")).toHaveLength(left);
        for (const retry of buttons(root, "Retry diff")) {
          expect(retry.getAttribute("aria-disabled")).toBe("false");
        }
      },
    );

    it.each(["Retry diff", "Stop"])(
      "brings the title on screen when it takes the focus of a %s that is gone",
      async (label) => {
        const host = liveTurn();
        host.become({ diffFailed: true });
        await followTurn(host);
        const heading = root.querySelector("h1") as HTMLElement;
        const focus = vi.spyOn(heading, "focus");
        const scroll = vi.spyOn(heading, "scrollIntoView");

        button(root, label).focus();
        host.become({ state: "succeeded" });
        await advance(MAX_WAIT_MS);

        expect(document.activeElement).toBe(heading);
        expect(focus.mock.calls).toEqual([[]]);
        expect(scroll.mock.calls).toEqual([[{ block: "nearest" }]]);
      },
    );

    it("keeps a Retry diff pending through a host watch result without a detail", async () => {
      const host = liveTurn();
      host.become({ state: "succeeded", diffFailed: true });
      await followTurn(host);
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        await call(params, options);
        return never(options?.signal);
      });
      button(root, "Retry diff").click();
      await advance(0);
      const before = host.reads.length;

      host.emit(
        "toolresult",
        ok({
          mode: "watch",
          scoped: true,
          listVersion: "list_host",
          detailVersion: "detail_host",
          listChanged: false,
          detailChanged: false,
          unchanged: true,
        }),
      );
      await advance(0);

      expect(buttons(root, "Retrying diff…")).toHaveLength(1);
      expect(host.reads.length).toBeGreaterThan(before);
      expect(host.reads.at(-1)?.input).toMatchObject({ sessionID: "ses_1" });
      // Still a full read, not one that the unchanged version would answer.
      expect(host.reads.at(-1)?.input).not.toHaveProperty("afterVersion");
    });

    it("leaves Reconnect as the only retry once updates have halted", async () => {
      const host = liveTurn();
      host.become({ diffFailed: true });
      await followTurn(host);
      expect(buttons(root, "Retry diff")).toHaveLength(1);

      host.emit("toolcancelled", { reason: "user" });

      expect(buttons(root, "Retry diff")).toHaveLength(0);
      expect(buttons(root, "Reconnect")).toHaveLength(1);
    });

    it.each([
      ["running", [], "Diff summary unavailable."],
      ["running", [diff("a.ts")], "Diff summary may be out of date (latest read failed)."],
      ["succeeded", [], "Audit the parser: Done. Diff summary unavailable."],
    ] as const)("is announced once, on a %s turn that had %j", async (state, diffs, message) => {
      const host = liveTurn();
      host.become({ diffs: [...diffs] });
      await followTurn(host);
      expect(live.status.textContent).toBe("");

      host.become({ state, diffFailed: true });
      await advance(MAX_WAIT_MS);
      expect(live.status.textContent).toBe(message);

      live.status.textContent = "";
      host.become({ state, diffFailed: true, title: "still failing" });
      await advance(MAX_WAIT_MS);
      expect(live.status.textContent).toBe("");
    });
  });

  describe("a view the host opened with `status`", () => {
    const listed = [summary("ses_1", "running")];

    /** A server that scopes the view, unless the test says it cannot. */
    function server(scoped = true) {
      let latest: Partial<StatusDetailOutput> = {};
      const host = fakeHost((input) => {
        const detail = turn(
          input.messageID === "msg_1" || input.messageID === undefined ? latest : {},
        );
        const selected = input.sessionID === undefined ? {} : { detail, detailVersion: "v1" };
        if (!input.watch) return snapshot(detail, input);
        const listChanged = scoped && input.afterListVersion !== "v0";
        const detailChanged = input.sessionID !== undefined && input.afterVersion !== "v1";
        return ok({
          mode: "watch",
          scoped,
          ...(scoped ? { conversationID: "conv_1" } : {}),
          listVersion: "v0",
          listChanged,
          detailChanged,
          unchanged: !listChanged && !detailChanged,
          ...(listChanged || !scoped ? { sessions: scoped ? listed : [] } : {}),
          ...(detailChanged ? selected : {}),
        });
      });
      return {
        ...host,
        follow: (next: Partial<StatusDetailOutput>) => {
          latest = next;
        },
      };
    }

    const loaded = ok({
      mode: "tool",
      sessionID: "ses_1",
      messageID: "msg_1",
      tool: tool({ output: "the requested output" }),
    });
    const rail = () => root.querySelector('nav[aria-label="Subagent sessions"]');
    const title = () => root.querySelector("h2[id]")?.textContent;

    it.each([
      ["detail", ok(turn()), "Audit the parser"],
      ["tool", loaded, "the requested output"],
    ])("renders the side pane for a first %s result", async (_mode, result, shown) => {
      const host = server();
      start(host);

      host.emit("toolresult", result);
      await advance(MAX_WAIT_MS * 3);

      expect(rail()?.textContent).toContain("title of ses_1");
      expect(title()).toBe("Audit the parser");
      expect(root.textContent).toContain(shown);
      expect(host.reads.at(-1)?.input).toMatchObject({
        watch: true,
        sessionID: "ses_1",
        messageID: "msg_1",
      });
    });

    it("opens the pane from an inline card that the call's input had filled", async () => {
      const host = server();
      host.follow({ state: "succeeded" });
      start(host);
      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_1" } });
      await advance(0);
      expect(rail()).toBeNull();

      host.emit("toolresult", ok(turn({ state: "succeeded" })));
      await advance(MAX_WAIT_MS);

      expect(rail()).not.toBeNull();
      expect(host.reads.at(-1)?.input).toMatchObject({ watch: true, messageID: "msg_1" });
    });

    it("follows the latest turn when the call named none", async () => {
      const host = server();
      start(host);
      host.emit("toolinput", { arguments: { sessionID: "ses_1" } });
      host.emit("toolresult", ok(turn()));
      await advance(MAX_WAIT_MS);

      expect(rail()).not.toBeNull();
      expect(host.reads.at(-1)?.input).not.toHaveProperty("messageID");
    });

    it("pins the turn the call's input names before its result arrives", async () => {
      const host = fakeHost((input) => {
        const detail =
          input.messageID === "msg_A"
            ? turn({ messageID: "msg_A", title: "the asked turn", state: "succeeded" })
            : turn({ messageID: "msg_B", title: "the latest turn" });
        const selected = input.sessionID !== undefined;
        const listChanged = input.afterListVersion !== "v0";
        const detailChanged = selected && input.afterVersion !== detail.version;
        return ok({
          mode: "watch",
          scoped: true,
          listVersion: "v0",
          listChanged,
          detailChanged,
          unchanged: !listChanged && !detailChanged,
          ...(listChanged ? { sessions: listed } : {}),
          ...(selected ? { detailVersion: detail.version } : {}),
          ...(detailChanged ? { detail } : {}),
        });
      });
      openedBy(host, "status");
      const view = start(host);
      view.connected();
      await advance(0);

      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_A" } });
      await advance(0);

      expect(title()).toBe("the asked turn");
      expect(buttons(root, "Stop")).toHaveLength(0);

      // Reads made before the input arrived followed the pane's own first choice.
      const before = host.reads.length;
      await advance(MAX_WAIT_MS * 3);
      expect(host.reads.length).toBeGreaterThan(before);
      for (const { input } of host.reads.slice(before)) {
        expect(input).toMatchObject({ watch: true, messageID: "msg_A" });
      }
      expect(root.textContent).not.toContain("the latest turn");
    });

    it("stays on the turn a later call names once that call's result arrives", async () => {
      const asked = turn({ messageID: "msg_A", title: "the asked turn", state: "succeeded" });
      const latest = turn({ messageID: "msg_B", title: "the latest turn", version: "v2" });
      const host = fakeHost((input) => {
        const detail = input.messageID === "msg_A" ? asked : latest;
        const selected = input.sessionID !== undefined;
        const listChanged = input.afterListVersion !== "v0";
        const detailChanged = selected && input.afterVersion !== detail.version;
        return ok({
          mode: "watch",
          scoped: true,
          listVersion: "v0",
          listChanged,
          detailChanged,
          unchanged: !listChanged && !detailChanged,
          ...(listChanged ? { sessions: listed } : {}),
          ...(selected ? { detailVersion: detail.version } : {}),
          ...(detailChanged ? { detail } : {}),
        });
      });
      openedBy(host, "status");
      start(host).connected();
      host.emit("toolinput", { arguments: { sessionID: "ses_1" } });
      host.emit("toolresult", ok(latest));
      await advance(MAX_WAIT_MS);
      expect(title()).toBe("the latest turn");

      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_A" } });
      await advance(0);
      host.emit("toolresult", ok(asked));
      const before = host.reads.length;
      await advance(MAX_WAIT_MS * 3);

      expect(title()).toBe("the asked turn");
      expect(host.reads.length).toBeGreaterThan(before);
      for (const { input } of host.reads.slice(before)) expect(input.messageID).toBe("msg_A");
    });

    it.each([
      ["detail", ok(turn({ conversationID: "conv_1" }))],
      [
        "tool",
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          conversationID: "conv_1",
          tool: tool(),
        }),
      ],
      [
        "another turn's tool",
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_0",
          conversationID: "conv_1",
          tool: tool(),
        }),
      ],
    ])(
      "restores the pane when a scoped %s result follows an unscoped watch",
      async (_mode, result) => {
        // A host that sends no `_meta` on the view's calls: only the echoed ID scopes a watch.
        const host = fakeHost((input) => {
          if (input.conversationID !== "conv_1") {
            const detail = input.sessionID === undefined ? {} : { detail: turn() };
            return ok({ ...unscopedWatch, ...detail });
          }
          const listChanged = input.afterListVersion !== "v0";
          return ok({
            mode: "watch",
            scoped: true,
            conversationID: "conv_1",
            listVersion: "v0",
            listChanged,
            detailVersion: "v1",
            detailChanged: false,
            unchanged: !listChanged,
            ...(listChanged ? { sessions: listed } : {}),
          });
        });
        openedBy(host, "status");
        start(host).connected();
        host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_1" } });
        await advance(0);
        expect(rail()).toBeNull();
        expect(root.querySelector("h1")?.textContent).toBe("Audit the parser");

        host.emit("toolresult", result);
        await advance(MAX_WAIT_MS * 2);

        expect(rail()?.textContent).toContain("title of ses_1");
        expect(title()).toBe("Audit the parser");
        expect(host.reads.at(-1)?.input).toMatchObject({
          watch: true,
          sessionID: "ses_1",
          messageID: "msg_1",
        });
      },
    );

    it("adopts the conversation a first tool result names", async () => {
      // A host that sends no `_meta` on the view's calls: only the echoed ID scopes a read.
      const host = fakeHost((input) => {
        const scoped = input.conversationID === "root_A";
        const listChanged = input.afterListVersion !== "v0";
        return ok({
          mode: "watch",
          scoped,
          listVersion: "v0",
          listChanged,
          detailChanged: false,
          unchanged: !listChanged,
          ...(listChanged ? { sessions: scoped ? listed : [] } : {}),
        });
      });
      start(host);

      host.emit(
        "toolresult",
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          conversationID: "root_A",
          tool: tool(),
        }),
      );
      await advance(MAX_WAIT_MS * 2);

      expect(rail()?.textContent).toContain("title of ses_1");
      expect(host.reads.length).toBeGreaterThan(0);
      expect(host.reads.every((read) => read.input.conversationID === "root_A")).toBe(true);
    });

    it("is the pane as soon as the host context names the tool", async () => {
      const host = server();
      openedBy(host, "status");
      const view = start(host);
      expect(rail()).toBeNull();

      view.connected();
      await advance(0);

      expect(rail()?.textContent).toContain("title of ses_1");
      host.emit("toolresult", loaded);
      await advance(MAX_WAIT_MS);
      expect(title()).toBe("Audit the parser");
      expect(root.textContent).toContain("the requested output");
    });

    it("stays a card when the host context names `start`", async () => {
      const host = server();
      openedBy(host, "start");
      const view = start(host);
      view.connected();

      host.emit("toolresult", ok(turn()));
      await advance(MAX_WAIT_MS);

      expect(rail()).toBeNull();
      expect(root.querySelector("h1")?.textContent).toBe("Audit the parser");
    });

    it.each([
      ["input", "toolinput", { arguments: { prompt: "p", directory: "/work/repo" } }],
      ["result", "toolresult", ok({ sessionID: "ses_1", messageID: "msg_1" })],
    ])("stays a card after the %s of a `start` call", async (_label, event, params) => {
      const host = server();
      start(host);
      host.emit(event, params);

      host.emit("toolresult", ok(turn()));
      await advance(MAX_WAIT_MS);

      expect(rail()).toBeNull();
      expect(root.querySelector("h1")?.textContent).toBe("Audit the parser");
    });

    it.each([
      ["detail", ok(turn()), "Audit the parser"],
      ["tool", loaded, "the requested output"],
    ])(
      "keeps the turn of a %s result on a card when the server cannot scope the view",
      async (_mode, result, shown) => {
        const host = server(false);
        start(host);

        host.emit("toolresult", result);
        await advance(MAX_WAIT_MS * 3);

        expect(rail()).toBeNull();
        expect(root.querySelector("h1")?.textContent).toBe("Audit the parser");
        expect(root.textContent).toContain(shown);
        expect(buttons(root, "Stop")).toHaveLength(1);
      },
    );
  });

  describe("teardown", () => {
    const FILE = {
      file: "a.ts",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: "",
      fileUri: "file:///work/repo/a.ts",
    };

    it.each([
      ["a tool load", "callServerTool", "Load full output"],
      ["a stop", "callServerTool", "Stop"],
      ["opening a file", "request", "Open"],
    ] as const)("ignores %s that settles afterwards", async (_label, method, label) => {
      const detail = turn({
        workspaceUri: "file:///work/repo",
        parts: [toolPart({ clipped: true })],
        diffs: [FILE],
      });
      const host = fakeHost((input) => snapshot(detail, input));
      await followTurn(host);
      let settle: (error: Error) => void = () => {};
      let signal: AbortSignal | undefined;
      vi.spyOn(host.app, method).mockImplementationOnce((...args: unknown[]) => {
        signal = (args.at(-1) as { signal?: AbortSignal }).signal;
        return new Promise((_resolve, reject) => (settle = reject));
      });
      button(root, label).click();
      await advance(0);

      controller?.dispose();
      live.status.textContent = "";
      settle(new Error("late"));
      await advance(MAX_WAIT_MS * 5);

      expect(signal?.aborted).toBe(true);
      expect(root.childNodes).toHaveLength(0);
      expect(live.status.textContent).toBe("");
      expect(live.alert.textContent).toBe("");
      expect(host.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("does not render again for a late theme change", async () => {
      const view = start(liveTurn());

      view.dispose();
      view.setTheme("light");

      expect(root.childNodes).toHaveLength(0);
    });
  });

  it.each([
    ["placeholder card", "toolinput", "Reconnect"],
    ["unscoped side pane", "toolresult", "Reconnect"],
    ["placeholder card without diffs", "toolinput", "Load without diffs"],
  ])("keeps the focus in the %s once its button is gone", async (_view, event, label) => {
    let reading = false;
    const host = fakeHost((_input, signal) =>
      reading ? never(signal) : failure("ResultTooLarge: over budget"),
    );
    if (event === "toolinput") await followTurn(host);
    else {
      start(host);
      host.emit("toolresult", ok(list([], false)));
      await advance(MAX_WAIT_MS);
    }
    reading = true;

    button(root, label).focus();
    button(root, label).click();
    await advance(0);

    expect(buttons(root, label)).toHaveLength(0);
    expect(document.activeElement).toBe(root.querySelector("[data-focus-fallback]"));
  });

  describe("loading a tool's full output", () => {
    const clipped = () => turn({ parts: [toolPart({ output: "start…", clipped: true })] });

    function loading(answer: () => ToolResult) {
      const host = fakeHost((input) => (input.toolID ? answer() : snapshot(clipped(), input)));
      openedBy(host, "start");
      return host;
    }

    it("brings the note that replaces the focused Load button on screen", async () => {
      const host = loading(() =>
        ok({ mode: "tool", sessionID: "ses_1", messageID: "msg_1", tool: tool() }),
      );
      await followTurn(host);
      const load = button(root, "Load full output");
      load.focus();
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

      load.click();
      await advance(0);

      const shown = document.activeElement;
      expect(load.isConnected).toBe(false);
      expect(shown?.textContent).toBe("Full output loaded.");
      expect(shown?.getAttribute("data-focus")).toBe("load:tool_1");
      expect(focus.mock.calls).toEqual([[]]);
      expect(scroll.mock.calls).toEqual([[{ block: "nearest" }]]);
      expect(scroll.mock.contexts).toEqual([shown]);
    });

    it("never shows the patches of a loaded copy, however it arrived", async () => {
      const patch = {
        file: "file.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -0,0 +1 @@\n+patched",
        fileUri: "file:///work/file.ts",
      };
      const copy = ok({
        mode: "tool",
        sessionID: "ses_1",
        messageID: "msg_1",
        workspaceUri: "file:///work",
        tool: tool({ output: "done", patches: [patch] }),
      });
      const current = turn({ workspaceUri: "file:///work", parts: [toolPart({ clipped: true })] });
      const host = fakeHost((input) => (input.toolID ? copy : snapshot(current, input)));
      openedBy(host, "start");
      await followTurn(host);

      for (const arrive of [
        () => button(root, "Load full output").click(),
        () => host.emit("toolresult", copy),
      ]) {
        arrive();
        await advance(0);
        expect(root.querySelector('[data-section="output"] pre')?.textContent).toBe("done");
        expect(root.textContent).not.toContain("file.ts");
        expect(root.textContent).not.toContain("patched");
        expect(buttons(root, "Open")).toHaveLength(0);
      }
    });

    it("shows the tool call the host loaded for the turn on screen", async () => {
      const host = loading(() => failure("the view must not load it again"));
      start(host);
      host.emit("toolinput", {
        arguments: { sessionID: "ses_1", messageID: "msg_1", toolID: "tool_1" },
      });
      await advance(0);
      const loaded = (sessionID: string, messageID: string, output: string) =>
        ok({ mode: "tool", sessionID, messageID, tool: tool({ output }) });

      host.emit("toolresult", loaded("ses_2", "msg_1", "another session's"));
      host.emit("toolresult", loaded("ses_1", "msg_0", "another turn's"));
      expect(root.textContent).not.toContain("another");

      host.emit("toolresult", loaded("ses_1", "msg_1", "start and the end"));

      expect(root.textContent).toContain("start and the end");
      expect(root.textContent).toContain("Full output loaded.");
      expect(buttons(root, "Load full output")).toHaveLength(0);
      expect(host.reads.some((read) => read.input.toolID)).toBe(false);
    });

    it.each(["after its tool input", "without a tool input"])(
      "shows the turn that ran the host's tool call, loaded %s",
      async (when) => {
        const host = fakeHost((input) =>
          snapshot(
            input.messageID === "msg_1"
              ? clipped()
              : turn({ messageID: "msg_2", version: "v2", queued: true }),
            input,
          ),
        );
        openedBy(host, "start");
        start(host);
        if (when !== "without a tool input") {
          host.emit("toolinput", { arguments: { sessionID: "ses_1", toolID: "tool_1" } });
        }
        host.emit(
          "toolresult",
          ok({
            mode: "tool",
            sessionID: "ses_1",
            messageID: "msg_1",
            tool: tool({ output: "start and the end" }),
          }),
        );
        await advance(MAX_WAIT_MS);

        expect(root.querySelector('[aria-label="Latest activity"]')?.textContent).toContain(
          "start and the end",
        );
        expect(root.textContent).toContain("Full output loaded.");
        expect(root.textContent).not.toContain("Queued");
        expect(host.reads.at(-1)?.input.messageID).toBe("msg_1");
        expect(host.reads.some((read) => read.input.toolID)).toBe(false);
      },
    );

    it("offers no Stop for a queued turn while the host's tool call is pending", async () => {
      const host = fakeHost((input) =>
        snapshot(
          input.messageID === "msg_1"
            ? clipped()
            : turn({ messageID: "msg_2", version: "v2", queued: true }),
          input,
        ),
      );
      openedBy(host, "start");
      start(host);

      host.emit("toolinput", { arguments: { sessionID: "ses_1", toolID: "tool_1" } });
      window.dispatchEvent(new Event("focus"));
      await advance(MAX_WAIT_MS * 2);

      expect(root.textContent).toContain("Loading tool output…");
      expect(buttons(root, "Stop")).toHaveLength(0);
      expect(host.reads).toHaveLength(0);

      host.emit("toolresult", failure("UnknownToolError: no such tool"));
      await advance(MAX_WAIT_MS * 2);

      expect(root.textContent).toContain("OpenCode tool call failed");
      expect(root.textContent).toContain("UnknownToolError: no such tool");
      expect(buttons(root, "Stop")).toHaveLength(0);
      expect(host.reads).toHaveLength(0);

      host.emit(
        "toolresult",
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          tool: tool({ output: "start and the end" }),
        }),
      );
      await advance(0);

      expect(root.querySelector('[aria-label="Latest activity"]')?.textContent).toContain(
        "start and the end",
      );
      expect(root.textContent).not.toContain("UnknownToolError");
      expect(root.textContent).not.toContain("Queued");
      expect(new Set(host.reads.map((read) => read.input.messageID))).toEqual(new Set(["msg_1"]));
    });

    it("offers nothing to reconnect to when the pending tool call is cancelled", () => {
      const host = loading(() => failure("the view must not load it again"));
      start(host);
      host.emit("toolinput", { arguments: { sessionID: "ses_1", toolID: "tool_1" } });

      host.emit("toolcancelled", { reason: "user" });

      expect(root.textContent).toContain("Tool call cancelled: user");
      expect(buttons(root, /Stop|Reconnect/)).toHaveLength(0);
    });

    it("waits for the awaited call, not another of the same session", async () => {
      const host = loading(() => failure("the view must not load it again"));
      start(host);
      host.emit("toolinput", { arguments: { sessionID: "ses_1", toolID: "tool_1" } });

      host.emit(
        "toolresult",
        ok({ mode: "tool", sessionID: "ses_1", messageID: "msg_2", tool: tool({ id: "tool_2" }) }),
      );
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("Loading tool output…");
      expect(host.reads).toHaveLength(0);
    });

    it("never follows another session's result, even for the awaited tool ID", async () => {
      const host = loading(() => failure("the view must not load it again"));
      start(host);
      host.emit("toolinput", { arguments: { sessionID: "ses_1", toolID: "tool_1" } });
      await advance(0);

      host.emit(
        "toolresult",
        ok({
          mode: "tool",
          sessionID: "ses_2",
          messageID: "msg_1",
          tool: tool({ output: "another session's" }),
        }),
      );
      await advance(MAX_WAIT_MS);

      expect(root.textContent).not.toContain("another session's");
      expect(host.reads.map((read) => read.input.sessionID)).not.toContain("ses_2");
    });

    it.each([
      [false, false, "Full output loaded."],
      [
        true,
        false,
        "Output clipped to response size limit; open the session in OpenCode for all of it.",
      ],
      [false, true, "Truncated by OpenCode (exceeded tool output limit)."],
      [
        true,
        true,
        "Truncated by OpenCode and clipped to response size limit; open the session in OpenCode.",
      ],
    ])("says what a loaded copy lacks (clipped %s, truncated %s)", async (...row) => {
      const [clipped, upstreamTruncated, message] = row;
      const host = loading(() =>
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          tool: tool({ output: "more", clipped, upstreamTruncated }),
        }),
      );
      await followTurn(host);

      button(root, "Load full output").focus();
      button(root, "Load full output").click();
      await advance(0);

      expect(document.activeElement?.textContent).toBe(message);
      expect(root.textContent?.split(message)).toHaveLength(2);
      expect(root.textContent?.includes("Full output loaded.")).toBe(
        !clipped && !upstreamTruncated,
      );
    });

    it.each([true, false])(
      "announces a first load only if the reader moved away (%s)",
      async (away) => {
        let answer: (result: ToolResult) => void = () => {};
        const host = loading(
          () => new Promise<ToolResult>((resolve) => (answer = resolve)) as never,
        );
        await followTurn(host);
        button(root, "Load full output").focus();
        button(root, "Load full output").click();
        const usage = [...root.querySelectorAll("summary")].find(
          (s) => s.dataset["focus"] === "prompt-usage",
        );
        if (away) usage?.focus();

        answer(ok({ mode: "tool", sessionID: "ses_1", messageID: "msg_1", tool: tool() }));
        await advance(0);

        expect(live.status.textContent).toBe(away ? "Full output loaded." : "");
        expect(document.activeElement?.textContent).toBe(
          away ? usage?.textContent : "Full output loaded.",
        );
      },
    );

    const hostCopy = (overrides: Partial<ToolCallView>) =>
      ok({ mode: "tool", sessionID: "ses_1", messageID: "msg_1", tool: tool(overrides) });

    it("keeps a whole preview over a clipped copy the host loaded", async () => {
      const whole = turn({ parts: [toolPart({ output: "the whole output" })] });
      const host = fakeHost((input) => snapshot(whole, input));
      openedBy(host, "start");
      await followTurn(host);

      host.emit("toolresult", hostCopy({ output: "the wh…", clipped: true }));
      await advance(0);

      const output = root.querySelector('[data-section="output"] pre');
      expect(output?.textContent).toBe("the whole output");
      expect(root.textContent).not.toContain("clipped");
      expect(buttons(root, "Load full output")).toHaveLength(0);
    });

    it("still offers the full output over a clipped copy the host loaded", async () => {
      let answer = failure("OpenCodeServiceError: down");
      const host = loading(() => answer);
      await followTurn(host);

      host.emit(
        "toolresult",
        hostCopy({ output: "start and more…", clipped: true, upstreamTruncated: true }),
      );
      await advance(0);

      const output = () => root.querySelector('[data-section="output"] pre')?.textContent;
      expect(output()).toBe("start and more…");
      expect(root.textContent).not.toContain("Output clipped");
      expect(root.textContent).not.toContain("clipped to response size limit");
      expect(root.textContent).toContain("Truncated by OpenCode (exceeded tool output limit).");

      button(root, "Load full output").click();
      await advance(0);
      expect(root.textContent).toContain("Could not refresh output: OpenCodeServiceError: down");
      expect(buttons(root, /Load full output|Retry/)).toHaveLength(1);

      answer = hostCopy({ output: "start and the end" });
      button(root, "Load full output").click();
      await advance(0);
      expect(host.reads.filter((read) => read.input.toolID)).toHaveLength(2);
      expect(output()).toBe("start and the end");
      expect(root.textContent).toContain("Full output loaded.");
      expect(buttons(root, "Load full output")).toHaveLength(0);
    });

    it("keeps a whole loaded copy when the host's clipped one arrives later", async () => {
      const host = loading(() => hostCopy({ output: "start and the end" }));
      await followTurn(host);
      button(root, "Load full output").click();
      await advance(0);

      host.emit("toolresult", hostCopy({ output: "start and more…", clipped: true }));
      await advance(0);

      const output = root.querySelector('[data-section="output"] pre');
      expect(output?.textContent).toBe("start and the end");
      expect(root.textContent).toContain("Full output loaded.");
      expect(buttons(root, "Load full output")).toHaveLength(0);
    });

    it("replaces the preview in place", async () => {
      const host = loading(() =>
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          tool: tool({ output: "start and the end", clipped: false }),
        }),
      );
      await followTurn(host);
      const row = root.querySelector('[aria-label="Latest activity"] details');

      const load = button(root, "Load full output");
      load.focus();
      load.click();
      await advance(0);

      expect(host.reads.find((read) => read.input.toolID)?.input).toEqual({
        sessionID: "ses_1",
        messageID: "msg_1",
        toolID: "tool_1",
      });
      expect(root.querySelector('[aria-label="Latest activity"] details')).toBe(row);
      expect(row?.textContent).toContain("start and the end");
      expect(buttons(root, "Load full output")).toHaveLength(0);
      expect(document.activeElement?.textContent).toBe("Full output loaded.");
    });

    it("shows a call that finished while its full copy was loading", async () => {
      const running = turn({
        parts: [toolPart({ status: "running", output: "start…", clipped: true })],
      });
      const host = fakeHost((input) =>
        input.toolID
          ? ok({
              mode: "tool",
              sessionID: "ses_1",
              messageID: "msg_1",
              tool: tool({ status: "completed", output: "all of it" }),
            })
          : snapshot(running, input),
      );
      await followTurn(host);

      button(root, "Load full output").click();
      await advance(0);

      expect(root.textContent).toContain("all of it");
    });

    it("drops the copy of a running call once newer output arrives", async () => {
      let preview = "first…";
      const host = fakeHost((input) =>
        input.toolID
          ? ok({
              mode: "tool",
              sessionID: "ses_1",
              messageID: "msg_1",
              tool: tool({ status: "running", output: "first in full" }),
            })
          : snapshot(
              turn({
                version: preview,
                parts: [toolPart({ status: "running", output: preview, clipped: true })],
              }),
              input,
            ),
      );
      await followTurn(host);
      button(root, "Load full output").click();
      await advance(0);
      expect(root.textContent).toContain("first in full");

      preview = "second…";
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("second…");
      expect(root.textContent).not.toContain("first in full");
      expect(buttons(root, "Load full output")).toHaveLength(1);
    });

    it.each(["completed", "running"] as const)(
      "shows a %s call the host loaded although the turn's parts left it out",
      async (status) => {
        let current = turn({ parts: [toolPart({ id: "tool_644" })], truncated: true });
        const host = fakeHost((input) => snapshot(current, input));
        openedBy(host, "start");
        start(host);
        host.emit("toolinput", {
          arguments: { sessionID: "ses_1", messageID: "msg_1", toolID: "tool_0" },
        });
        await advance(0);

        host.emit(
          "toolresult",
          ok({
            mode: "tool",
            sessionID: "ses_1",
            messageID: "msg_1",
            tool: tool({ id: "tool_0", name: "bash", status, output: "the first output" }),
          }),
        );
        const expectShown = () => {
          const section = root.querySelector('section[aria-label="Loaded tool output"]');
          const row = section?.querySelector("details");
          expect(row?.open).toBe(true);
          expect(row?.querySelector("summary")?.textContent).toContain("bash");
          expect(row?.querySelector('[data-section="output"] pre')?.textContent).toBe(
            "the first output",
          );
        };
        expectShown();

        // Newer detail that still leaves the call out keeps it on screen.
        current = { ...current, version: "v2" };
        await advance(MAX_WAIT_MS);
        expectShown();
        // While the turn runs, the view does not read the call on its own.
        expect(host.reads.some((read) => read.input.toolID)).toBe(false);

        // Once the parts list the call, it is shown there alone.
        current = { ...current, version: "v3", parts: [toolPart({ id: "tool_0" })] };
        await advance(MAX_WAIT_MS);
        expect(root.querySelector('section[aria-label="Loaded tool output"]')).toBeNull();
      },
    );

    describe("an unfinished call that the ended turn's parts leave out", () => {
      const running = () => turn({ parts: [toolPart({ id: "tool_644" })], truncated: true });
      const copy = (status: ToolCallView["status"], output: string) =>
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          tool: tool({ id: "tool_0", status, output }),
        });
      const loaded = () => root.querySelector('section[aria-label="Loaded tool output"]');
      const toolReads = (host: ReturnType<typeof fakeHost>) =>
        host.reads.flatMap(({ input }) => (input.toolID ? [input] : []));

      /** A card on a running turn, showing the host's copy of a call its parts leave out. */
      async function unlisted(reload: () => ToolResult) {
        let current = running();
        const host = fakeHost((input) => (input.toolID ? reload() : snapshot(current, input)));
        openedBy(host, "start");
        await followTurn(host);
        host.emit("toolresult", copy("running", "so far"));
        return {
          ...host,
          end: (state: RunState) => {
            current = { ...current, state, version: "v2" };
            return advance(MAX_WAIT_MS);
          },
          /** Hands the view another snapshot of the ended turn. */
          repeat: (version: string) => {
            current = { ...current, version };
            host.emit("toolresult", ok(current));
            return advance(MAX_WAIT_MS);
          },
        };
      }

      it("is read once more, and shows how it ended", async () => {
        const host = await unlisted(() => copy("completed", "the final output"));
        expect(loaded()?.querySelector("summary")?.textContent).toContain("Running");

        await host.end("succeeded");

        expect(toolReads(host)).toEqual([
          { sessionID: "ses_1", messageID: "msg_1", toolID: "tool_0" },
        ]);
        expect(loaded()?.querySelector("summary")?.textContent).toContain("Done");
        expect(loaded()?.textContent).toContain("the final output");
      });

      it("is not read again when OpenCode still reports it running", async () => {
        const host = await unlisted(() => copy("running", "cut off"));

        await host.end("interrupted");
        await host.repeat("v3");
        await host.repeat("v4");

        expect(toolReads(host)).toHaveLength(1);
        expect(loaded()?.textContent).toContain("cut off");
      });

      it("stays on screen with its focus while read again, and offers a retry", async () => {
        let settle: (result: ToolResult) => void = () => {};
        const host = await unlisted(
          () => new Promise<ToolResult>((resolve) => (settle = resolve)) as never,
        );
        const output = () => loaded()?.querySelector('[data-section="output"] pre')?.textContent;
        const summaryNode = loaded()?.querySelector("summary");
        summaryNode?.focus();

        await host.end("failed");

        expect(loaded()?.textContent).toContain("Refreshing final output…");
        expect(loaded()?.textContent).not.toContain("Full output loaded.");
        expect(output()).toBe("so far");
        expect(document.activeElement).toBe(summaryNode);

        settle(failure("OpenCodeServiceError: down"));
        await advance(0);
        await host.repeat("v3");

        const error = "Could not refresh output: OpenCodeServiceError: down";
        expect(toolReads(host)).toHaveLength(1);
        expect(output()).toBe("so far");
        expect(loaded()?.textContent).toContain("This output may be out of date.");
        expect(loaded()?.textContent).toContain(error);
        expect(loaded()?.textContent).not.toContain("Full output loaded.");
        expect(live.status.textContent).toBe(error);
        expect(document.activeElement).toBe(summaryNode);

        button(root, "Retry").focus();
        button(root, "Retry").click();

        expect(document.activeElement?.textContent).toBe("Refreshing final output…");
        expect(output()).toBe("so far");

        settle(failure("OpenCodeServiceError: down"));
        await advance(0);
        expect(document.activeElement).toBe(button(root, "Retry"));

        button(root, "Retry").click();
        settle(copy("completed", "the final output"));
        await advance(0);

        expect(toolReads(host)).toHaveLength(3);
        expect(output()).toBe("the final output");
        expect(loaded()?.textContent).not.toContain("out of date");
        expect(document.activeElement?.textContent).toBe("Full output loaded.");
        expect(live.status.textContent).toBe("Full output loaded.");
      });

      it("keeps the host's completed copy when an older read answers afterwards", async () => {
        let settle: (result: ToolResult) => void = () => {};
        const host = await unlisted(
          () => new Promise<ToolResult>((resolve) => (settle = resolve)) as never,
        );
        await host.end("succeeded");

        host.emit("toolresult", copy("completed", "the final output"));
        settle(copy("running", "stale"));
        await advance(0);

        expect(toolReads(host)).toHaveLength(1);
        expect(loaded()?.querySelector("summary")?.textContent).toContain("Done");
        expect(loaded()?.textContent).toContain("the final output");
        expect(loaded()?.textContent).not.toContain("stale");
      });

      it("is read again when the host's copy arrives after the turn ended", async () => {
        const ended = turn({ ...running(), state: "succeeded" });
        const host = fakeHost((input) =>
          input.toolID ? copy("completed", "the final output") : snapshot(ended, input),
        );
        openedBy(host, "start");
        await followTurn(host);

        host.emit("toolresult", copy("running", "so far"));
        await advance(0);

        expect(toolReads(host)).toHaveLength(1);
        expect(loaded()?.textContent).toContain("the final output");
      });

      it("is read again when the turn ended while its copy was loading", async () => {
        let current = turn({
          parts: [toolPart({ id: "tool_0", status: "running", clipped: true })],
        });
        let release: (result: ToolResult) => void = () => {};
        let asked = 0;
        const host = fakeHost((input) => {
          if (!input.toolID) return snapshot(current, input);
          asked += 1;
          if (asked > 1) return copy("completed", "the final output");
          return new Promise((resolve) => (release = resolve));
        });
        await followTurn(host);
        button(root, "Load full output").click();

        current = turn({ parts: [], truncated: true, state: "succeeded", version: "v2" });
        await advance(MAX_WAIT_MS);
        release(copy("running", "so far"));
        await advance(0);

        expect(toolReads(host)).toHaveLength(2);
        expect(loaded()?.textContent).toContain("the final output");
      });
    });

    it("reports a failure and lets the reader try again", async () => {
      const host = loading(() => failure("OpenCodeServiceError: down"));
      await followTurn(host);

      button(root, "Load full output").click();
      await advance(0);

      expect(root.textContent).toContain("Could not load the output: OpenCodeServiceError: down");
      expect(buttons(root, "Load full output")).toHaveLength(1);
    });

    it("announces a load that succeeds after one that failed", async () => {
      let down = true;
      const host = loading(() =>
        down
          ? failure("OpenCodeServiceError: down")
          : ok({ mode: "tool", sessionID: "ses_1", messageID: "msg_1", tool: tool() }),
      );
      await followTurn(host);
      button(root, "Load full output").click();
      await advance(0);
      expect(live.status.textContent).toContain("Could not load the output");

      down = false;
      button(root, "Load full output").click();
      await advance(0);

      expect(live.status.textContent).toBe("Full output loaded.");
    });
  });

  it("drops the turn on screen, and its Stop, when the tool call fails", async () => {
    const host = liveTurn();
    await followTurn(host);
    const before = host.reads.length;

    host.emit("toolresult", failure("OpenCodeServiceError: down"));
    await advance(MAX_WAIT_MS * 3);

    expect(root.textContent).toContain("OpenCode tool call failed");
    expect(live.alert.textContent).toBe("OpenCodeServiceError: down");
    expect(buttons(root, "Stop")).toHaveLength(0);
    expect(host.reads).toHaveLength(before);
    expect(host.reads.at(-1)?.signal?.aborted).toBe(true);
  });

  describe("diagnostics", () => {
    const CANARY = "canary-private-payload";
    const spyOnConsole = () => vi.spyOn(console, "error").mockImplementation(() => {});
    const MALFORMED_STATUS = { mode: "tool", sessionID: "ses_1" };

    it("reads nothing after a malformed status result of an unpinned tool call", async () => {
      const logged = spyOnConsole();
      const host = fakeHost((input) => snapshot(turn({ queued: true }), input));
      start(host);
      host.emit("toolinput", { arguments: { sessionID: "ses_1", toolID: "tool_1" } });

      host.emit("toolresult", ok(MALFORMED_STATUS));
      await advance(MAX_WAIT_MS * 3);

      expect(host.reads).toEqual([]);
      expect(buttons(root, /Stop|Reconnect/)).toHaveLength(0);
      expect(root.textContent).toContain("Unrecognized tool result");
      expect(logged.mock.calls).toEqual([["[opensubagents-antigravity]", "invalid_tool_result"]]);
    });

    it("drops the turn on screen, and its Stop, on a malformed status result", async () => {
      spyOnConsole();
      const host = liveTurn();
      await followTurn(host);
      const before = host.reads.length;

      host.emit("toolresult", ok(MALFORMED_STATUS));
      await advance(MAX_WAIT_MS * 3);

      expect(host.reads).toHaveLength(before);
      expect(host.reads.at(-1)?.signal?.aborted).toBe(true);
      expect(buttons(root, "Stop")).toHaveLength(0);
      expect(root.textContent).not.toContain("Audit the parser");
      expect(root.textContent).toContain("Unrecognized tool result");
    });

    it("names an unrecognized tool result without its content", () => {
      const logged = spyOnConsole();
      const host = liveTurn();
      start(host);

      host.emit("toolresult", {
        content: [{ type: "text", text: CANARY }],
        structuredContent: { prompt: CANARY },
      });

      expect(logged.mock.calls).toEqual([["[opensubagents-antigravity]", "invalid_tool_result"]]);
    });

    it("names an invalid status response without its content", async () => {
      const logged = spyOnConsole();
      await followTurn(fakeHost(() => ok({ mode: "detail", sessionID: CANARY })));
      await advance(MAX_WAIT_MS * 3);

      expect(logged.mock.calls).toEqual([
        ["[opensubagents-antigravity]", "invalid_status_response"],
      ]);
    });

    it("stays silent through a turn, its failures, cancellation and teardown", async () => {
      const logged = spyOnConsole();
      let failing = false;
      const host = fakeHost((input) =>
        failing ? failure("OpenCodeServiceError: down") : snapshot(turn(), input),
      );
      start(host);
      host.emit("toolinput", { arguments: { prompt: CANARY, directory: "/work/repo" } });
      host.emit(
        "toolresult",
        ok({
          sessionID: "ses_1",
          messageID: "msg_1",
          state: "running",
          model: "default",
          directory: "/work/repo",
          startedAt: 1_000,
        }),
      );
      await advance(MAX_WAIT_MS * 3);
      button(root, "Stop").click();
      await advance(0);
      failing = true;
      await advance(MAX_WAIT_MS * 3);
      host.emit("toolcancelled", { reason: CANARY });
      host.emit("toolresult", failure(CANARY));
      controller?.dispose();
      await advance(MAX_WAIT_MS * 3);

      expect(logged).not.toHaveBeenCalled();
    });
  });

  it("shows one lockup, in the pane only, and swaps both logos with the theme", async () => {
    const detail = turn({ state: "succeeded" });
    const host = fakeHost((input) => (input.watch ? never(undefined) : snapshot(detail, input)));
    const view = start(host);

    // Neither the placeholder nor the inline card carries it.
    expect(lockups(root)).toEqual([]);
    host.emit("toolresult", ok({ sessionID: "ses_1", messageID: "msg_1" }));
    await advance(0);
    expect(root.querySelector("h1")?.textContent).toBe("Audit the parser");
    expect(root.querySelector("img")).toBeNull();

    // The view starts from the dark default, and carries exactly one lockup.
    const expectSwap = () => {
      expect(lockups(root)).toEqual([DARK_LOCKUP]);
      view.setTheme("light");
      expect(lockups(root)).toEqual([LIGHT_LOCKUP]);
      view.setTheme("dark");
      expect(lockups(root)).toEqual([DARK_LOCKUP]);
    };

    host.emit("toolresult", ok(list([], false)));
    await advance(0);
    expectSwap();
    host.emit("toolresult", ok(list([summary("ses_1", "succeeded")])));
    await advance(0);
    expectSwap();

    // Clear space, mark sizes and the gap around the ×, as https://opencode.ai/brand sets them.
    const lockupBox = root.querySelector('img[alt="OpenCode"]')?.closest("div");
    expect(lockupBox?.classList).toContain("p-[8px]");
    expect(lockupBox?.querySelector("span")?.classList).toContain("mx-[12px]");
    expect(root.querySelector('img[alt="OpenCode"]')?.className).toContain("h-[20px] w-[16px]");
    expect(root.querySelector('img[alt="Sealambda"]')?.className).toContain("h-[20px]");
    // No words beside the OpenCode logo.
    expect(lockupBox?.textContent).toBe("×");
    expect(lockupBox?.closest("footer")).not.toBeNull();
  });

  const list = (sessions: SessionSummary[], scoped = true): StatusListOutput => ({
    mode: "list",
    scoped,
    ...(scoped ? { conversationID: "conv_1" } : {}),
    version: "v0",
    unchanged: false,
    sessions,
  });

  /** What the server answers a watch that names no conversation. */
  const unscopedWatch = {
    mode: "watch",
    scoped: false,
    listVersion: "unscoped",
    listChanged: false,
    detailChanged: false,
    unchanged: true,
    sessions: [],
  };

  describe("side pane", () => {
    /** Answers watches like the server, with versions derived from the content. */
    function pane(initial: SessionSummary[], scoped = true) {
      let sessions = initial;
      const details = new Map<string, Partial<StatusDetailOutput>>();
      let failing: ((input: StatusInput) => string | null) | undefined;
      const detailOf = (sessionID: string) => {
        const state = sessions.find((s) => s.sessionID === sessionID)?.state ?? "running";
        const content = turn({
          sessionID,
          title: `title of ${sessionID}`,
          state,
          ...details.get(sessionID),
        });
        return { ...content, version: JSON.stringify(content) };
      };
      const host = fakeHost((input) => {
        const error = failing?.(input);
        if (error) return failure(error);
        const listVersion = JSON.stringify(sessions);
        const listChanged = input.afterListVersion !== listVersion;
        const detail = input.sessionID === undefined ? undefined : detailOf(input.sessionID);
        const detailChanged = detail !== undefined && input.afterVersion !== detail.version;
        return ok({
          mode: "watch",
          scoped,
          listVersion,
          listChanged,
          detailChanged,
          unchanged: !listChanged && !detailChanged,
          ...(listChanged ? { sessions: scoped ? sessions : [] } : {}),
          ...(detail ? { detailVersion: detail.version } : {}),
          ...(detailChanged ? { detail } : {}),
        });
      });
      start(host);
      host.emit("toolresult", ok(list(scoped ? initial : [], scoped)));
      return {
        ...host,
        publish: (next: SessionSummary[]) => {
          sessions = next;
        },
        answerDetail: (sessionID: string, next: Partial<StatusDetailOutput>) => {
          details.set(sessionID, next);
        },
        failWhen: (next: typeof failing) => {
          failing = next;
        },
      };
    }

    const row = (sessionID: string) =>
      root.querySelector<HTMLButtonElement>(`[data-focus="session:${sessionID}"]`);
    const rowIDs = (selector: string) =>
      [...root.querySelectorAll<HTMLElement>(`${selector} [data-focus^="session:"]`)].map((node) =>
        node.dataset["focus"]?.slice("session:".length),
      );
    const activeIDs = () => rowIDs("nav h2 + ul");
    const completedIDs = () => rowIDs("nav details");
    const completed = () => root.querySelector<HTMLDetailsElement>("nav details");

    async function select(sessionID: string): Promise<void> {
      row(sessionID)?.click();
      await advance(0);
    }

    async function publish(host: ReturnType<typeof pane>, sessions: SessionSummary[]) {
      host.publish(sessions);
      await advance(MAX_WAIT_MS);
    }

    const view = (name: "list" | "detail") => root.querySelector(`[data-view="${name}"]`);
    /** Which of the two a pane too narrow for both shows. */
    const shown = () =>
      (["list", "detail"] as const).filter(
        (name) => !view(name)?.classList.contains("@max-split:hidden"),
      );
    const title = () => root.querySelector("h2[id]")?.textContent;

    it("opens the newest unfinished session, keeping a narrow pane on the list", async () => {
      pane([
        summary("ses_done", "succeeded", { activityAt: 9_000 }),
        summary("ses_run", "running"),
      ]);
      await advance(0);

      expect(title()).toBe("title of ses_run");
      expect(row("ses_run")?.getAttribute("aria-current")).toBe("true");
      expect(shown()).toEqual(["list"]);
    });

    it("drills into a session and back, returning the focus to its row", async () => {
      pane([summary("ses_1", "running"), summary("ses_2", "succeeded")]);
      await advance(0);
      completed()?.querySelector("summary")?.click();

      await select("ses_2");
      expect(shown()).toEqual(["detail"]);
      expect(title()).toBe("title of ses_2");

      button(root, "‹ Sessions").click();

      expect(shown()).toEqual(["list"]);
      expect(completed()?.open).toBe(true);
      expect(document.activeElement).toBe(row("ses_2"));
    });

    it("holds an earlier turn chosen from the outline, and returns to the latest", async () => {
      const turns = [
        { messageID: "msg_0", preview: "first ask", startedAt: 500, state: "succeeded" as const },
        { messageID: "msg_1", preview: "second ask", startedAt: 1_000, state: "running" as const },
      ];
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { turns });
      await select("ses_1");
      const outline = () => root.querySelector<HTMLElement>('[data-focus="turns"]');
      expect(outline()?.textContent).toBe("Earlier turns (1)");
      outline()?.click();
      const entry = root.querySelector<HTMLButtonElement>('[data-focus="turn:msg_0"]');
      expect(entry?.textContent).toBe("Turn 1, first ask, ✓Done");

      host.answerDetail("ses_1", { turns, messageID: "msg_0", state: "succeeded" });
      entry?.click();
      await advance(0);

      expect(host.reads.at(-1)?.input).toMatchObject({ sessionID: "ses_1", messageID: "msg_0" });
      expect(button(root, "Back to latest turn")).toBeDefined();

      host.answerDetail("ses_1", { turns });
      button(root, "Back to latest turn").click();
      await advance(0);

      expect(host.reads.at(-1)?.input.sessionID).toBe("ses_1");
      expect(host.reads.at(-1)?.input.messageID).toBeUndefined();
      expect(buttons(root, "Back to latest turn")).toHaveLength(0);
    });

    const outlineTurn = (messageID: string, startedAt: number, state: RunState = "succeeded") => ({
      messageID,
      preview: `ask ${messageID}`,
      startedAt,
      state,
    });
    const listedTurns = () =>
      [...root.querySelectorAll<HTMLElement>('[data-focus^="turn:"]')].map(
        (node) => node.textContent,
      );

    it("lists turns as delivered, and reaches the one before a queued prompt", async () => {
      // The queued prompt was sent before the turn delivered ahead of it.
      const turns = [
        outlineTurn("msg_0", 900),
        outlineTurn("msg_1", 2_000, "failed"),
        outlineTurn("msg_2", 1_000, "running"),
      ];
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { turns, messageID: "msg_2", queued: true });
      await select("ses_1");

      expect(root.querySelector('[data-focus="turns"]')?.textContent).toBe("Earlier turns (2)");
      expect(listedTurns()).toEqual(["Turn 1, ask msg_0, ✓Done", "Turn 2, ask msg_1, ✕Failed"]);
      expect(buttons(root, "Back to latest turn")).toHaveLength(0);
    });

    it("offers the way back from a pinned turn when the outline was trimmed away", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { turns: [], messageID: "msg_0" });
      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_0" } });
      await advance(0);

      const back = button(root, "Back to latest turn");
      expect(back.classList.contains("border")).toBe(false);
      expect(root.querySelector('[data-focus="turns"]')).toBeNull();
    });

    it("keeps a row's fields apart for a screen reader", async () => {
      pane([summary("ses_1", "failed", { model: "p/m", error: "quota", activityAt: Date.now() })]);
      await advance(0);

      expect(row("ses_1")?.textContent).toBe(
        "✕title of ses_1, this minute, Failed, m, repo, quota",
      );
    });

    it("leaves a focused row that drilling in hides for the Back button", async () => {
      // What a narrow pane hides, which the test DOM lays out no styles to tell.
      vi.spyOn(HTMLElement.prototype, "checkVisibility").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.closest(".\\@max-split\\:hidden") === null;
      });
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await advance(0);
      row("ses_2")?.focus();

      host.emit("toolinput", { arguments: { sessionID: "ses_2" } });
      await advance(0);

      expect(document.activeElement).toBe(root.querySelector('[data-focus="back"]'));
    });

    it("closes an overflow menu once used or left", async () => {
      pane([summary("ses_1", "running")]);
      await select("ses_1");
      const menu = () =>
        root.querySelector('[data-focus="menu:turn"]')?.closest("details") as HTMLDetailsElement;

      menu().open = true;
      button(menu(), "Pause updates").focus();
      button(menu(), "Pause updates").click();

      expect(menu().open).toBe(false);
      expect(document.activeElement).toBe(menu().querySelector("summary"));

      menu().open = true;
      button(menu(), "Resume updates").focus();
      expect(menu().open).toBe(true);
      button(root, "Stop").focus();

      expect(menu().open).toBe(false);
    });

    it("has one menu for a shown turn, and one on the Back bar without", async () => {
      pane([summary("ses_1", "running")]);
      const barMenu = () => root.querySelector('[data-focus="menu:bar"]');
      expect(barMenu()).not.toBeNull();

      await select("ses_1");

      expect(barMenu()).toBeNull();
      expect(root.querySelector('[data-focus="menu:turn"]')).not.toBeNull();
    });

    it("interrupts once per retry episode, not once per attempt", async () => {
      const retry = { attempt: 1, at: Date.now() + 5_000, message: "rate limited", type: "api" };
      const host = pane([summary("ses_1", "running")]);
      await select("ses_1");
      const become = async (state: SessionSummary["state"], attempt = 1) => {
        host.answerDetail("ses_1", state === "retrying" ? { retry: { ...retry, attempt } } : {});
        await publish(host, [summary("ses_1", state, { activityAt: Date.now() })]);
      };
      const said: string[] = [];
      new MutationObserver(() => {
        if (live.alert.textContent) said.push(live.alert.textContent);
      }).observe(live.alert, { childList: true });

      await become("retrying");
      await become("running");
      await become("retrying", 2);
      await advance(MAX_WAIT_MS * 2);

      expect(said).toEqual(["title of ses_1: Retrying"]);

      await become("succeeded");
      await become("retrying", 3);

      expect(said).toHaveLength(2);
    });

    it("shows why a session is retrying or failed in its row", async () => {
      pane([
        summary("ses_1", "retrying", { error: "rate limited" }),
        summary("ses_2", "running", { error: "stale" }),
      ]);
      await advance(0);

      expect(row("ses_1")?.textContent).toContain("rate limited");
      expect(row("ses_1")?.className).toContain("border-l-fg-warning");
      expect(row("ses_2")?.textContent).not.toContain("stale");
    });

    it.each(["running", "succeeded"] as const)(
      "says once that a pinned turn finished, while its session reads %s",
      async (session) => {
        const host = pane([summary("ses_1", "running")]);
        host.answerDetail("ses_1", { state: "running" });
        host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_1" } });
        await advance(0);
        expect(live.status.textContent).toBe("");

        host.publish([summary("ses_1", session)]);
        host.answerDetail("ses_1", { state: "succeeded" });
        await advance(MAX_WAIT_MS);

        expect(live.status.textContent).toBe("title of ses_1: Done");
      },
    );

    it("says once each what finished together, a pinned turn among them", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_1" } });
      await advance(0);

      host.publish([summary("ses_1", "succeeded"), summary("ses_2", "succeeded")]);
      host.answerDetail("ses_1", { state: "succeeded" });
      await advance(MAX_WAIT_MS);

      expect(live.status.textContent).toBe("title of ses_1: Done. title of ses_2: Done");
    });

    it("says both of two sessions that share a title and finish together", async () => {
      const both = (state: SessionSummary["state"]) =>
        ["ses_1", "ses_2"].map((id) => summary(id, state, { title: "Audit" }));
      const host = pane(both("running"));
      await advance(0);

      await publish(host, both("succeeded"));

      expect(live.status.textContent).toBe("Audit: Done. Audit: Done");
    });

    it("says both of two same-titled turns that finish together, one of them pinned", async () => {
      const running = summary("ses_1", "running", { title: "Audit" });
      const host = pane([running, summary("ses_2", "running", { title: "Audit" })]);
      host.answerDetail("ses_1", { title: "Audit", state: "running" });
      host.emit("toolinput", { arguments: { sessionID: "ses_1", messageID: "msg_1" } });
      await advance(0);

      host.answerDetail("ses_1", { title: "Audit", state: "succeeded" });
      await publish(host, [running, summary("ses_2", "succeeded", { title: "Audit" })]);

      expect(live.status.textContent).toBe("Audit: Done. Audit: Done");
    });

    it("shows the older parked prompt that outlives a cancelled newer one", async () => {
      const parked = { state: "failed", queued: true } as const;
      const host = pane([summary("ses_1", "failed")]);
      host.answerDetail("ses_1", { ...parked, messageID: "msg_2", startedAt: 3_000 });
      await select("ses_1");
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        if (params.name === "cancel") {
          host.answerDetail("ses_1", { ...parked, messageID: "msg_1", startedAt: 1_000 });
          host.failWhen((input) => (input.messageID === "msg_2" ? "UnknownTurnError: gone" : null));
        }
        return call(params, options);
      });

      button(root, "Stop").click();
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("Still queued and has not run.");
      expect(root.querySelector('[data-focus="stop:ses_1:msg_1:1000"]')).not.toBeNull();
    });

    it("keeps a denied copy quiet once the pane has changed conversation", async () => {
      let deny: () => void = () => {};
      vi.spyOn(navigator.clipboard, "writeText").mockReturnValue(
        new Promise((_resolve, reject) => {
          deny = () => reject(new Error("denied"));
        }),
      );
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { parts: [textPart("body")] });
      await select("ses_1");
      button(root, "Copy").click();

      host.publish([]);
      host.emit("toolresult", ok({ ...list([]), conversationID: "conv_2" }));
      await advance(0);
      deny();
      await advance(0);

      expect(root.textContent).not.toContain("body");
      expect(live.status.textContent).toBe("");
    });

    it("does not scroll to a focused row that a live update only moves", async () => {
      const at = (sessionID: string, activityAt: number) =>
        summary(sessionID, "running", { activityAt });
      const host = pane([at("ses_1", 3), at("ses_2", 2), at("ses_3", 1)]);
      await advance(0);
      const focused = row("ses_1") as HTMLButtonElement;
      focused.focus();
      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

      await publish(host, [at("ses_1", 3), at("ses_2", 5), at("ses_3", 4)]);

      expect(activeIDs()).toEqual(["ses_2", "ses_3", "ses_1"]);
      expect(document.activeElement).toBe(focused);
      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
      expect(scroll).not.toHaveBeenCalled();
    });

    it("shows nothing from an unknown conversation", async () => {
      const host = pane([summary("ses_other", "running")], false);
      await advance(MAX_WAIT_MS * 2);

      expect(root.textContent).toContain(
        "Ask the agent to show this conversation's OpenCode subagents.",
      );
      expect(root.textContent).not.toContain("title of ses_other");
      expect(root.querySelector("nav")).toBeNull();
      expect(host.reads.length).toBeLessThanOrEqual(3);
    });

    it.each(["list", "watch"] as const)(
      "forgets the conversation once a %s result is unscoped",
      async (mode) => {
        const host = pane([summary("ses_1", "running")]);
        await select("ses_1");
        await advance(MAX_WAIT_MS);
        expect(host.reads.at(-1)?.input).toMatchObject({
          conversationID: "conv_1",
          sessionID: "ses_1",
        });
        // The server scopes a read only by what it echoes, so later answers are unscoped too.
        const before = host.reads.length;
        vi.spyOn(host.app, "callServerTool").mockImplementation(async (call, options) => {
          host.reads.push({ input: call.arguments as StatusInput, signal: options?.signal });
          return ok(unscopedWatch);
        });

        host.emit("toolresult", ok(mode === "list" ? list([], false) : unscopedWatch));
        await advance(MAX_WAIT_MS * 2);

        expect(row("ses_1")).toBeNull();
        expect(root.textContent).not.toContain("title of ses_1");
        expect(host.reads.length).toBeGreaterThan(before);
        for (const { input } of host.reads.slice(before)) {
          expect(input).not.toHaveProperty("conversationID");
          expect(input).not.toHaveProperty("sessionID");
          expect(input).not.toHaveProperty("afterListVersion");
          expect(input).not.toHaveProperty("afterVersion");
        }
      },
    );

    it("compares a rescoped list with nothing from before", async () => {
      const host = pane([summary("ses_1", "succeeded")]);
      await advance(0);
      button(root, "Pause updates").click();
      host.emit("toolresult", ok(list([], false)));
      await advance(0);
      expect(live.status.textContent).toBe("");

      host.emit("toolresult", ok(list([summary("ses_2", "succeeded")])));
      await advance(0);

      expect(completedIDs()).toEqual(["ses_2"]);
      expect(row("ses_2")?.textContent).not.toContain("New");
      expect(live.status.textContent).toBe("");
    });

    it.each([
      ["an unscoped result", list([], false)],
      ["another conversation's result", { ...list([]), conversationID: "conv_2" }],
    ])("empties both live regions on %s", async (_label, result) => {
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      const host = pane([summary("ses_1", "running")]);
      await select("ses_1");
      await publish(host, [summary("ses_1", "succeeded")]);
      host.failWhen(() => "OpenCodeServiceError: down");
      await advance(MAX_WAIT_MS);
      expect(live.status.textContent).toBe("title of ses_1: Done");
      expect(live.alert.textContent).toContain("OpenCodeServiceError: down");

      host.failWhen(undefined);
      host.emit("toolresult", ok(result));

      expect(live.status.textContent).toBe("");
      expect(live.alert.textContent).toBe("");
    });

    it.each([
      ["a stale turn", "a later turn"],
      ["a stale turn", "another session"],
      ["a failure", "a later turn"],
      ["a failure", "another session"],
    ])(
      "keeps the notice of %s that `cancel` reports first over the newer turn, until %s",
      async (kind, next) => {
        const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
        await select("ses_1");
        const call = host.app.callServerTool;
        vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
          if (params.name !== "cancel") return call(params, options);
          return kind === "a failure"
            ? failure("OpenCodeServiceError: down")
            : ok({ ...params.arguments, outcome: "stale_turn", state: "running" });
        });
        const notice =
          kind === "a failure"
            ? "Stop failed: OpenCodeServiceError: down"
            : "replaced by a newer one";

        button(root, "Stop").click();
        await advance(0);
        expect(live.alert.textContent).toContain(notice);

        host.answerDetail("ses_1", { messageID: "msg_2", title: "the newer turn" });
        await advance(MAX_WAIT_MS);
        expect(root.querySelector("h2[id]")?.textContent).toBe("the newer turn");
        expect(root.textContent).toContain(notice);
        expect(live.alert.textContent).toContain(notice);

        if (next === "another session") await select("ses_2");
        else {
          host.answerDetail("ses_1", { messageID: "msg_3" });
          await advance(MAX_WAIT_MS);
        }

        expect(root.textContent).not.toContain(notice);
        expect(live.alert.textContent).toBe("");
      },
    );

    it.each([
      [
        "a stale turn",
        ok({ sessionID: "ses_1", messageID: "msg_1", outcome: "stale_turn", state: "running" }),
        "replaced by a newer one",
      ],
      [
        "a failure",
        failure("OpenCodeServiceError: down"),
        "Stop failed: OpenCodeServiceError: down",
      ],
    ])(
      "shows %s that `cancel` reports after the newer turn arrived",
      async (_label, answer, notice) => {
        for (const next of ["a later turn", "another session"]) {
          const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
          await select("ses_1");
          const call = host.app.callServerTool;
          let finish: () => void = () => {};
          vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
            if (params.name !== "cancel") return call(params, options);
            await new Promise<void>((resolve) => (finish = resolve));
            return answer;
          });

          button(root, "Stop").click();
          host.answerDetail("ses_1", { messageID: "msg_2", title: "the newer turn" });
          await advance(MAX_WAIT_MS);
          expect(root.querySelector("h2[id]")?.textContent).toBe("the newer turn");
          expect(live.alert.textContent).toBe("");

          finish();
          await advance(0);
          expect(root.querySelector("h2[id]")?.textContent).toBe("the newer turn");
          expect(root.textContent).toContain(notice);
          expect(live.alert.textContent).toContain(notice);

          if (next === "another session") await select("ses_2");
          else {
            host.answerDetail("ses_1", { messageID: "msg_3" });
            await advance(MAX_WAIT_MS);
          }
          expect(root.textContent).not.toContain(notice);
          expect(live.alert.textContent).toBe("");
          controller?.dispose();
        }
      },
    );

    it("keeps the last diffs and an open patch while a later diff read fails", async () => {
      const host = pane([summary("ses_1", "running")]);
      const diffs = [
        { file: "a.ts", status: "modified", additions: 1, deletions: 0, patch: "+line" },
      ];
      host.answerDetail("ses_1", { diffs, omittedDiffCount: 2 });
      await select("ses_1");
      const patch = () =>
        root.querySelector<HTMLButtonElement>('[aria-label="Modified files"] [aria-expanded]');
      const opened = patch();
      if (!opened) throw new Error("No patch");
      opened.click();
      await advance(0);

      for (const title of ["first failure", "second failure"]) {
        host.answerDetail("ses_1", { title, diffs: [], diffFailed: true });
        await advance(MAX_WAIT_MS);

        expect(root.querySelector("h2[id]")?.textContent).toBe(title);
        expect(patch()).toBe(opened);
        expect(opened.getAttribute("aria-expanded")).toBe("true");
        expect(root.textContent).toContain("a.ts");
        expect(root.textContent).toContain("Changed files not shown: 2");
        expect(root.textContent).toContain("Diff summary may be out of date (latest read failed).");
      }

      // Another turn's files are not this one's.
      host.answerDetail("ses_1", { messageID: "msg_2", diffs: [], diffFailed: true });
      await advance(MAX_WAIT_MS);

      expect(patch()).toBeNull();
      expect(root.textContent).toContain("Diff summary unavailable.");
    });

    it("drops a tool read that was out when the session became unreadable", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { parts: [toolPart({ clipped: true })] });
      await select("ses_1");
      const call = host.app.callServerTool;
      let release: () => void = () => {};
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        if ((params.arguments as StatusInput).toolID === undefined) return call(params, options);
        await new Promise<void>((resolve) => (release = resolve));
        return ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          tool: tool({ output: "the old turn's" }),
        });
      });
      button(root, "Load full output").click();
      host.failWhen((input) => (input.sessionID ? "UpstreamProtocolError: bad payload" : null));
      await advance(MAX_WAIT_MS);
      expect(root.textContent).toContain("Could not read status");

      host.failWhen(undefined);
      const next = { messageID: "msg_2", parts: [toolPart({ clipped: true, output: "new…" })] };
      host.answerDetail("ses_1", next);
      host.emit("toolresult", ok(turn(next)));
      await advance(0);
      release();
      await advance(MAX_WAIT_MS);

      expect(root.textContent).toContain("new…");
      expect(root.textContent).not.toContain("the old turn's");
      expect(buttons(root, "Load full output")).toHaveLength(1);
    });

    it("keeps within the host's call cap when several outputs are asked for at once", async () => {
      const ids = ["tool_1", "tool_2", "tool_3", "tool_4"];
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { parts: ids.map((id) => toolPart({ id, clipped: true })) });
      await select("ses_1");
      const answers: (() => void)[] = [];
      let inFlight = 0;
      let peak = 0;
      let cancel: () => void = () => {};
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          const { toolID } = params.arguments as StatusInput;
          if (params.name === "cancel") {
            await new Promise<void>((resolve) => (cancel = resolve));
          } else if (toolID !== undefined) {
            await new Promise<void>((resolve) => answers.push(resolve));
            return ok({
              mode: "tool",
              sessionID: "ses_1",
              messageID: "msg_1",
              tool: tool({ id: toolID, output: `all of ${toolID}` }),
            });
          }
          const result = await call(params, options);
          const content = result.structuredContent as { unchanged?: boolean } | undefined;
          if (content?.unchanged) await never(options?.signal);
          return result;
        } finally {
          inFlight -= 1;
        }
      });
      // Leaves a long poll out.
      await advance(MAX_WAIT_MS);

      for (const load of buttons(root, "Load full output")) load.click();
      expect(buttons(root, "Loading…")).toHaveLength(ids.length);
      button(root, "Stop").click();
      for (let read = 0; read < ids.length; read += 1) {
        expect(answers).toHaveLength(read + 1);
        answers[read]?.();
        await advance(0);
      }
      cancel();
      await advance(0);

      expect(peak).toBe(3);
      for (const id of ids) expect(root.textContent).toContain(`all of ${id}`);
    });

    it("holds the turn whose tool call the host inspects, until the reader leaves it", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { messageID: "msg_B", title: "latest turn" });
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        if ((params.arguments as StatusInput).messageID !== "msg_A") return call(params, options);
        const detail = turn({ messageID: "msg_A", title: "earlier turn", version: "vA" });
        return ok({
          mode: "watch",
          scoped: true,
          listVersion: "v0",
          detailVersion: "vA",
          listChanged: false,
          detailChanged: true,
          unchanged: (params.arguments as StatusInput).afterVersion === "vA",
          detail,
        });
      });
      await select("ses_1");
      const title = () => root.querySelector("h2[id]")?.textContent;
      const inspect = async () => {
        host.emit("toolinput", {
          arguments: { sessionID: "ses_1", messageID: "msg_A", toolID: "call_A" },
        });
        host.emit(
          "toolresult",
          ok({
            mode: "tool",
            sessionID: "ses_1",
            messageID: "msg_A",
            tool: tool({ id: "call_A", output: "the earlier output" }),
          }),
        );
        await advance(MAX_WAIT_MS * 2);
      };
      expect(title()).toBe("latest turn");

      await inspect();
      expect(title()).toBe("earlier turn");
      expect(root.textContent).toContain("the earlier output");

      await select("ses_1");
      expect(title()).toBe("latest turn");
      expect(root.textContent).not.toContain("the earlier output");

      // A turn the agent starts afterwards releases the pin too.
      await inspect();
      host.emit("toolresult", ok({ sessionID: "ses_1", messageID: "msg_B" }));
      await advance(MAX_WAIT_MS);
      expect(title()).toBe("latest turn");
    });

    it("reads ended turns' calls again one at a time", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { truncated: true });
      await select("ses_1");
      const ids = ["tool_0", "tool_1", "tool_2", "tool_3", "tool_4", "tool_5"];
      const copy = (id: string, status: ToolCallView["status"]) =>
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          tool: tool({ id, status, output: `${status} ${id}` }),
        });
      const answers: (() => void)[] = [];
      let inFlight = 0;
      let peak = 0;
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          const { toolID } = params.arguments as StatusInput;
          if (toolID !== undefined) {
            return await new Promise<ToolResult>((resolve) =>
              answers.push(() => resolve(copy(toolID, "completed"))),
            );
          }
          const result = await call(params, options);
          // A long poll with nothing new stays out, beside whatever else is asked.
          const content = result.structuredContent as { unchanged?: boolean } | undefined;
          if (content?.unchanged) await never(options?.signal);
          return result;
        } finally {
          inFlight -= 1;
        }
      });
      for (const id of ids) host.emit("toolresult", copy(id, "running"));

      host.answerDetail("ses_1", { truncated: true, state: "succeeded" });
      host.emit("toolresult", ok(turn({ state: "succeeded" })));
      await advance(0);

      for (let read = 0; read < ids.length; read += 1) {
        expect(answers).toHaveLength(read + 1);
        answers[read]?.();
        await advance(0);
      }
      expect(answers).toHaveLength(ids.length);
      expect(peak).toBe(2);
      for (const id of ids) expect(root.textContent).toContain(`completed ${id}`);
    });

    it("does not show a turn read back under another conversation", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { queued: true });
      await select("ses_1");
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        const input = params.arguments as StatusInput;
        if (params.name === "cancel" || input.watch) return call(params, options);
        return ok(turn({ conversationID: "conv_2", parts: [textPart("it did run")] }));
      });
      host.publish([]);

      button(root, "Stop").click();
      await advance(MAX_WAIT_MS);

      expect(root.textContent).not.toContain("it did run");
      expect(root.querySelector("h2[id]")).toBeNull();
      expect(host.reads.at(-1)?.input.conversationID).toBe("conv_2");
      expect(host.reads.at(-1)?.input).not.toHaveProperty("sessionID");
    });

    it("follows an unreadable session again once the host supplies its detail", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await advance(0);
      host.failWhen((input) => (input.sessionID ? "UpstreamProtocolError: bad payload" : null));
      await select("ses_2");
      expect(root.textContent).toContain("Could not read status");

      host.failWhen(undefined);
      host.emit("toolresult", ok(turn({ sessionID: "ses_2" })));
      await advance(0);
      host.answerDetail("ses_2", { title: "read again" });
      await advance(MAX_WAIT_MS);

      expect(root.textContent).not.toContain("Could not read status");
      expect(live.alert.textContent).toBe("");
      expect(host.reads.at(-1)?.input.sessionID).toBe("ses_2");
      expect(root.querySelector("h2[id]")?.textContent).toBe("read again");
    });

    it("drops the failure of a message sent before the pane changed conversation", async () => {
      let scoped = false;
      const host = fakeHost((_input, signal) => (scoped ? never(signal) : ok(unscopedWatch)));
      vi.spyOn(host.app, "getHostCapabilities").mockReturnValue({ message: { text: {} } });
      let fail: (error: Error) => void = () => {};
      vi.spyOn(host.app, "sendMessage").mockImplementationOnce(
        () => new Promise((_resolve, reject) => (fail = reject)),
      );
      start(host);
      host.emit("toolresult", ok(list([], false)));
      await advance(0);
      button(root, "Ask agent in chat").click();

      scoped = true;
      host.emit("toolresult", ok(list([])));
      host.emit("toolresult", ok({ ...list([]), conversationID: "conv_2" }));
      fail(new Error("offline"));
      await advance(0);

      expect(root.textContent).not.toContain("Could not ask the agent");
      expect(live.alert.textContent).toBe("");
      expect(live.status.textContent).toBe("");
    });

    describe("asking the agent from an unscoped pane", () => {
      const LABEL = "Ask agent in chat";

      async function unscoped(capabilities: object = { message: { text: {} } }) {
        const host = fakeHost(() => ok(unscopedWatch));
        vi.spyOn(host.app, "getHostCapabilities").mockReturnValue(capabilities);
        const send = vi.spyOn(host.app, "sendMessage");
        start(host);
        host.emit("toolresult", ok(list([], false)));
        await advance(0);
        return { ...host, send };
      }

      it.each([
        [{ serverTools: {} }, 0],
        [{ message: {} }, 0],
        [{ message: { image: {} } }, 0],
        [{ message: { text: {} } }, 1],
      ])("offers a host with capabilities %j %i such buttons", async (capabilities, count) => {
        await unscoped(capabilities);

        expect(buttons(root, LABEL)).toHaveLength(count);
      });

      it("warns, as the button's description, that pressing it messages the chat", async () => {
        await unscoped();
        const described = button(root, LABEL).getAttribute("aria-describedby") ?? "";
        const note = root.querySelector(`#${described}`);

        expect(note?.textContent).toBe(
          "Sends a message to this chat right away asking the agent to run status({}).",
        );
        expect(note?.nextElementSibling).toBe(button(root, LABEL));
      });

      it("sends one message at a time and announces it", async () => {
        const host = await unscoped();
        let settle: (result: Record<string, unknown>) => void = () => {};
        host.send.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));

        button(root, LABEL).focus();
        button(root, LABEL).click();
        button(root, LABEL).click();

        expect(button(root, LABEL).getAttribute("aria-disabled")).toBe("true");
        expect(host.send.mock.calls).toEqual([
          [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Show this conversation's OpenCode subagents by calling status({}).",
                },
              ],
            },
            { signal: expect.any(AbortSignal) },
          ],
        ]);

        settle({});
        await advance(0);

        expect(button(root, LABEL).getAttribute("aria-disabled")).toBe("false");
        expect(document.activeElement).toBe(button(root, LABEL));
        expect(live.status.textContent).toBe(
          "Asked the agent to show this conversation's subagents",
        );
        expect(live.alert.textContent).toBe("");
      });

      it.each([
        [
          "a refusal",
          async () => ({ isError: true }),
          "The host did not send the message to the agent.",
        ],
        [
          "a failure",
          async () => Promise.reject(new Error("offline")),
          "Could not ask the agent: offline",
        ],
      ])("announces %s, keeps it, and can send again", async (_label, send, message) => {
        const host = await unscoped();
        host.send.mockImplementationOnce(send);

        button(root, LABEL).click();
        // Later unscoped heartbeats must not wipe the outcome.
        await advance(MAX_WAIT_MS * 3);
        controller?.setTheme("light");

        expect(live.alert.textContent).toBe(message);
        expect(root.textContent).toContain(message);
        expect(live.status.textContent).toBe("");

        button(root, LABEL).click();
        await advance(0);
        expect(host.send).toHaveBeenCalledTimes(2);
        expect(live.alert.textContent).toBe("");
      });

      it.each(["list", "watch"])("drops a failed send once a %s is scoped", async (mode) => {
        const host = await unscoped();
        host.send.mockImplementationOnce(async () => ({ isError: true }));
        button(root, LABEL).click();
        await advance(0);
        expect(live.alert.textContent).toBe("The host did not send the message to the agent.");

        const scopedList = list([summary("ses_1", "running")]);
        const scopedWatch = { ...unscopedWatch, scoped: true, conversationID: "conv_1" };
        vi.spyOn(host.app, "callServerTool").mockImplementation(async (_params, options) =>
          never(options?.signal),
        );
        host.emit("toolresult", ok(mode === "list" ? scopedList : scopedWatch));
        await advance(0);

        expect(live.alert.textContent).toBe("");
        expect(root.textContent).not.toContain("did not send");
      });

      it("neither renders nor announces once disposed mid-send", async () => {
        const host = await unscoped();
        let signal: AbortSignal | undefined;
        let settle: (result: Record<string, unknown>) => void = () => {};
        host.send.mockImplementationOnce((_params, options) => {
          signal = options?.signal;
          return new Promise((resolve) => (settle = resolve));
        });
        button(root, LABEL).click();

        controller?.dispose();
        settle({});
        await advance(MAX_WAIT_MS);

        expect(signal?.aborted).toBe(true);
        expect(root.childNodes).toHaveLength(0);
        expect(live.status.textContent).toBe("");
        expect(live.alert.textContent).toBe("");
      });
    });

    it("drives the list and the selection through one combined watch", async () => {
      const host = pane([summary("ses_1", "running")]);
      await select("ses_1");
      await advance(MAX_WAIT_MS);
      const settled = host.reads.length;
      await advance(MAX_WAIT_MS * 3);

      expect(host.reads.every((read) => read.input.watch)).toBe(true);
      // A second loop would read more than once per long-poll window.
      expect(host.reads.length - settled).toBe(3);
      const last = host.reads.at(-1)?.input;
      expect(last).toMatchObject({
        conversationID: "conv_1",
        sessionID: "ses_1",
        includeDiff: true,
        waitMs: MAX_WAIT_MS,
      });
      expect(last?.afterListVersion).toBeDefined();
      expect(last?.afterVersion).toBeDefined();
      expect(root.querySelector("h2[id]")?.textContent).toBe("title of ses_1");
      expect(root.querySelector("h1")?.textContent).toBe("OpenSubagents");
      expect(root.querySelector("section")?.getAttribute("aria-labelledby")).toBe("title-ses_1");
      expect(lockups(root)).toHaveLength(1);
    });

    it("has no refresh controls", async () => {
      pane([summary("ses_1", "running")]);
      await select("ses_1");

      expect(buttons(root, /Refresh|Check again|Reconnect/)).toHaveLength(0);
    });

    it("groups active above collapsed completed sessions, labelled in words", async () => {
      pane([
        summary("ses_run", "running"),
        summary("ses_done", "succeeded"),
        summary("ses_bad", "failed"),
        summary("ses_stop", "interrupted"),
        summary("ses_wait", "needs_input"),
      ]);
      await advance(0);

      expect(activeIDs()).toEqual(["ses_run", "ses_wait"]);
      expect(completedIDs()).toEqual(["ses_done", "ses_bad", "ses_stop"]);
      expect(completed()?.open).toBe(false);
      expect(root.querySelector("summary :is(h1, h2, h3, h4)")).toBeNull();
      expect(completed()?.querySelector("summary")?.textContent).toBe("Completed (3)");
      for (const [id, label] of [
        ["ses_run", "Running"],
        ["ses_done", "Done"],
        ["ses_bad", "Failed"],
        ["ses_stop", "Stopped"],
        ["ses_wait", "Needs input"],
      ] as const) {
        expect(row(id)?.textContent).toContain(label);
        // The first active session is opened unasked.
        expect(row(id)?.getAttribute("aria-current")).toBe(String(id === "ses_run"));
      }
      expect(root.querySelector('nav[aria-label="Subagent sessions"] ul > li > button')).not.toBe(
        null,
      );
      expect(root.querySelector('nav [role="listbox"], nav [aria-expanded]')).toBeNull();

      completed()?.querySelector("summary")?.click();
      await advance(MAX_WAIT_MS);
      expect(completed()?.open).toBe(true);
    });

    it("opens the completed group when nothing is active", async () => {
      pane([summary("ses_done", "succeeded")]);
      await advance(0);

      expect(completed()?.open).toBe(true);
    });

    it("lists sessions by latest activity, without a sort control", async () => {
      pane([
        summary("ses_a", "running", { createdAt: 1, activityAt: 9 }),
        summary("ses_b", "running", { createdAt: 9, activityAt: 1 }),
      ]);
      await advance(0);

      expect(activeIDs()).toEqual(["ses_a", "ses_b"]);
      expect(root.querySelector("select")).toBeNull();
    });

    it("moves a finished session at once, marked new until opened", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await select("ses_2");

      await publish(host, [summary("ses_1", "succeeded"), summary("ses_2", "running")]);

      expect(completedIDs()).toEqual(["ses_1"]);
      expect(row("ses_1")?.textContent).toContain("New");
      expect(live.status.textContent).toBe("title of ses_1: Done");

      await select("ses_1");
      expect(row("ses_1")?.textContent).not.toContain("New");
    });

    it("marks only later activity as new when an unlisted finished session appears", async () => {
      const listed = summary("ses_run", "running", { activityAt: 5_000 });
      const host = pane([listed]);
      await advance(0);

      await publish(host, [
        listed,
        summary("ses_old", "succeeded", { activityAt: 1_000 }),
        summary("ses_fresh", "succeeded", { activityAt: 9_000 }),
      ]);

      expect(row("ses_old")?.textContent).not.toContain("New");
      expect(row("ses_fresh")?.textContent).toContain("New");
    });

    it("holds the selected session in place until another is selected", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await select("ses_1");

      await publish(host, [summary("ses_1", "succeeded"), summary("ses_2", "running")]);
      expect(activeIDs()).toEqual(["ses_1", "ses_2"]);
      expect(row("ses_1")?.getAttribute("aria-current")).toBe("true");

      await select("ses_2");
      expect(activeIDs()).toEqual(["ses_2"]);
      expect(completedIDs()).toEqual(["ses_1"]);
    });

    it("holds a focused session in place until the focus leaves it", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await select("ses_2");
      row("ses_1")?.focus();

      await publish(host, [summary("ses_1", "succeeded"), summary("ses_2", "running")]);
      expect(activeIDs()).toEqual(["ses_1", "ses_2"]);
      expect(document.activeElement).toBe(row("ses_1"));

      button(root, "Pause updates").focus();
      await advance(0);
      expect(activeIDs()).toEqual(["ses_2"]);
      expect(completedIDs()).toEqual(["ses_1"]);
    });

    it("never cancels the next turn through the previous turn's Stop button", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { messageID: "msg_A" });
      await select("ses_1");
      const calls = vi.spyOn(host.app, "callServerTool");
      const cancels = () =>
        calls.mock.calls.flatMap(([call]) => (call.name === "cancel" ? [call.arguments] : []));
      const stopA = button(root, "Stop");
      stopA.focus();

      host.answerDetail("ses_1", { messageID: "msg_B", turnToken: "tok_B" });
      await advance(MAX_WAIT_MS);
      const stopB = button(root, "Stop");

      expect(stopB).not.toBe(stopA);
      expect(stopA.isConnected).toBe(false);
      // Nor does the keyboard focus land on the newer turn's Stop.
      expect(document.activeElement).toBe(root.querySelector("h2[id]"));
      stopA.click();
      await advance(0);
      expect(cancels()).toEqual([]);
      expect(buttons(root, "Stopping…")).toHaveLength(0);

      stopB.click();
      await advance(0);
      expect(cancels()).toEqual([
        { sessionID: "ses_1", messageID: "msg_B", expectedTurnToken: "tok_B" },
      ]);
    });

    it("never cancels another prompt that took the ID through the old Stop button", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { turnToken: "tok_A" });
      await select("ses_1");
      const calls = vi.spyOn(host.app, "callServerTool");
      const cancels = () =>
        calls.mock.calls.flatMap(([call]) => (call.name === "cancel" ? [call.arguments] : []));
      const stopA = button(root, "Stop");
      const focusKey = stopA.getAttribute("data-focus");
      stopA.focus();

      // The same ID and start time: only the token tells the two apart.
      host.answerDetail("ses_1", { turnToken: "tok_B" });
      await advance(MAX_WAIT_MS);
      const stopB = button(root, "Stop");

      expect(stopB).not.toBe(stopA);
      expect(stopA.isConnected).toBe(false);
      expect(stopB.getAttribute("data-focus")).not.toBe(focusKey);
      expect(document.activeElement).toBe(root.querySelector("h2[id]"));
      stopA.click();
      await advance(0);
      expect(cancels()).toEqual([]);
      expect(buttons(root, "Stopping…")).toHaveLength(0);

      stopB.click();
      await advance(0);
      expect(cancels()).toEqual([
        { sessionID: "ses_1", messageID: "msg_1", expectedTurnToken: "tok_B" },
      ]);
    });

    it("does not show a replacement prompt as stopping for the one before it", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { turnToken: "tok_A" });
      await select("ses_1");
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation((params, options) =>
        params.name === "cancel" ? never(options?.signal) : call(params, options),
      );
      button(root, "Stop").click();
      expect(buttons(root, "Stopping…")).toHaveLength(1);

      host.answerDetail("ses_1", { turnToken: "tok_B" });
      await advance(MAX_WAIT_MS);

      expect(buttons(root, "Stopping…")).toHaveLength(0);
      expect(button(root, "Stop").getAttribute("aria-disabled")).toBe("false");
    });

    it.each([
      ["no payload", false],
      ["their payloads", true],
    ])("takes the versions of a host watch only with %s", async (_label, carried) => {
      const host = pane([summary("ses_1", "running")]);
      await select("ses_1");
      const cursors = (index: number) => {
        const { afterVersion, afterListVersion } = host.reads.at(index)?.input ?? {};
        return { afterVersion, afterListVersion };
      };
      const held = cursors(-1);
      const before = host.reads.length;
      const payloads = {
        sessions: [summary("ses_1", "running")],
        detail: turn({ version: "detail_host" }),
      };

      host.emit(
        "toolresult",
        ok({
          mode: "watch",
          scoped: true,
          listVersion: "list_host",
          detailVersion: "detail_host",
          listChanged: carried,
          detailChanged: carried,
          unchanged: !carried,
          ...(carried ? payloads : {}),
        }),
      );
      await advance(0);

      expect(held.afterVersion).toBeDefined();
      expect(held.afterListVersion).toBeDefined();
      expect(cursors(before)).toEqual(
        carried ? { afterVersion: "detail_host", afterListVersion: "list_host" } : held,
      );
    });

    it("drops a tool call loaded before the detail showed it was another turn's", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await advance(0);
      row("ses_2")?.click();
      host.emit(
        "toolresult",
        ok({
          mode: "tool",
          sessionID: "ses_2",
          messageID: "msg_0",
          tool: tool({ id: "tool_0", output: "an older turn's" }),
        }),
      );
      expect(root.textContent).toContain("Loading session…");
      await advance(MAX_WAIT_MS);

      expect(root.querySelector("h2[id]")?.textContent).toBe("title of ses_2");
      expect(root.textContent).not.toContain("an older turn's");
    });

    it("pins the delivered turn of an inspected call over a queued follow-up", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { messageID: "msg_2", title: "queued turn", queued: true });
      await select("ses_1");
      const call = host.app.callServerTool;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        const input = params.arguments as StatusInput;
        if (input.messageID !== "msg_1") return call(params, options);
        const detail = turn({ title: "delivered turn", version: "vA" });
        return ok({
          mode: "watch",
          scoped: true,
          conversationID: "conv_1",
          listVersion: "v0",
          detailVersion: "vA",
          listChanged: false,
          detailChanged: input.afterVersion !== "vA",
          unchanged: input.afterVersion === "vA",
          ...(input.afterVersion === "vA" ? {} : { detail }),
        });
      });

      host.emit("toolinput", { arguments: { sessionID: "ses_1", toolID: "call_A" } });
      host.emit(
        "toolresult",
        ok({
          mode: "tool",
          sessionID: "ses_1",
          messageID: "msg_1",
          tool: tool({ id: "call_A", output: "the requested output" }),
        }),
      );
      await advance(MAX_WAIT_MS * 3);

      expect(root.querySelector("h2[id]")?.textContent).toBe("delivered turn");
      expect(root.textContent).toContain("the requested output");
    });

    it.each(["a later turn", "another session"])(
      "never has more than two calls out while Stops queue up, after %s",
      async (next) => {
        const ids = ["ses_1", "ses_2", "ses_3", "ses_4"];
        const host = pane(ids.map((id) => summary(id, "running")));
        await advance(0);
        const call = host.app.callServerTool;
        const cancels: string[] = [];
        const finish: (() => void)[] = [];
        let inFlight = 0;
        let peak = 0;
        vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          try {
            if (params.name === "cancel") {
              cancels.push((params.arguments as { sessionID: string }).sessionID);
              await new Promise<void>((resolve) => finish.push(resolve));
              return ok({ ...params.arguments, outcome: "interrupted", state: "interrupted" });
            }
            const result = await call(params, options);
            const content = result.structuredContent as { unchanged?: boolean } | undefined;
            if (content?.unchanged) await never(options?.signal);
            return result;
          } finally {
            inFlight -= 1;
          }
        });

        for (const id of ids) {
          await select(id);
          button(root, "Stop").click();
          await advance(0);
        }
        // A queued Stop stays pressed across a switch, and a second press sends nothing.
        await select(next === "another session" ? "ses_1" : "ses_2");
        await select("ses_3");
        button(root, "Stopping…").click();
        expect(cancels).toEqual(["ses_1"]);

        for (let sent = 0; sent < ids.length; sent += 1) {
          expect(finish).toHaveLength(sent + 1);
          finish[sent]?.();
          await advance(0);
        }

        expect(cancels).toEqual(ids);
        expect(peak).toBe(2);
        expect(buttons(root, "Stopping…")).toHaveLength(0);
      },
    );

    it("keeps within the call cap while Stops and tool loads overlap", async () => {
      const ids = ["ses_1", "ses_2", "ses_3", "ses_4"];
      const tools = ["tool_1", "tool_2", "tool_3", "tool_4", "tool_5"];
      const host = pane(ids.map((id) => summary(id, "running")));
      host.answerDetail("ses_4", { parts: tools.map((id) => toolPart({ id, clipped: true })) });
      await advance(0);
      const call = host.app.callServerTool;
      let inFlight = 0;
      let peak = 0;
      vi.spyOn(host.app, "callServerTool").mockImplementation(async (params, options) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        try {
          const { toolID } = params.arguments as StatusInput;
          if (params.name === "cancel" || toolID !== undefined) await never(options?.signal);
          const result = await call(params, options);
          const content = result.structuredContent as { unchanged?: boolean } | undefined;
          if (content?.unchanged) await never(options?.signal);
          return result;
        } finally {
          inFlight -= 1;
        }
      });

      for (const id of ids) {
        await select(id);
        button(root, "Stop").click();
        await advance(0);
      }
      for (const load of buttons(root, "Load full output")) load.click();
      await advance(MAX_WAIT_MS);

      expect(peak).toBe(3);
    });

    it.each([
      ["no workspace", undefined],
      ["another workspace", "file:///elsewhere"],
    ])("keeps stale diffs but drops their links once the read names %s", async (_label, next) => {
      const workspaceUri = "file:///work/repo";
      const diffs = [
        {
          file: "a.ts",
          status: "modified",
          additions: 1,
          deletions: 0,
          patch: "+line",
          fileUri: "file:///work/repo/a.ts",
        },
      ];
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { workspaceUri, diffs });
      await select("ses_1");
      const files = () => root.querySelector<HTMLElement>('[aria-label="Modified files"]');
      const links = () => buttons(root, "Open");
      const patch = files()?.querySelector<HTMLButtonElement>("[aria-expanded]");
      if (!patch) throw new Error("No patch");
      patch.click();
      await advance(0);

      host.answerDetail("ses_1", { workspaceUri, diffs: [], diffFailed: true, title: "same" });
      await advance(MAX_WAIT_MS);
      expect(links()).toHaveLength(1);

      const moved = next === undefined ? {} : { workspaceUri: next };
      host.answerDetail("ses_1", { ...moved, diffs: [], diffFailed: true, title: "moved" });
      await advance(MAX_WAIT_MS);

      expect(root.querySelector("h2[id]")?.textContent).toBe("moved");
      expect(links()).toHaveLength(0);
      expect(files()?.querySelector("[aria-expanded]")).toBe(patch);
      expect(patch.getAttribute("aria-expanded")).toBe("true");
      expect(files()?.textContent).toContain("+line");
    });

    it("drops the previous session's Stop button while the next one loads", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await select("ses_1");
      expect(buttons(root, "Stop")).toHaveLength(1);
      host.failWhen(() => "OpenCodeServiceError: slow");

      await select("ses_2");

      expect(buttons(root, "Stop")).toHaveLength(0);
      expect(root.textContent).toContain("Could not load this session.");
    });

    it("ignores an answer about a session that is no longer selected", async () => {
      let release: (result: ToolResult) => void = () => {};
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      host.answerDetail("ses_1", { parts: [toolPart({ clipped: true })] });
      // The same tool ID in the next session would show the late answer if it were kept.
      host.answerDetail("ses_2", { parts: [toolPart({ clipped: true })] });
      await select("ses_1");
      vi.spyOn(host.app, "callServerTool").mockImplementationOnce(
        () => new Promise((resolve) => (release = resolve)),
      );
      button(root, "Load full output").click();

      await select("ses_2");
      release(failure("OpenCodeServiceError: late"));
      await advance(0);

      expect(root.querySelector("h2[id]")?.textContent).toBe("title of ses_2");
      expect(root.textContent).not.toContain("late");
      expect(live.status.textContent).not.toContain("late");
    });

    it.each([
      ["a stop", "callServerTool", "Stop"],
      ["opening a file", "request", "Open"],
    ] as const)("drops the failure of %s once another session is selected", async (...row) => {
      const [, method, label] = row;
      let fail: (error: Error) => void = () => {};
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      host.answerDetail("ses_1", {
        workspaceUri: "file:///work/repo",
        diffs: [
          {
            file: "a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            patch: "",
            fileUri: "file:///work/repo/a.ts",
          },
        ],
      });
      await select("ses_1");
      vi.spyOn(host.app, method).mockImplementationOnce(
        () => new Promise((_resolve, reject) => (fail = reject)),
      );
      button(root, label).click();

      await select("ses_2");
      fail(new Error("late"));
      await advance(0);

      expect(root.textContent).not.toContain("late");
      expect(live.alert.textContent).toBe("");
    });

    it("does not stay on stopping after switching away and back while paused", async () => {
      let finish: (result: ToolResult) => void = () => {};
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await select("ses_1");
      button(root, "Pause updates").click();
      vi.spyOn(host.app, "callServerTool").mockImplementationOnce(
        () => new Promise((resolve) => (finish = resolve)),
      );
      button(root, "Stop").click();
      await select("ses_2");
      await select("ses_1");
      expect(button(root, "Stopping…")).toBeDefined();

      finish(failure("OpenCodeServiceError: no"));
      await advance(0);

      expect(buttons(root, "Stopping…")).toHaveLength(0);
    });

    it("leaves the list alone while paused and catches up on resume", async () => {
      const host = pane([summary("ses_1", "running")]);
      await advance(0);
      button(root, "Pause updates").click();
      await advance(0);
      host.publish([summary("ses_1", "running"), summary("ses_new", "running")]);

      await select("ses_1");
      expect(root.querySelector("h2[id]")?.textContent).toBe("title of ses_1");
      expect(row("ses_new")).toBeNull();

      button(root, "Resume updates").click();
      await advance(0);
      expect(row("ses_new")).not.toBeNull();
    });

    it("does not close the completed group over the focused row", async () => {
      const host = pane([summary("ses_done", "succeeded")]);
      await advance(0);
      row("ses_done")?.focus();

      await publish(host, [summary("ses_done", "succeeded"), summary("ses_new", "running")]);

      expect(completed()?.open).toBe(true);
      expect(document.activeElement).toBe(row("ses_done"));
    });

    it("keeps the list live when the selected session cannot be read", async () => {
      const host = pane([summary("ses_1", "running")]);
      await advance(0);
      host.failWhen((input) => (input.sessionID ? "UpstreamProtocolError: bad payload" : null));

      await select("ses_1");
      await publish(host, [summary("ses_1", "running"), summary("ses_new", "running")]);

      expect(root.textContent).toContain(
        "Could not read status: UpstreamProtocolError: bad payload",
      );
      expect(activeIDs()).toContain("ses_new");
      expect(buttons(root, "Reconnect")).toHaveLength(0);
    });

    it.each(["SessionAccessError: not yours", "SessionNotFoundError: not found"])(
      "lets go of a selected session that is gone: %s",
      async (error) => {
        const host = pane([summary("ses_1", "running")]);
        await select("ses_1");
        host.failWhen((input) => (input.sessionID ? error : null));
        host.publish([summary("ses_2", "running")]);
        await advance(MAX_WAIT_MS * 2);

        expect(live.status.textContent).toBe("Selected session is no longer available");
        expect(root.textContent).toContain("Select a session to inspect");
        expect(root.textContent).not.toContain("Could not read status");
        expect(activeIDs()).toEqual(["ses_2"]);
        expect(host.reads.at(-1)?.input).not.toHaveProperty("sessionID");
        expect(buttons(root, "Reconnect")).toHaveLength(0);
      },
    );

    it("offers to load a selected turn too large to send without its diffs", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      await advance(0);
      host.failWhen((input) =>
        input.sessionID && input.includeDiff ? "ResultTooLarge: over budget" : null,
      );
      await select("ses_2");

      button(root, "Load without diffs").click();
      await advance(0);

      expect(root.querySelector("h2[id]")?.textContent).toBe("title of ses_2");
      expect(buttons(root, "Load without diffs")).toHaveLength(0);
    });

    it("keeps its own conversation while showing another conversation's session", async () => {
      const host = pane([summary("ses_1", "running"), summary("ses_2", "running")]);
      host.answerDetail("ses_1", { conversationID: "conv_1", ownerConversationID: "conv_a" });
      await select("ses_1");
      await advance(MAX_WAIT_MS * 2);

      expect(host.reads.at(-1)?.input.conversationID).toBe("conv_1");
      expect(activeIDs()).toEqual(["ses_1", "ses_2"]);
      expect(row("ses_1")?.getAttribute("aria-current")).toBe("true");
    });

    it.each([
      ["a list", { ...list([summary("ses_9", "running")]), conversationID: "conv_2" }],
      ["a start", { sessionID: "ses_9", messageID: "msg_9", conversationID: "conv_2" }],
      [
        "a tool call",
        {
          mode: "tool",
          sessionID: "ses_9",
          messageID: "msg_9",
          conversationID: "conv_2",
          tool: tool(),
        },
      ],
    ])("drops everything of the old conversation on %s from another", async (_label, result) => {
      const host = pane([summary("ses_1", "running")]);
      await select("ses_1");
      host.publish([summary("ses_9", "running")]);

      host.emit("toolresult", ok(result));
      await advance(0);

      expect(row("ses_1")).toBeNull();
      expect(row("ses_9")).not.toBeNull();
      expect(root.textContent).not.toContain("title of ses_1");
      const last = host.reads.at(-1)?.input;
      expect(last?.conversationID).toBe("conv_2");
      expect(last?.sessionID).not.toBe("ses_1");
    });

    /** Cancels the queued `msg_1`, after which the session's latest turn is `latest`. */
    async function cancelQueued(latest: Partial<StatusDetailOutput>) {
      const host = pane([summary("ses_1", "running")]);
      host.answerDetail("ses_1", { queued: true, startedAt: 5_000 });
      await select("ses_1");
      host.failWhen((input) => (input.messageID === "msg_1" ? "UnknownTurnError: gone" : null));
      host.answerDetail("ses_1", { messageID: "msg_0", ...latest });
      button(root, "Stop").click();
      await advance(0);
      return host;
    }

    const card = () => root.querySelector("section")?.textContent;

    it("keeps the cancellation on screen over an older finished turn", async () => {
      const host = await cancelQueued({ state: "succeeded", title: "the older turn" });
      host.publish([summary("ses_1", "running"), summary("ses_new", "running")]);
      await advance(MAX_WAIT_MS * 2);

      expect(card()).toContain("Stopped");
      expect(card()).not.toContain("the older turn");
      expect(root.textContent).not.toContain("UnknownTurnError");
      expect(activeIDs()).toContain("ses_new");

      // A turn started afterwards is followed, even if it has already finished.
      host.answerDetail("ses_1", {
        messageID: "msg_2",
        title: "the next turn",
        state: "succeeded",
        startedAt: 9_000,
      });
      await advance(MAX_WAIT_MS * 2);
      expect(root.querySelector("h2[id]")?.textContent).toBe("the next turn");
    });

    it.each(["running", "succeeded"] as const)(
      "follows a %s turn that reuses the cancelled ID",
      async (state) => {
        const host = await cancelQueued({ state: "succeeded", title: "the older turn" });
        await advance(MAX_WAIT_MS);
        expect(card()).toContain("Stopped");

        host.publish([summary("ses_1", state)]);
        host.answerDetail("ses_1", { title: "the reused turn", startedAt: 9_000 });
        await advance(MAX_WAIT_MS * 2);

        expect(root.querySelector("h2[id]")?.textContent).toBe("the reused turn");
        expect(card()).not.toContain("Stopped");
        expect(buttons(root, "Stop")).toHaveLength(state === "running" ? 1 : 0);
        expect(JSON.parse(host.reads.at(-1)?.input.afterVersion ?? "{}")).toMatchObject({
          messageID: "msg_1",
          title: "the reused turn",
        });
      },
    );

    it("goes back to the turn still running ahead of the cancelled one", async () => {
      await cancelQueued({ title: "the running turn" });
      await advance(MAX_WAIT_MS);

      expect(root.querySelector("h2[id]")?.textContent).toBe("the running turn");
      expect(buttons(root, "Stop")).toHaveLength(1);
      expect(live.status.textContent).not.toContain("UnknownTurnError");
    });

    it("hands the focus to the pane when the selected session disappears", async () => {
      const host = pane([summary("ses_1", "running")]);
      await select("ses_1");
      button(root, "Stop").focus();
      host.failWhen((input) => (input.sessionID ? "SessionAccessError: gone" : null));
      await advance(MAX_WAIT_MS * 2);

      const prompt = [...root.querySelectorAll("p")].find((p) =>
        p.textContent?.startsWith("Select a session to inspect"),
      );
      expect(prompt).toBeDefined();
      expect(document.activeElement).toBe(prompt);
    });

    it("marks the selection with more than a tint and heads both groups", async () => {
      pane([summary("ses_1", "running"), summary("ses_done", "succeeded")]);
      await select("ses_1");

      expect(row("ses_1")?.className).toContain("border-l-ring-primary");
      expect(row("ses_1")?.className).toContain("aria-[current=true]:ring-line-control");
      expect(row("ses_done")?.className).not.toContain("border-l-ring-primary");
      expect(root.querySelector("nav h2")?.textContent).toBe("Active");
      expect(completed()?.querySelector("summary")?.textContent).toBe("Completed (1)");
    });

    it("ages the relative times of an idle list, and not while paused", async () => {
      pane([summary("ses_done", "succeeded", { activityAt: Date.now() })]);
      await advance(0);
      const age = () => row("ses_done")?.textContent;
      const fresh = age();

      await advance(90_000);
      const aged = age();
      expect(aged).not.toBe(fresh);

      button(root, "Pause updates").click();
      await advance(300_000);
      expect(age()).toBe(aged);
    });

    it("offers to reconnect only once the watch itself has halted", async () => {
      const host = pane([summary("ses_1", "running")]);
      host.failWhen(() => "ResultTooLarge: list too big");
      await advance(MAX_WAIT_MS * 3);

      expect(buttons(root, "Reconnect")).toHaveLength(1);
      expect(buttons(root, /updates/)).toHaveLength(0);

      host.failWhen(undefined);
      button(root, "Reconnect").click();
      await advance(MAX_WAIT_MS);

      expect(buttons(root, "Reconnect")).toHaveLength(0);
      expect(root.textContent).not.toContain("ResultTooLarge");
    });
  });
});

const themeHost = vi.hoisted(() => ({
  applyDocumentTheme: vi.fn(),
  applyHostStyleVariables: vi.fn(),
  applyHostFonts: vi.fn(),
  listeners: new Map<string, (params: object) => void>(),
  connected: false,
  /** Runs while `connect` is pending. */
  connecting: undefined as (() => void) | undefined,
  options: undefined as object | undefined,
  teardown: undefined as (() => void) | undefined,
  observe: vi.fn(),
  unobserve: vi.fn(),
  context: {
    theme: "light",
    styles: { variables: { "--color-background-primary": "#000" }, css: { fonts: "@font-face{}" } },
  },
}));

vi.mock("@modelcontextprotocol/ext-apps", () => ({
  applyDocumentTheme: themeHost.applyDocumentTheme,
  applyHostStyleVariables: themeHost.applyHostStyleVariables,
  applyHostFonts: themeHost.applyHostFonts,
  App: class {
    constructor(_info: object, _capabilities: object, options: object) {
      themeHost.options = options;
    }
    set onteardown(handler: (() => void) | undefined) {
      themeHost.teardown = handler;
    }
    addEventListener(name: string, listener: (params: object) => void) {
      themeHost.listeners.set(name, listener);
    }
    removeEventListener(name: string) {
      themeHost.listeners.delete(name);
    }
    async connect() {
      themeHost.connecting?.();
      themeHost.connected = true;
    }
    setupSizeChangedNotifications() {
      themeHost.observe();
      return themeHost.unobserve;
    }
    getHostContext() {
      return themeHost.connected ? themeHost.context : undefined;
    }
    callServerTool() {
      return new Promise(() => {});
    }
  },
}));

/** Runs the entry point afresh against an empty document, and returns its root. */
async function boot(connecting?: () => void): Promise<HTMLElement> {
  const root = document.createElement("main");
  root.id = "app-root";
  const regions = ["live-status", "live-alert"].map((id) => {
    const region = document.createElement("div");
    region.id = id;
    return region;
  });
  document.body.replaceChildren(root, ...regions);
  themeHost.connected = false;
  themeHost.connecting = connecting;
  themeHost.observe.mockClear();
  themeHost.unobserve.mockClear();
  vi.resetModules();
  await import("../src/ui/main.js");
  return root;
}

describe("view lifecycle", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const rejectConnect = () => {
    throw new Error("canary-private-payload");
  };

  it("names a failed connection without the host's error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const root = await boot(rejectConnect);

    expect(logged.mock.calls).toEqual([["[opensubagents-antigravity]", "host_connect_failed"]]);
    expect(root.textContent).toContain("Not connected");
  });

  it("stays silent when torn down while a connection fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    await boot(() => {
      themeHost.teardown?.();
      rejectConnect();
    });

    expect(logged).not.toHaveBeenCalled();
  });

  it("reports size changes until the host tears the view down", async () => {
    await boot();

    expect(themeHost.options).toEqual({ autoResize: false });
    expect(themeHost.observe).toHaveBeenCalledOnce();
    expect(themeHost.unobserve).not.toHaveBeenCalled();

    themeHost.teardown?.();

    expect(themeHost.unobserve).toHaveBeenCalledOnce();
  });

  it("opens the side pane once connected to a host that ran `status`", async () => {
    const { context } = themeHost;
    themeHost.context = { ...context, toolInfo: { tool: { name: "status" } } } as typeof context;
    try {
      const root = await boot();

      expect(root.querySelector('nav[aria-label="Subagent sessions"]')).not.toBeNull();
      themeHost.teardown?.();
    } finally {
      themeHost.context = context;
    }
  });

  it("observes nothing when torn down while connecting", async () => {
    const root = await boot(() => themeHost.teardown?.());

    expect(themeHost.observe).not.toHaveBeenCalled();
    expect(root.childNodes).toHaveLength(0);
  });
});

describe("host theming", () => {
  it("applies theme, variables and fonts on connect and on every change", async () => {
    // The pane carries the lockup, whose logos show the theme.
    const { context } = themeHost;
    themeHost.context = { ...context, toolInfo: { tool: { name: "status" } } } as typeof context;
    onTestFinished(() => {
      themeHost.context = context;
    });
    const root = await boot();

    expect(themeHost.applyDocumentTheme).toHaveBeenLastCalledWith("light");
    expect(themeHost.applyHostStyleVariables).toHaveBeenLastCalledWith(
      themeHost.context.styles.variables,
    );
    expect(themeHost.applyHostFonts).toHaveBeenLastCalledWith("@font-face{}");
    expect(lockups(root)).toEqual([LIGHT_LOCKUP]);

    const change = (context: object) => themeHost.listeners.get("hostcontextchanged")?.(context);
    change({
      theme: "dark",
      styles: { variables: { "--color-text-primary": "#111" }, css: { fonts: "@import 'x';" } },
    });

    expect(themeHost.applyDocumentTheme).toHaveBeenLastCalledWith("dark");
    expect(themeHost.applyHostStyleVariables).toHaveBeenLastCalledWith({
      "--color-text-primary": "#111",
    });
    expect(themeHost.applyHostFonts).toHaveBeenLastCalledWith("@import 'x';");
    expect(lockups(root)).toEqual([DARK_LOCKUP]);

    // A change without a theme keeps the current one.
    change({ styles: {} });
    expect(lockups(root)).toEqual([DARK_LOCKUP]);

    change({ theme: "light" });
    expect(lockups(root)).toEqual([LIGHT_LOCKUP]);
  });
});
