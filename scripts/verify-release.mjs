// SPDX-License-Identifier: MPL-2.0
// The release gate that CI and the release workflow share: pnpm run verify, after pnpm run stage.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { marked } from "marked";

const MAX_APP_BYTES = 1_048_576;

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "dist-plugin");

function readBuilt(...segments) {
  const file = path.join(root, ...segments);
  assert.ok(
    fs.existsSync(file) && fs.statSync(file).size > 0,
    `${file} is missing or empty. Run "pnpm run build && pnpm run stage" first.`,
  );
  return fs.readFileSync(file, "utf8");
}

const filesUnder = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

// 1. The UI bundle is small and lean.
const app = readBuilt("dist", "app.html");
const appBytes = Buffer.byteLength(app);
assert.ok(appBytes < MAX_APP_BYTES, `dist/app.html is ${appBytes} bytes; keep it under 1 MiB.`);
for (const marker of ["~effect/", "stylelint-config-standard"]) {
  assert.ok(!app.includes(marker), `dist/app.html bundles "${marker}". Remove that UI import.`);
}

// 2. The UI never parses strings as HTML.
const uiFiles = filesUnder(path.join(root, "src", "ui"));
assert.ok(uiFiles.length > 0, "src/ui has no files to check.");
const unsafe = uiFiles.filter((file) =>
  /innerHTML|dangerouslySetInnerHTML|outerHTML|insertAdjacentHTML/.test(
    fs.readFileSync(file, "utf8"),
  ),
);
assert.deepEqual(unsafe, [], "Render without HTML string APIs in the files listed below.");

// 3. The staged plugin is complete and carries its notices.
readBuilt("dist-plugin", "dist", "server.mjs");
readBuilt("dist-plugin", "dist", "app.html");
const manifest = JSON.parse(readBuilt("package.json"));
const notices = readBuilt("dist-plugin", "THIRD_PARTY_NOTICES.txt");
const headers = [...notices.matchAll(/^=== (\S+)@([^@\s]+) \((.*)\) ===$/gm)];
const sections = headers.map((match, index) => {
  const [header, pkg, version, license] = match;
  const body = notices.slice(match.index + header.length, headers[index + 1]?.index);
  return { header, pkg, version, license, body };
});
for (const { header, body } of sections) {
  assert.ok(
    body.trim().length > 0 && !/^License:/m.test(body),
    `THIRD_PARTY_NOTICES.txt has no license text under "${header}". Check scripts/stage-plugin.mjs.`,
  );
}
const sectionsOf = (name) => sections.filter((section) => section.pkg === name);
for (const name of [...Object.keys(manifest.dependencies), "tailwindcss"]) {
  assert.ok(
    sectionsOf(name).length > 0,
    `THIRD_PARTY_NOTICES.txt has no section for ${name}. Check scripts/stage-plugin.mjs.`,
  );
}
const opencodeLicense = readBuilt("third-party", "opencode", "LICENSE").trim();
// Every string includes "", so a blank file would pass the check below.
assert.ok(opencodeLicense.length > 0, "third-party/opencode/LICENSE is empty. Restore its text.");
for (const name of ["@opencode/client", "@opencode/protocol", "@opencode/schema"]) {
  const found = sectionsOf(name);
  assert.ok(
    found.length > 0 && found.every((section) => section.body.includes(opencodeLicense)),
    `THIRD_PARTY_NOTICES.txt needs the complete third-party/opencode/LICENSE under ${name}. Check scripts/stage-plugin.mjs.`,
  );
}
assert.equal(
  sectionsOf("effect").length,
  1,
  `Expected one effect section in THIRD_PARTY_NOTICES.txt. Align effect in package.json with what "pnpm why effect" reports.`,
);
const readme = readBuilt("README.md");
const archiveVersions = Array.from(
  readme.matchAll(/opensubagents-antigravity-v(.+?)\.tar\.gz/g),
  ([, version]) => version,
);
assert.deepEqual(
  [...new Set(archiveVersions)],
  [manifest.version],
  "README.md release archive names must use the package.json version.",
);
const statusVersions = Array.from(
  readme.matchAll(/\bVersion `(\d+\.\d+\.\d+)`/g),
  ([, version]) => version,
);
assert.deepEqual(
  [...new Set(statusVersions)],
  [manifest.version],
  "README.md Status version callout must use the package.json version.",
);

// 4. Relative Markdown links resolve, both in the repository and in the staged plugin.
function linkTargets(markdown) {
  const targets = [];
  marked.walkTokens(marked.lexer(markdown), (token) => {
    if (token.type === "link" || token.type === "image") targets.push(token.href);
    if (token.type === "html") {
      const attributes = token.raw.matchAll(/\b(?:href|src|srcset)="([^"]*)"/g);
      targets.push(...Array.from(attributes, ([, value]) => value));
    }
  });
  return targets;
}

function brokenLinks(base, files) {
  assert.ok(files.length > 0, `No Markdown files to check in ${base}.`);
  return files.flatMap((file) =>
    linkTargets(fs.readFileSync(file, "utf8"))
      .filter((target) => !/^(?:https?:|mailto:|#)/i.test(target))
      .filter((target) => {
        const relative = decodeURIComponent(target.replace(/[?#].*$/, ""));
        const resolved = path.resolve(path.dirname(file), relative);
        // A target outside the tree would not ship with it.
        return path.relative(base, resolved).startsWith("..") || !fs.existsSync(resolved);
      })
      .map((target) => `${path.relative(root, file)} -> ${target}`),
  );
}

const tracked = execFileSync("git", ["ls-files", "-z", "*.md"], { cwd: root, encoding: "utf8" })
  .split("\0")
  .filter(Boolean)
  .map((file) => path.join(root, file));
const staged = filesUnder(outDir).filter((file) => file.endsWith(".md"));
assert.deepEqual(
  [...brokenLinks(root, tracked), ...brokenLinks(outDir, staged)],
  [],
  "Fix the broken relative links listed below, or link the file on GitHub.",
);

// 5. The staged server works from a copy, away from the repository's node_modules.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "opensubagents-antigravity-verify-"));
try {
  fs.cpSync(outDir, temp, { recursive: true });
  execFileSync(
    process.execPath,
    [path.join(root, "scripts", "smoke-stdio.mjs"), path.join(temp, "dist", "server.mjs")],
    { stdio: "inherit" },
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log(
  `Release checks OK: app.html=${appBytes}B, ui files=${uiFiles.length}, Markdown files=${tracked.length} tracked + ${staged.length} staged`,
);
