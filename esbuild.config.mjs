// Bundles src/main.ts into main.js, as Obsidian loads it. `obsidian` and the
// editor libraries come from the app at run time.
import { readFileSync } from "node:fs";
import esbuild from "esbuild";

const { version } = JSON.parse(readFileSync("manifest.json", "utf8"));

const production = process.argv[2] === "production";
const context = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@codemirror/*", "@lezer/*"],
  format: "cjs",
  target: "es2022",
  platform: "browser",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  minify: false,
  legalComments: "inline",
  outfile: "main.js",
  banner: { js: `/*! 10x Wiki Sync ${version}. Copyright (c) 2026 1617289 B.C. Ltd. SPDX-License-Identifier: AGPL-3.0-only. Source: see README.md in the release's repository. */` },
  metafile: true,
});
if (production) {
  const { metafile } = await context.rebuild();
  await context.dispose();
  // scripts/check.mjs reads which files went into the bundle.
  (await import("node:fs")).writeFileSync("meta.json", JSON.stringify(metafile));
} else {
  await context.watch();
}
