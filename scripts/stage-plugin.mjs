// SPDX-License-Identifier: MPL-2.0
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "dist-plugin");
const distDir = path.join(root, "dist");

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

const pkg = readJson(path.join(root, "package.json"));
const plugin = readJson(path.join(root, "plugin.json"));
if (pkg.version !== plugin.version) {
  throw new Error(
    `Version mismatch: package.json is ${pkg.version} but plugin.json is ${plugin.version}. Set both to the same version.`,
  );
}

const requiredRuntimeFiles = ["server.mjs", "app.html"];
for (const file of requiredRuntimeFiles) {
  const full = path.join(distDir, file);
  if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
    throw new Error(`Missing build output ${full}. Run "pnpm run build" first.`);
  }
}

/**
 * The installed package.json that `dependent` would load `name` from, or undefined. Searches the
 * `require.resolve` lookup paths because a package's `exports` may hide its own package.json.
 */
function findPackageJson(name, dependent) {
  // Asking for a subpath: `resolve.paths` returns null for a bare Node built-in name like "events".
  const found = createRequire(dependent)
    .resolve.paths(`${name}/package.json`)
    ?.map((dir) => path.join(dir, name, "package.json"))
    .find((candidate) => fs.existsSync(candidate));
  return found && fs.realpathSync(found);
}

/** Every package in the runtime dependency graph of `names`, keyed by `name@version`. */
function dependencyGraph(names) {
  const packages = new Map();
  const rootPkgJson = path.join(root, "package.json");
  const queue = names.map((name) => ({ name, dependent: rootPkgJson, optional: false }));
  for (const { name, dependent, optional } of queue) {
    const file = findPackageJson(name, dependent);
    if (!file) {
      // Optional packages may be for another platform, so they need not be installed.
      if (optional) continue;
      throw new Error(
        `Cannot find ${name}, required by ${dependent}. Run "pnpm install --frozen-lockfile" first.`,
      );
    }
    const json = readJson(file);
    const id = `${json.name}@${json.version}`;
    if (packages.has(id)) continue;
    packages.set(id, { json, dir: path.dirname(file) });
    // A required peer is bundled like any dependency, e.g. the MCP client inside ext-apps.
    const requiredPeers = Object.keys(json.peerDependencies ?? {}).filter(
      (peer) => !json.peerDependenciesMeta?.[peer]?.optional,
    );
    const optionalNames = new Set(Object.keys(json.optionalDependencies ?? {}));
    const required = [...Object.keys(json.dependencies ?? {}), ...requiredPeers];
    for (const next of new Set([...required, ...optionalNames])) {
      queue.push({ name: next, dependent: file, optional: optionalNames.has(next) });
    }
  }
  return packages;
}

// The npm tarballs of these packages omit the license file. The fallback is the LICENSE of the
// upstream repository at v2.6.6, and it applies only while they stay on 2.x and declare MIT.
const opencodeLicense = path.join(root, "third-party", "opencode", "LICENSE");
const licenseFallbacks = new Map(
  ["@opencode/client", "@opencode/protocol", "@opencode/schema"].map((name) => [
    name,
    opencodeLicense,
  ]),
);

/** The license and notice texts of one package. Throws rather than ship a package without one. */
function licenseTexts({ json, dir }) {
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^(licen[cs]e|copying|notice)([.-]|$)/i.test(entry.name))
    .map((entry) => path.join(dir, entry.name));
  // A NOTICE file alone is not a license text.
  if (!files.some((file) => !/^notice/i.test(path.basename(file)))) {
    const fallback = licenseFallbacks.get(json.name);
    if (!fallback || json.license !== "MIT" || !json.version.startsWith("2.")) {
      throw new Error(
        `${json.name}@${json.version} (${json.license ?? "no declared license"}) has no license text. Verify its license upstream, add the text under third-party/, and list it in scripts/stage-plugin.mjs.`,
      );
    }
    files.push(fallback);
  }
  return files
    .map((file) => {
      const licenseText = fs.readFileSync(file, "utf8").trim();
      if (licenseText.length === 0) {
        throw new Error(
          `${json.name}@${json.version}: ${file} is empty. Restore its license text before staging.`,
        );
      }
      return licenseText;
    })
    .sort();
}

// Tailwind CSS is a dev dependency, but its compiled styles ship inside app.html.
const packages = dependencyGraph([...Object.keys(pkg.dependencies ?? {}), "tailwindcss"]);

const noticeSections = [
  "THIRD-PARTY SOFTWARE NOTICES AND INFORMATION",
  "This plugin is built from the following open-source packages and their runtime dependencies:",
  "",
];

for (const [id, entry] of [...packages].sort(([a], [b]) => a.localeCompare(b, "en"))) {
  const texts = licenseTexts(entry);
  // Some packages declare one license while their bundled LICENSE notes mixed MIT/Apache-2.0 terms.
  const license =
    entry.json.license === "MIT" && texts.some((text) => text.includes("Apache License"))
      ? "MIT; see bundled LICENSE for Apache-2.0 notices"
      : entry.json.license === "Apache-2.0" && texts.some((text) => text.includes("MIT License"))
        ? "Apache-2.0; see bundled LICENSE for MIT notices"
        : (entry.json.license ?? "Unknown");
  noticeSections.push(`=== ${id} (${license}) ===`);
  noticeSections.push(...texts);
  noticeSections.push("");
}
const notices = noticeSections.join("\n");
if (!notices.includes("Copyright (c) 2025 opencode") || /^License: /m.test(notices)) {
  throw new Error(
    "THIRD_PARTY_NOTICES.txt must contain the OpenCode copyright line and no bare `License:` line. Check third-party/opencode/LICENSE and the package license files.",
  );
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, "skills", "delegate"), { recursive: true });
fs.mkdirSync(path.join(outDir, "dist"), { recursive: true });
fs.mkdirSync(path.join(outDir, ".github"), { recursive: true });
for (const dir of ["assets", "LICENSES"]) {
  fs.cpSync(path.join(root, dir), path.join(outDir, dir), { recursive: true });
}

// The shipped Markdown links .node-version and CODEOWNERS. AGENTS.md stays behind because strict
// plugin validation rejects it, and REUSE.toml because it describes the source tree only.
for (const rel of [
  ".github/CODEOWNERS",
  ".node-version",
  "plugin.json",
  "mcp_config.json",
  "README.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CODE_OF_CONDUCT.md",
  "LICENSE",
  "skills/delegate/SKILL.md",
]) {
  fs.copyFileSync(path.join(root, rel), path.join(outDir, rel));
}

for (const entry of fs.readdirSync(distDir)) {
  const src = path.join(distDir, entry);
  if (fs.statSync(src).isFile()) {
    fs.copyFileSync(src, path.join(outDir, "dist", entry));
  }
}

fs.writeFileSync(path.join(outDir, "THIRD_PARTY_NOTICES.txt"), notices, "utf8");
console.log(`Staged self-contained plugin at ${outDir}`);
