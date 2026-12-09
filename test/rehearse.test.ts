/**
 * Rehearsal of a first pairing on a real vault (plugin spec T9, stage O7),
 * offline, against the fake 10x Wiki. Skipped unless REHEARSE_DIR names a
 * vault folder:
 *
 *   REHEARSE_DIR="<vault>" REHEARSE_EXCLUDE="data/src/**,**\/node_modules/**" npx vitest run test/rehearse.test.ts
 *
 * Device A previews, then uploads every note. Device B pairs an empty
 * folder and downloads them. Every note must arrive byte for byte, nothing
 * that isn't a note may be sent, and a second pass must do nothing.
 * Note text is never printed: only counts, request numbers and timings.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "../src/engine";
import { MemoryFiles, signedInWiki } from "../src/fake-wiki";
import { newState } from "../src/state";

const DIR = process.env.REHEARSE_DIR ?? "";
const EXCLUDE = (process.env.REHEARSE_EXCLUDE ?? "").split(",").map((p) => p.trim()).filter(Boolean);
const V = "artifacts:rehearsal";

/** Every file Obsidian shows, plus .obsidian (which must never sync). Other hidden folders are invisible to Obsidian. */
function* walk(dir: string, root: string): Generator<string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith(".") && !(dir === root && e.name === ".obsidian")) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) yield* walk(full, root);
    else if (e.isFile()) yield relative(root, full).split(sep).join("/");
  }
}

describe.skipIf(!DIR)("T9 rehearsal on a real vault", () => {
  it("previews, uploads every note, and a second device receives them byte for byte", { timeout: 15 * 60_000 }, async () => {
    const { wiki, install, api } = await signedInWiki();
    wiki.addVault(V, "Rehearsal", { "ana@example.com": "contributor" });
    const requests: Record<string, number> = {};
    const handle = install.sync!;
    install.sync = (r, who) => {
      const action = new URL(r.url).pathname.split("/").slice(4).join("/") || "vaults";
      requests[action] = (requests[action] ?? 0) + 1;
      return handle(r, who);
    };
    const count = () => Object.values(requests).reduce((a, b) => a + b, 0);

    // Device A: the vault as it is on disk. Attachments are stand-ins: only their names matter.
    const a = new MemoryFiles();
    let notes = 0;
    let others = 0;
    for (const path of walk(DIR, DIR)) {
      if (path.toLowerCase().endsWith(".md") && !path.startsWith(".obsidian/")) {
        a.put(path, readFileSync(join(DIR, path)));
        notes++;
      } else {
        a.put(path, new Uint8Array([0]));
        others++;
      }
    }
    const pair = (files: MemoryFiles, device: string, exclude: string[]) => {
      const state = newState({ device, origin: "https://wiki.test", vault: V, vaultName: "Rehearsal", role: "contributor", folder: "", exclude });
      return { state, engine: new Engine(state, { remote: api, files, configDir: ".obsidian", now: () => Date.now(), persist: () => {} }) };
    };
    const A = pair(a, "devA", EXCLUDE);

    let t = performance.now();
    const preview = await A.engine.preview();
    const previewMs = performance.now() - t;
    expect(preview.download).toEqual([]);
    expect(preview.conflicts).toEqual([]);
    expect(wiki.saves).toHaveLength(0);
    const previewRequests = count();

    A.state.started = true;
    t = performance.now();
    let passes = 0;
    for (;;) {
      const r = await A.engine.pass({ remote: true });
      passes++;
      if (r.uploaded === 0 || passes > 50) break;
    }
    const uploadMs = performance.now() - t;
    const uploadRequests = count() - previewRequests;
    const vault = wiki.vaults.get(V)!;
    const uploaded = [...vault.notes.keys()];
    const refused = Object.keys(A.state.refused);

    // Only notes were sent: no attachment, nothing from .obsidian or .trash, nothing excluded.
    expect(uploaded.every((p) => p.endsWith(".md") && !p.startsWith(".obsidian/") && !p.startsWith(".trash/"))).toBe(true);
    expect(uploaded.length).toBe(preview.upload.length - refused.length);
    // Byte for byte on the server.
    for (const p of uploaded) expect(vault.notes.get(p)!.content, p).toBe(new TextDecoder().decode(a.files.get(p)!.bytes));

    // A second pass with nothing changed does nothing but ask what changed.
    const before = count();
    expect(await A.engine.pass({ remote: true })).toMatchObject({ uploaded: 0, downloaded: 0 });
    const idleRequests = count() - before;

    // Device B: an empty vault pairs and downloads everything, byte for byte.
    const b = new MemoryFiles();
    const { state: B, engine: eb } = pair(b, "devB", []);
    B.started = true;
    t = performance.now();
    const before2 = count();
    const rb = await eb.pass({ remote: true });
    const downloadMs = performance.now() - t;
    const downloadRequests = count() - before2;
    expect(rb.downloaded).toBe(uploaded.length);
    for (const p of uploaded) expect(Buffer.from(b.files.get(p)!.bytes).equals(Buffer.from(a.files.get(p)!.bytes)), p).toBe(true);
    expect(await eb.pass({ remote: true })).toMatchObject({ uploaded: 0, downloaded: 0 });

    const report = {
      notesOnDisk: notes,
      otherFiles: others,
      preview: { upload: preview.upload.length, notSynced: preview.notSynced.length, ms: Math.round(previewMs), requests: previewRequests },
      upload: { notes: uploaded.length, refused: refused.length, saves: wiki.saves.length, passes, ms: Math.round(uploadMs), requests: uploadRequests },
      idlePassRequests: idleRequests,
      stateFileBytes: JSON.stringify(A.state).length,
      download: { notes: rb.downloaded, ms: Math.round(downloadMs), requests: downloadRequests },
      requestsByAction: requests,
    };
    console.log(`T9 rehearsal:\n${JSON.stringify(report, null, 2)}`);
  });
});
