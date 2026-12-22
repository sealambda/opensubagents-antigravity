// SPDX-License-Identifier: MPL-2.0
import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "tsdown";

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "package.json"), "utf8"),
) as { readonly version: string };

export default defineConfig({
  entry: { server: "src/server/index.ts" },
  format: "esm",
  platform: "node",
  target: "node26",
  outDir: "dist",
  clean: true,
  dts: false,
  define: {
    __SERVER_VERSION__: JSON.stringify(pkg.version),
  },
  deps: {
    alwaysBundle: [/.*/],
    onlyBundle: false,
  },
});
