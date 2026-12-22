// SPDX-License-Identifier: MPL-2.0
// Derives PNG and JPEG brand assets from the single vector source of truth (assets/logo.svg).
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(import.meta.dirname, "..");
const sourceSvg = path.join(root, "assets", "logo.svg");
const outDir = path.join(root, "dist-assets");

const PNG_SIZES = [128, 256, 512, 1024];
const JPEG_SIZE = 1024;
const JPEG_BACKGROUND = "#161616";

function hasCommand(command) {
  return spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0;
}

function findChrome() {
  const candidates = [
    process.env.CHROME,
    "google-chrome",
    "chromium",
    "chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (candidate.startsWith("/") ? fs.existsSync(candidate) : hasCommand(candidate)) {
      return candidate;
    }
  }
  return null;
}

function renderWithChrome(chrome, svgDataUri, size, outFile, background) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "opensubagents-icon-"));
  const htmlFile = path.join(tempDir, "render.html");
  const bgStyle = background ? `background:${background};` : "background:transparent;";
  fs.writeFileSync(
    htmlFile,
    `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:${size}px;height:${size}px;overflow:hidden;${bgStyle}}img{display:block;width:${size}px;height:${size}px;}</style><img src="${svgDataUri}">`,
  );
  try {
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      ...(background ? [] : ["--default-background-color=00000000"]),
      `--window-size=${size},${size}`,
      "--force-device-scale-factor=1",
      `--screenshot=${outFile}`,
      pathToFileURL(htmlFile).href,
    ];
    execFileSync(chrome, args, { stdio: "pipe" });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function renderPng(size, outFile, background = null) {
  if (hasCommand("rsvg-convert")) {
    const args = [
      "-w",
      String(size),
      "-h",
      String(size),
      ...(background ? ["--background-color", background] : []),
      sourceSvg,
      "-o",
      outFile,
    ];
    execFileSync("rsvg-convert", args, { stdio: "pipe" });
    return;
  }

  const chrome = findChrome();
  if (chrome) {
    const svg = fs.readFileSync(sourceSvg, "utf8");
    const dataUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    renderWithChrome(chrome, dataUri, size, outFile, background);
    return;
  }

  throw new Error(
    "No SVG rasterizer found. Install librsvg (rsvg-convert) or set CHROME to a Chromium/Chrome binary.",
  );
}

function convertPngToJpeg(pngFile, jpgFile) {
  if (fs.existsSync("/usr/bin/sips")) {
    execFileSync(
      "/usr/bin/sips",
      ["-s", "format", "jpeg", "-s", "formatOptions", "95", pngFile, "--out", jpgFile],
      { stdio: "pipe" },
    );
    return;
  }
  if (hasCommand("magick")) {
    execFileSync("magick", [pngFile, "-quality", "95", jpgFile], { stdio: "pipe" });
    return;
  }
  throw new Error(
    "No PNG-to-JPEG converter found. Run on macOS (sips) or install ImageMagick (magick).",
  );
}

fs.mkdirSync(outDir, { recursive: true });
const exported = [];

for (const size of PNG_SIZES) {
  const pngFile = path.join(outDir, `opensubagents-icon-${size}.png`);
  renderPng(size, pngFile);
  exported.push(path.relative(root, pngFile));
}

const tempFlatPng = path.join(outDir, `.opensubagents-icon-${JPEG_SIZE}-flat.png`);
const jpgFile = path.join(outDir, `opensubagents-icon-${JPEG_SIZE}.jpg`);
try {
  renderPng(JPEG_SIZE, tempFlatPng, JPEG_BACKGROUND);
  convertPngToJpeg(tempFlatPng, jpgFile);
  exported.push(path.relative(root, jpgFile));
} finally {
  fs.rmSync(tempFlatPng, { force: true });
}

for (const file of exported) {
  console.log(file);
}
