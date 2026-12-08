#!/usr/bin/env node
// Release checks (stage O6): run after `npm run build`.
// - The bundle holds only this repository's code: every input is under src/,
//   and its only import at run time is Obsidian's API (works on mobile).
// - No HTML sinks or code evaluation in the bundle (plugin spec 9).
// - Licence files: the AGPL text, its LICENSES/ copy, REUSE.toml, NOTICE, CLA.
// - Versions agree: package.json, manifest.json, versions.json.
// - The README discloses network use (Obsidian's plugin guidelines).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

const failures = [];
const fail = (m) => failures.push(m);
const read = (p) => readFileSync(p, "utf8");
const AGPL_SHA256 = "d8a6cc31abc16b6748c7a21f21611f5a1ec33f67d22ca23d7da1c19b95496bee";

for (const f of ["LICENSE", "LICENSES/AGPL-3.0-only.txt", "REUSE.toml", "NOTICE", "CLA.md", "CONTRIBUTING.md", "SECURITY.md", "TRADEMARKS.md", "README.md", "main.js", "meta.json", "manifest.json", "versions.json", "styles.css"]) {
  if (!existsSync(f)) fail(`missing ${f}`);
}
if (failures.length === 0) {
  const license = readFileSync("LICENSE");
  if (createHash("sha256").update(license).digest("hex") !== AGPL_SHA256) fail("LICENSE isn't the AGPL-3.0 text");
  if (!license.equals(readFileSync("LICENSES/AGPL-3.0-only.txt"))) fail("LICENSE and LICENSES/AGPL-3.0-only.txt differ");
  if (!/SPDX-License-Identifier = "AGPL-3.0-only"/.test(read("REUSE.toml"))) fail("REUSE.toml doesn't name AGPL-3.0-only");

  const meta = JSON.parse(read("meta.json"));
  const foreign = Object.keys(meta.inputs).filter((p) => !p.startsWith("src/") || p.includes("node_modules"));
  if (foreign.length) fail(`the bundle includes code from outside src/: ${foreign.join(", ")}`);
  const tests = Object.keys(meta.inputs).filter((p) => /\.test\.ts$|fake-/.test(p));
  if (tests.length) fail(`the bundle includes test code: ${tests.join(", ")}`);
  const output = Object.values(meta.outputs)[0];
  const imports = [...new Set((output?.imports ?? []).map((i) => i.path))];
  if (imports.some((i) => i !== "obsidian")) fail(`the bundle imports more than obsidian: ${imports.join(", ")}`);

  const bundle = read("main.js");
  for (const [what, re] of [
    ["innerHTML", /\.innerHTML\s*=|outerHTML|insertAdjacentHTML/],
    ["eval", /\beval\(|new Function\(/],
    ["Node's modules", /require\("(?!obsidian")[^"]+"\)/],
  ]) {
    if (re.test(bundle)) fail(`the bundle uses ${what}`);
  }
  if (!bundle.startsWith("/*! 10x Wiki Sync ")) fail("main.js lacks its copyright banner");

  const pkg = JSON.parse(read("package.json"));
  const manifest = JSON.parse(read("manifest.json"));
  const versions = JSON.parse(read("versions.json"));
  if (pkg.version !== manifest.version) fail(`package.json is ${pkg.version} but manifest.json is ${manifest.version}`);
  if (versions[manifest.version] !== manifest.minAppVersion) fail(`versions.json doesn't map ${manifest.version} to ${manifest.minAppVersion}`);
  if (pkg.license !== "AGPL-3.0-only") fail("package.json licence isn't AGPL-3.0-only");
  if (manifest.isDesktopOnly !== false) fail("manifest.json must say isDesktopOnly: false");

  const notice = read("NOTICE");
  if (!notice.includes("Copyright (c) 2026 1617289 B.C. Ltd.") || !/No third-party packages/.test(notice)) fail("NOTICE is out of date");
  if (!/## Network use/.test(read("README.md"))) fail("README.md doesn't disclose network use");
}

if (failures.length) {
  console.error(`check failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("check passed: the bundle holds only this repository's code, and the licence files are in place.");
