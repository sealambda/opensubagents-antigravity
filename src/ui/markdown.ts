// SPDX-License-Identifier: MPL-2.0
import { marked, type Token, type Tokens } from "marked";
import { type ComponentChildren, h } from "preact";
import { codeBlock, externalLink, type RenderCallbacks } from "./elements.js";
import { externalUrl } from "./helpers.js";

type OpenLink = RenderCallbacks["onOpenExternalLink"];
export type HeadingLevel = 2 | 3;

interface Context {
  readonly open: OpenLink;
  /** Added to each heading depth to place it below the titles around the text. */
  readonly headingShift: number;
}

// A `Map`, so that names such as `constructor` are not found on a prototype.
const NAMED_REFERENCES: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
  ["mdash", "\u2014"],
  ["ndash", "\u2013"],
  ["hellip", "\u2026"],
  ["copy", "\u00a9"],
  ["reg", "\u00ae"],
  ["trade", "\u2122"],
  ["times", "\u00d7"],
  ["minus", "\u2212"],
  ["rarr", "\u2192"],
  ["larr", "\u2190"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["ldquo", "\u201c"],
  ["rdquo", "\u201d"],
]);

/** A code point that is a character: not null, not half a surrogate pair, not past Unicode. */
function isScalarValue(code: number): boolean {
  return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
}

/** `marked` leaves character references for an HTML parser, which this renderer never runs. */
function decode(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#[xX]([\da-fA-F]+)|([a-zA-Z]+));/g,
    (reference, decimal: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED_REFERENCES.get(name) ?? reference;
      const code = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16);
      return isScalarValue(code) ? String.fromCodePoint(code) : reference;
    },
  );
}

const ALIGN = { left: "text-left", center: "text-center", right: "text-right" } as const;
const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

function children(tokens: readonly Token[] | undefined, context: Context): ComponentChildren[] {
  return (tokens ?? []).map((token) => node(token, context));
}

function cell(tag: "th" | "td", value: Tokens.TableCell, context: Context): ComponentChildren {
  const align = value.align ? ALIGN[value.align] : "text-left";
  return h(
    tag,
    {
      class: `border border-line-primary px-2 py-1 ${align}`,
      ...(tag === "th" ? { scope: "col" } : {}),
    },
    children(value.tokens, context),
  );
}

function table(token: Tokens.Table, context: Context): ComponentChildren {
  return h(
    "div",
    { class: "overflow-x-auto", role: "region", "aria-label": "Table", tabIndex: 0 },
    h(
      "table",
      { class: "border-collapse" },
      h(
        "thead",
        null,
        h(
          "tr",
          null,
          token.header.map((value) => cell("th", value, context)),
        ),
      ),
      h(
        "tbody",
        null,
        token.rows.map((row) =>
          h(
            "tr",
            null,
            row.map((value) => cell("td", value, context)),
          ),
        ),
      ),
    ),
  );
}

function link(token: Tokens.Link, context: Context): ComponentChildren {
  const url = externalUrl(token.autolink ? token.href : decode(token.href));
  if (url === null) return token.raw;
  // The title shows where the link really goes, whatever its label says.
  return externalLink(
    url,
    context.open,
    { class: "text-fg-info underline", title: url },
    token.autolink ? token.text : children(token.tokens, context),
  );
}

/** The allowlist: every element comes from here, and all other input stays text. */
function node(token: Token, context: Context): ComponentChildren {
  // `Token` includes an open-ended `Generic`, so narrowing by `type` needs the cast.
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "paragraph":
      return h("p", null, children(token.tokens, context));
    case "heading": {
      const { depth, tokens } = token as Tokens.Heading;
      const level = Math.min(depth + context.headingShift, HEADINGS.length);
      return h(HEADINGS[level - 1] ?? "h6", { class: "font-semibold" }, children(tokens, context));
    }
    case "list": {
      const { ordered, start, items } = token as Tokens.List;
      return h(
        ordered ? "ol" : "ul",
        {
          class: `flex flex-col gap-1 pl-5 ${ordered ? "list-decimal" : "list-disc"}`,
          ...(ordered && start !== "" && start !== 1 ? { start } : {}),
        },
        items.map((item) => h("li", null, children(item.tokens, context))),
      );
    }
    case "checkbox": {
      const { checked } = token as Tokens.Checkbox;
      return h("input", {
        type: "checkbox",
        class: "mr-1",
        checked,
        disabled: true,
        "aria-label": checked ? "Completed task" : "Open task",
      });
    }
    case "blockquote":
      return h(
        "blockquote",
        { class: "border-l-2 border-line-primary pl-3 text-fg-secondary" },
        children(token.tokens, context),
      );
    case "code": {
      const { text, lang } = token as Tokens.Code;
      return h(
        "figure",
        null,
        lang ? h("figcaption", { class: "text-xs text-fg-tertiary" }, lang) : null,
        codeBlock("Code block", h("code", null, text)),
      );
    }
    case "codespan":
      return h(
        "code",
        { class: "rounded-sm bg-bg-secondary px-1 font-mono text-xs" },
        (token as Tokens.Codespan).text,
      );
    case "strong":
      return h("strong", null, children(token.tokens, context));
    case "em":
      return h("em", null, children(token.tokens, context));
    case "del":
      return h("del", null, children(token.tokens, context));
    case "br":
      return h("br", null);
    case "hr":
      return h("hr", { class: "border-line-primary" });
    case "table":
      return table(token as Tokens.Table, context);
    case "link":
      return link(token as Tokens.Link, context);
    case "image": {
      // Never an `<img>`: loading it could report the reader to a third party.
      const alt = decode((token as Tokens.Image).text);
      return alt ? `[image: ${alt}]` : "[image]";
    }
    case "html":
      return (token as Tokens.HTML).block
        ? h("p", { class: "whitespace-pre-wrap" }, token.raw)
        : token.raw;
    case "escape":
      return (token as Tokens.Escape).text;
    case "text": {
      const { text, tokens } = token as Tokens.Text;
      return tokens ? children(tokens, context) : decode(text);
    }
    default:
      return token.raw;
  }
}

/** The shallowest heading lands on `headingBaseLevel`, so none skips a level under the title. */
export function renderMarkdown(
  source: string,
  open: OpenLink,
  headingBaseLevel: HeadingLevel,
): ComponentChildren {
  try {
    const tokens = marked.lexer(source);
    let shallowest: number = HEADINGS.length;
    marked.walkTokens(tokens, (token) => {
      if (token.type === "heading") {
        shallowest = Math.min(shallowest, (token as Tokens.Heading).depth);
      }
    });
    return children(tokens, { open, headingShift: headingBaseLevel - shallowest });
  } catch {
    // Pathological nesting can overflow the stack; the source is still worth reading.
    return codeBlock("Raw markdown", source);
  }
}
