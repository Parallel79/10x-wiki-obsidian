// Bundles src/main.ts into main.js, as Obsidian loads it. `obsidian` and the
// editor libraries come from the app at run time.
import esbuild from "esbuild";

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
});
if (production) {
  await context.rebuild();
  await context.dispose();
} else {
  await context.watch();
}
