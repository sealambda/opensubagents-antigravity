// SPDX-License-Identifier: MPL-2.0
import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const pkg = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "package.json"), "utf8"),
) as { readonly version: string };

export default defineConfig({
  root: path.resolve(import.meta.dirname, "src/ui"),
  plugins: [tailwindcss(), viteSingleFile()],
  define: {
    __SERVER_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    outDir: path.resolve(import.meta.dirname, "dist"),
    emptyOutDir: false,
    target: "esnext",
    cssMinify: "lightningcss",
    minify: "oxc",
    rolldownOptions: {
      input: path.resolve(import.meta.dirname, "src/ui/app.html"),
    },
  },
});
