// SPDX-License-Identifier: MPL-2.0

const DEFAULT_MAX_TITLE_CHARS = 80;
/** Bounds what the patterns below scan, however long the line is. */
const MIN_SCANNED_CHARS = 320;

/** A code fence or a thematic break: a line of Markdown syntax alone. */
const SYNTAX_LINE = /^(?:(?:`{3,}|~{3,})\s*[\w+-]*|(?:[-*_]\s*){3,})$/;
/** Heading, quote and bullet markers. An ordered marker stays: "2024. was a year" opens like one. */
const BLOCK_MARKERS = /^(?:(?:#{1,6}|>|[-*+])(?:\s+|$))+/;
/** An image or link, innermost first. */
const LINK = /!?\[([^[\]]*)\]\((?:[^()]|\([^()]*\))*\)/g;
const CODE_SPAN = /`+([^`]*)`+/g;
/**
 * Asterisk emphasis around whole words. Underscores stay, as in `__init__`, and so do globs, which
 * do not open with a letter or a digit.
 */
const EMPHASIS = /(^|\s)(\*\*?)([\p{L}\p{N}](?:[^*]*[\p{L}\p{N}.:!?)])?)\2(?=\s|$)/gu;

/** Repeats until nothing changes, so that cleaning a clean title leaves it as it is. */
function stripMarkdown(line: string): string {
  let text = line;
  while (true) {
    const next = text
      .replace(/\s+/g, " ")
      .trim()
      .replace(SYNTAX_LINE, "")
      .replace(BLOCK_MARKERS, "")
      .replace(LINK, "$1")
      .replace(CODE_SPAN, "$1")
      .replace(EMPHASIS, "$1$3");
    if (next === text) return text;
    text = next;
  }
}

function cutAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  const slice = text.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${boundary.trimEnd()}…`;
}

/**
 * The first line of a raw prompt or session title that says something once its Markdown syntax is
 * stripped, cut cleanly at a word boundary. Always well-formed UTF-16.
 */
export function cleanSessionTitle(raw: string, maxChars = DEFAULT_MAX_TITLE_CHARS): string {
  const scanned = Math.max(maxChars * 4, MIN_SCANNED_CHARS);
  for (const line of raw.split("\n")) {
    const text = stripMarkdown(line.trim().slice(0, scanned));
    if (text !== "") return cutAtWord(text, maxChars).toWellFormed();
  }
  return "";
}
