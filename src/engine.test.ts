/**
 * The sync engine against a fake 10x Wiki (fake-wiki.ts), through the real
 * API, session and HTTP code. Grouped by the plugin spec's tests (11).
 */
import { describe, expect, it } from "vitest";
import { DELETE_GUARD, Engine, OfflineError, PausedError } from "./engine";
import { FakeWiki, MemoryFiles, signedInWiki } from "./fake-wiki";
import { newState, parseState, type PairState } from "./state";

const ZWSP = String.fromCharCode(0x200b);
const BOM = String.fromCharCode(0xfeff);
const V = "artifacts:team";

async function setup(options: { role?: "viewer" | "contributor"; folder?: string; exclude?: string[]; started?: boolean } = {}) {
  const { wiki, api, install } = await signedInWiki();
  wiki.addVault(V, "Team", { "ana@example.com": options.role ?? "contributor" });
  const files = new MemoryFiles();
  let clock = Date.parse("2026-12-08T14:32:00");
  const saved: PairState[] = [];
  const state = newState({ device: "dev1", origin: "https://wiki.test", vault: V, vaultName: "Team", role: options.role ?? "contributor", folder: options.folder ?? "", exclude: options.exclude ?? [] });
  state.started = options.started ?? true;
  const engine = new Engine(state, { remote: api, files, configDir: ".obsidian", now: () => clock, persist: (s) => saved.push(structuredClone(s)) });
  return { wiki, api, install, files, engine, state, saved, tick: (ms = 1000) => (clock += ms) };
}

const sync = (e: Engine) => e.pass({ remote: true });
const history = (wiki: FakeWiki) => wiki.vaults.get(V)!.history;

describe("T3, download: a page the AI saves reaches Obsidian (O2)", () => {
  it("writes new and changed notes byte for byte, and records them as synced", async () => {
    const { wiki, files, engine, state } = await setup();
    const note = `${BOM}---\r\ntags: [x]\r\n---\r\n# Plan\r\nSee [[Other]].\r\n`;
    wiki.put(V, "Plans/Plan Q1 é.md", note);
    let r = await sync(engine);
    expect(r).toMatchObject({ downloaded: 1, uploaded: 0 });
    expect(files.text("Plans/Plan Q1 é.md")).toBe(note);
    expect(state.notes["Plans/Plan Q1 é.md"]!.rev).toBe(wiki.vaults.get(V)!.notes.get("Plans/Plan Q1 é.md")!.rev);
    wiki.put(V, "Plans/Plan Q1 é.md", "v2");
    r = await sync(engine);
    expect(r.downloaded).toBe(1);
    expect(files.text("Plans/Plan Q1 é.md")).toBe("v2");
    // Nothing new: nothing done, nothing uploaded back.
    expect(await sync(engine)).toMatchObject({ downloaded: 0, uploaded: 0 });
    expect(wiki.saves).toHaveLength(0);
  });

  it("reads in several calls when the server sends some notes later", async () => {
    const { wiki, files, engine } = await setup();
    wiki.readLimit = 10;
    for (let i = 0; i < 5; i++) wiki.put(V, `n${i}.md`, "0123456789abc");
    expect((await sync(engine)).downloaded).toBe(5);
    expect(files.text("n4.md")).toBe("0123456789abc");
  });

  it("syncs only the paired folder", async () => {
    const { wiki, files, engine } = await setup({ folder: "Work/Wiki" });
    files.put("Work/Wiki/keep.md", "x");
    files.put("Elsewhere.md", "not synced");
    wiki.put(V, "From AI.md", "y");
    await sync(engine);
    expect(files.text("Work/Wiki/From AI.md")).toBe("y");
    expect(wiki.content(V, "keep.md")).toBe("x");
    expect(wiki.content(V, "Elsewhere.md")).toBeUndefined();
  });
});

describe("T9, first pairing: the dry run (O2)", () => {
  it("counts what would download, upload, match and conflict, and what doesn't sync, changing nothing", async () => {
    const { wiki, files, engine, state, saved } = await setup({ started: false, exclude: ["Journal/**"] });
    wiki.put(V, "Remote only.md", "r");
    wiki.put(V, "Same.md", "same");
    wiki.put(V, "Differs.md", "server");
    files.put("Local only.md", "l");
    files.put("Same.md", "same");
    files.put("Differs.md", "mine");
    files.put("Journal/2026-12-08.md", "private");
    files.put("diagram.png", new Uint8Array([1, 2, 3]));
    files.put("Board.canvas", "{}");
    files.put(".obsidian/app.json", "{}");
    files.put(".obsidian/plugins/x/README.md", "config");
    files.put("index.md", "mine");
    const preview = await engine.preview();
    expect(preview).toEqual({
      download: ["Remote only.md"],
      upload: ["Local only.md"],
      identical: ["Same.md"],
      conflicts: ["Differs.md"],
      notSynced: expect.arrayContaining([
        { path: "Journal/2026-12-08.md", reason: "excluded by your list" },
        { path: "diagram.png", reason: "attachments don't sync" },
        { path: "Board.canvas", reason: "attachments don't sync" },
        { path: "index.md", reason: expect.stringMatching(/made by 10x Wiki/) },
      ]),
      deleteHere: [],
      deleteThere: [],
    });
    expect(preview.notSynced.some((n) => n.path.startsWith(".obsidian"))).toBe(false);
    expect(saved).toHaveLength(0);
    expect(state.notes).toEqual({});
    expect(files.text("Differs.md")).toBe("mine");
    expect(wiki.saves).toHaveLength(0);
    // Sync doesn't run until the person starts it.
    await expect(sync(engine)).rejects.toBeInstanceOf(PausedError);
  });

  it("starting it does what the preview said, and keeps both versions of a conflict", async () => {
    const { wiki, files, engine, state } = await setup({ started: false });
    wiki.put(V, "Remote only.md", "r");
    wiki.put(V, "Same.md", "same");
    wiki.put(V, "Differs.md", "server");
    files.put("Local only.md", "l");
    files.put("Same.md", "same");
    files.put("Differs.md", "mine");
    state.started = true;
    const r = await sync(engine);
    expect(files.text("Remote only.md")).toBe("r");
    expect(wiki.content(V, "Local only.md")).toBe("l");
    expect(files.text("Differs.md")).toBe("server");
    const copy = "Differs (conflict 2026-12-08 1432).md";
    expect(files.text(copy)).toBe("mine");
    expect(wiki.content(V, copy)).toBe("mine");
    expect(r.conflicts).toBe(1);
    expect(Object.keys(state.notes).sort()).toEqual([copy, "Differs.md", "Local only.md", "Remote only.md", "Same.md"]);
    // A second pass has nothing to do.
    const saves = wiki.saves.length;
    expect(await sync(engine)).toMatchObject({ downloaded: 0, uploaded: 0, pending: 0 });
    expect(wiki.saves).toHaveLength(saves);
  });

  it("handles a large first pairing in batches of at most 20 notes", async () => {
    const { wiki, files, engine } = await setup();
    for (let i = 0; i < 450; i++) files.put(`Notes/n${String(i).padStart(3, "0")}.md`, `---\ntitle: ${i}\n---\nBody ${i}\r\n`);
    for (let i = 0; i < 150; i++) wiki.put(V, `AI/a${i}.md`, `ai ${i}`);
    const r = await sync(engine);
    expect(r).toMatchObject({ uploaded: 450, downloaded: 150, pending: 0 });
    expect(wiki.saves.every((s) => s.changes.length <= 20)).toBe(true);
    expect(wiki.saves).toHaveLength(23);
    expect(wiki.content(V, "Notes/n007.md")).toBe("---\ntitle: 7\n---\nBody 7\r\n");
  });
});

describe("T2 and T7, upload and the offline queue (O3)", () => {
  it("uploads an edit as the note's next revision (T2)", async () => {
    const { wiki, files, engine, tick } = await setup();
    wiki.put(V, "Plan.md", "v1");
    await sync(engine);
    tick();
    files.put("Plan.md", "v1 + my edit");
    const r = await engine.pass({ remote: false });
    expect(r.uploaded).toBe(1);
    expect(wiki.content(V, "Plan.md")).toBe("v1 + my edit");
    expect(history(wiki).at(-1)).toMatchObject({ paths: ["Plan.md"], trigger: "obsidian" });
  });

  it("a touched but unchanged file isn't uploaded", async () => {
    const { wiki, files, engine } = await setup();
    wiki.put(V, "Plan.md", "v1");
    await sync(engine);
    files.put("Plan.md", "v1"); // new mtime, same bytes
    expect((await sync(engine)).uploaded).toBe(0);
    expect(wiki.saves).toHaveLength(0);
  });

  it("keeps edits made offline and uploads them on reconnect (T7)", async () => {
    const { wiki, files, engine, install } = await setup();
    wiki.put(V, "A.md", "a");
    await sync(engine);
    install.offline = true;
    files.put("A.md", "edited offline");
    files.put("New.md", "written offline");
    await expect(sync(engine)).rejects.toBeInstanceOf(OfflineError);
    expect(await engine.pendingCount()).toBe(2);
    install.offline = false;
    const r = await sync(engine);
    expect(r).toMatchObject({ uploaded: 2, pending: 0 });
    expect(wiki.content(V, "A.md")).toBe("edited offline");
    expect(wiki.content(V, "New.md")).toBe("written offline");
  });

  it("an edit made offline to a note also changed in 10x Wiki becomes a conflict, nothing lost (T7, 7.5)", async () => {
    const { wiki, files, engine, install } = await setup();
    wiki.put(V, "A.md", "a");
    await sync(engine);
    install.offline = true;
    files.put("A.md", "mine, offline");
    wiki.put(V, "A.md", "theirs");
    await expect(sync(engine)).rejects.toBeInstanceOf(OfflineError);
    install.offline = false;
    await sync(engine);
    expect(files.text("A.md")).toBe("theirs");
    expect(files.text("A (conflict 2026-12-08 1432).md")).toBe("mine, offline");
    expect(wiki.content(V, "A (conflict 2026-12-08 1432).md")).toBe("mine, offline");
  });

  it("an upload-only pass that meets a newer server version resolves it as a conflict", async () => {
    const { wiki, files, engine } = await setup();
    wiki.put(V, "A.md", "a");
    await sync(engine);
    wiki.put(V, "A.md", "theirs");
    files.put("A.md", "mine");
    await engine.pass({ remote: false });
    expect(files.text("A.md")).toBe("theirs");
    expect(wiki.content(V, "A (conflict 2026-12-08 1432).md")).toBe("mine");
  });

  it("batches by size too (1 MB), and skips a note over the server's limit", async () => {
    const { wiki, files, engine, state } = await setup();
    for (let i = 0; i < 6; i++) files.put(`big${i}.md`, "x".repeat(200 * 1024));
    files.put("huge.md", "x".repeat(300 * 1024));
    const r = await sync(engine);
    expect(r.uploaded).toBe(6);
    expect(wiki.saves.map((s) => s.changes.length)).toEqual([5, 1]);
    expect(wiki.content(V, "huge.md")).toBeUndefined();
    expect(state.refused["huge.md"]!.reason).toMatch(/larger than/);
    expect(state.log.some((l) => l.note === "huge.md" && l.problem)).toBe(true);
  });

  it("a note the server refuses is logged once and not sent again until it changes; the rest of the batch saves", async () => {
    const { wiki, files, engine, state } = await setup();
    files.put("ok.md", "fine");
    files.put("hidden.md", `zero${ZWSP}width`);
    files.put("bin.md", new Uint8Array([0xff, 0xfe, 0x00]));
    await sync(engine);
    expect(wiki.content(V, "ok.md")).toBe("fine");
    expect(state.refused["hidden.md"]!.reason).toBe("10x Wiki refused it: holds zero-width characters, which people can't see");
    expect(state.refused["bin.md"]!.reason).toBe("it isn't UTF-8 text");
    const saves = wiki.saves.length;
    await sync(engine);
    expect(wiki.saves).toHaveLength(saves);
    files.put("hidden.md", "fixed");
    await sync(engine);
    expect(wiki.content(V, "hidden.md")).toBe("fixed");
    expect(state.refused["hidden.md"]).toBeUndefined();
  });

  it("maps a decomposed (macOS) file name to the NFC note, and writes back to the same file", async () => {
    const { wiki, files, engine } = await setup();
    const nfd = `Re${String.fromCharCode(0x301)}union.md`;
    files.put(nfd, "local");
    await sync(engine);
    expect(wiki.content(V, "Réunion.md")).toBe("local");
    wiki.put(V, "Réunion.md", "from AI");
    await sync(engine);
    expect(files.text(nfd)).toBe("from AI");
    expect(files.text("Réunion.md")).toBeUndefined();
  });
});

describe("T4, T5, T6, T10: conflicts, renames, deletes and guards (O4)", () => {
  it("the same note edited here and in the web app: a conflict copy, nothing lost (T4)", async () => {
    const { wiki, files, engine, state, tick } = await setup();
    wiki.put(V, "Plan.md", "v1");
    await sync(engine);
    tick();
    files.put("Plan.md", "v1 edited in Obsidian");
    wiki.put(V, "Plan.md", "v1 edited in the web app", "web");
    const r = await sync(engine);
    expect(r.conflicts).toBe(1);
    expect(files.text("Plan.md")).toBe("v1 edited in the web app");
    const copy = "Plan (conflict 2026-12-08 1432).md";
    expect(files.text(copy)).toBe("v1 edited in Obsidian");
    expect(wiki.content(V, copy)).toBe("v1 edited in Obsidian");
    expect(state.conflicts).toEqual([{ copy, note: "Plan.md", at: expect.any(Number) }]);
    expect(state.log.some((l) => l.problem && /Changed here and in 10x Wiki/.test(l.what))).toBe(true);
    // Resolved by deleting the copy: the conflict goes, and the copy is deleted in 10x Wiki too.
    files.delete(copy);
    await sync(engine);
    expect(state.conflicts).toEqual([]);
    expect(wiki.content(V, copy)).toBeUndefined();
  });

  it("the same edit on both sides is no conflict", async () => {
    const { wiki, files, engine, state } = await setup();
    wiki.put(V, "Plan.md", "v1");
    await sync(engine);
    files.put("Plan.md", "same");
    wiki.put(V, "Plan.md", "same");
    await sync(engine);
    expect(state.conflicts).toEqual([]);
    expect([...files.files.keys()]).toEqual(["Plan.md"]);
  });

  it("a second conflict on the same minute gets its own copy", async () => {
    const { wiki, files, engine } = await setup();
    wiki.put(V, "Plan.md", "v1");
    await sync(engine);
    files.put("Plan.md", "mine 1");
    wiki.put(V, "Plan.md", "theirs 1");
    await sync(engine);
    files.put("Plan.md", "mine 2");
    wiki.put(V, "Plan.md", "theirs 2");
    await sync(engine);
    expect(files.text("Plan (conflict 2026-12-08 1432 2).md")).toBe("mine 2");
  });

  it("a rename is one change in 10x Wiki, which one undo would reverse (T5)", async () => {
    const { wiki, files, engine, state } = await setup();
    wiki.put(V, "Old name.md", "body");
    await sync(engine);
    files.move("Old name.md", "Folder/New name.md");
    state.renames["Folder/New name.md"] = "Old name.md"; // main.ts records Obsidian's rename event
    const before = history(wiki).length;
    const r = await sync(engine);
    expect(r.uploaded).toBe(1);
    expect(history(wiki)).toHaveLength(before + 1);
    expect(history(wiki).at(-1)!.paths).toEqual(["Old name.md", "Folder/New name.md"]);
    expect(wiki.content(V, "Folder/New name.md")).toBe("body");
    expect(wiki.content(V, "Old name.md")).toBeUndefined();
    expect(wiki.saves.at(-1)!.changes).toEqual([{ path: "Folder/New name.md", from: "Old name.md", base_revision: expect.any(String) }]);
    expect(state.notes["Old name.md"]).toBeUndefined();
    expect(state.renames).toEqual({});
  });

  it("a rename with an edit sends the new content in the same change", async () => {
    const { wiki, files, engine, state } = await setup();
    wiki.put(V, "A.md", "body");
    await sync(engine);
    files.move("A.md", "B.md");
    files.put("B.md", "body, edited");
    state.renames["B.md"] = "A.md";
    await sync(engine);
    expect(wiki.saves.at(-1)!.changes).toEqual([{ path: "B.md", from: "A.md", content: "body, edited", base_revision: expect.any(String) }]);
  });

  it("a rename of a note changed in 10x Wiki since: the new name uploads, the old note comes back; nothing lost", async () => {
    const { wiki, files, engine, state } = await setup();
    wiki.put(V, "A.md", "body");
    await sync(engine);
    files.move("A.md", "B.md");
    state.renames["B.md"] = "A.md";
    wiki.put(V, "A.md", "changed by AI");
    await sync(engine);
    await sync(engine);
    expect(files.text("A.md")).toBe("changed by AI");
    expect(wiki.content(V, "B.md")).toBe("body");
  });

  it("a few deletions sync both ways without asking", async () => {
    const { wiki, files, engine } = await setup();
    for (const n of ["a", "b", "c", "d"]) wiki.put(V, `${n}.md`, n);
    await sync(engine);
    files.delete("a.md");
    files.delete("b.md");
    wiki.remove(V, "c.md");
    const r = await sync(engine);
    expect(r).toMatchObject({ deletedThere: 2, deletedHere: 1 });
    expect(wiki.content(V, "a.md")).toBeUndefined();
    expect(files.text("c.md")).toBeUndefined();
    expect(files.text(".trash/c.md")).toBe("c"); // Obsidian's trash, never a hard delete (P6)
  });

  it(`deleting more than ${DELETE_GUARD} notes here pauses and asks; yes deletes them in 10x Wiki (T6)`, async () => {
    const { wiki, files, engine, state } = await setup();
    for (let i = 0; i < 20; i++) wiki.put(V, `n${i}.md`, `${i}`);
    await sync(engine);
    for (let i = 0; i < 20; i++) files.delete(`n${i}.md`);
    await expect(sync(engine)).rejects.toThrow(/Waiting for you: 20 notes were deleted here/);
    expect(state.held).toEqual({ kind: "local", notes: expect.arrayContaining(["n0.md", "n19.md"]) });
    expect(wiki.content(V, "n0.md")).toBe("0");
    await expect(sync(engine)).rejects.toBeInstanceOf(PausedError);
    engine.answerHeld(true);
    const r = await sync(engine);
    expect(r.deletedThere).toBe(20);
    expect(wiki.vaults.get(V)!.notes.size).toBe(0);
  });

  it("no keeps them in 10x Wiki and downloads them again (T6)", async () => {
    const { wiki, files, engine } = await setup();
    for (let i = 0; i < 12; i++) wiki.put(V, `n${i}.md`, `${i}`);
    await sync(engine);
    for (let i = 0; i < 12; i++) files.delete(`n${i}.md`);
    await expect(sync(engine)).rejects.toBeInstanceOf(PausedError);
    engine.answerHeld(false);
    await sync(engine);
    expect(files.text("n11.md")).toBe("11");
    expect(wiki.vaults.get(V)!.notes.size).toBe(12);
  });

  it("many deletions in 10x Wiki pause too; no keeps them here and uploads them again", async () => {
    const { wiki, files, engine } = await setup();
    for (let i = 0; i < 15; i++) wiki.put(V, `n${i}.md`, `${i}`);
    await sync(engine);
    for (let i = 0; i < 15; i++) wiki.remove(V, `n${i}.md`);
    await expect(sync(engine)).rejects.toThrow(/15 notes were deleted in 10x Wiki/);
    expect(files.text("n3.md")).toBe("3");
    engine.answerHeld(false);
    await sync(engine);
    expect(files.text("n3.md")).toBe("3");
    expect(wiki.content(V, "n3.md")).toBe("3");
  });

  it("yes to deletions in 10x Wiki moves them to Obsidian's trash", async () => {
    const { wiki, files, engine } = await setup();
    for (let i = 0; i < 15; i++) wiki.put(V, `n${i}.md`, `${i}`);
    await sync(engine);
    for (let i = 0; i < 15; i++) wiki.remove(V, `n${i}.md`);
    await expect(sync(engine)).rejects.toBeInstanceOf(PausedError);
    engine.answerHeld(true);
    expect((await sync(engine)).deletedHere).toBe(15);
    expect(files.text(".trash/n3.md")).toBe("3");
  });

  it("deletions spread over passes within a minute count together", async () => {
    const { wiki, files, engine, tick } = await setup();
    for (let i = 0; i < 12; i++) wiki.put(V, `n${i}.md`, `${i}`);
    await sync(engine);
    for (let i = 0; i < 8; i++) files.delete(`n${i}.md`);
    await sync(engine);
    tick(10_000);
    for (let i = 8; i < 12; i++) files.delete(`n${i}.md`);
    await expect(sync(engine)).rejects.toBeInstanceOf(PausedError);
    tick(61_000);
    engine.answerHeld(true);
    await sync(engine);
  });

  it("deleted in 10x Wiki but changed here: kept and uploaded as a new note (7.4)", async () => {
    const { wiki, files, engine } = await setup();
    wiki.put(V, "A.md", "a");
    await sync(engine);
    files.put("A.md", "mine");
    wiki.remove(V, "A.md");
    await sync(engine);
    expect(files.text("A.md")).toBe("mine");
    expect(wiki.content(V, "A.md")).toBe("mine");
  });

  it("deleted here but changed in 10x Wiki: the change comes back", async () => {
    const { wiki, files, engine } = await setup();
    wiki.put(V, "A.md", "a");
    await sync(engine);
    files.delete("A.md");
    wiki.put(V, "A.md", "theirs");
    await sync(engine);
    expect(files.text("A.md")).toBe("theirs");
    expect(wiki.content(V, "A.md")).toBe("theirs");
  });

  it("attachments and .obsidian/ are never uploaded and never deleted (T10)", async () => {
    const { wiki, files, engine } = await setup();
    files.put("diagram.png", new Uint8Array([1, 2, 3]));
    files.put("Folder/report.pdf", new Uint8Array([4]));
    files.put(".obsidian/workspace.json", "{}");
    files.put(".obsidian/snippets/a.md", "x");
    files.put(".trash/old.md", "old");
    files.put("Note.md", "n");
    await sync(engine);
    for (let i = 0; i < 12; i++) wiki.put(V, `x${i}.md`, "x");
    await sync(engine);
    for (let i = 0; i < 12; i++) wiki.remove(V, `x${i}.md`);
    await expect(sync(engine)).rejects.toBeInstanceOf(PausedError);
    engine.answerHeld(true);
    await sync(engine);
    expect([...wiki.vaults.get(V)!.notes.keys()]).toEqual(["Note.md"]);
    for (const p of ["diagram.png", "Folder/report.pdf", ".obsidian/workspace.json", ".obsidian/snippets/a.md", ".trash/old.md"]) expect(files.stat(p), p).not.toBeNull();
  });

  it("counts attachments rather than listing them, so a vault with thousands keeps a small state (O7)", async () => {
    const { files, engine, state } = await setup({ exclude: ["Private/**"] });
    for (let i = 0; i < 5000; i++) files.put(`Attachments/img-${i}.png`, new Uint8Array([0]));
    files.put("Private/diary.md", "p");
    files.put("Note.md", "n");
    await sync(engine);
    // Excluded notes are still listed one by one; attachments are a count, logged once.
    expect(state.reported).toEqual({ "Private/diary.md": "excluded by your list" });
    expect(state.attachments).toBe(5000);
    const said = () => state.log.filter((l) => /attachments/.test(l.what)).map((l) => l.what);
    expect(said()).toEqual(["Not synced: 5000 attachments (files that aren't Markdown notes). They stay on this device."]);
    expect(JSON.stringify(state).length).toBeLessThan(5_000);
    await sync(engine);
    expect(said()).toHaveLength(1);
    files.put("Attachments/one-more.png", new Uint8Array([0]));
    await sync(engine);
    expect(said()).toHaveLength(2);
    expect(parseState(JSON.stringify(state), "dev1")!.attachments).toBe(5001);
  });

  it("never overwrites a file it didn't sync: a local note where a new remote one lands becomes a conflict", async () => {
    const { wiki, files, engine } = await setup();
    await sync(engine);
    wiki.put(V, "Same name.md", "theirs");
    files.put("Same name.md", "mine, never synced");
    await sync(engine);
    expect(files.text("Same name.md")).toBe("theirs");
    expect(files.text("Same name (conflict 2026-12-08 1432).md")).toBe("mine, never synced");
  });

  it("two server notes whose names differ only in capitals: the second isn't written over the first", async () => {
    const { wiki, files, engine, state } = await setup();
    wiki.put(V, "Plan.md", "one");
    wiki.put(V, "plan.md", "two");
    await sync(engine);
    expect(files.text("Plan.md")).toBe("one");
    expect(state.log.some((l) => l.note === "plan.md" && /capitals/.test(l.what))).toBe(true);
  });

  it("pauses when the paired folder is gone, rather than deleting everything", async () => {
    const { wiki, files, engine } = await setup({ folder: "Wiki" });
    files.put("Wiki/a.md", "a");
    await sync(engine);
    files.delete("Wiki/a.md");
    files.folders.delete("Wiki");
    await expect(sync(engine)).rejects.toThrow(/isn't in this vault any more/);
    expect(wiki.content(V, "a.md")).toBe("a");
  });
});

describe("T8 and T11: read only, and rebuilding state (O5)", () => {
  it("a viewer downloads; local edits stay local with a warning; a local delete comes back (T8)", async () => {
    const { wiki, files, engine, state } = await setup({ role: "viewer" });
    wiki.put(V, "A.md", "a");
    wiki.put(V, "B.md", "b");
    await sync(engine);
    expect(files.text("A.md")).toBe("a");
    files.put("A.md", "my edit");
    files.put("Mine.md", "mine");
    files.delete("B.md");
    const r = await sync(engine);
    expect(wiki.saves).toHaveLength(0);
    expect(r.pending).toBe(0);
    expect(state.refused["A.md"]!.reason).toMatch(/you can only read this vault/);
    expect(state.refused["Mine.md"]).toBeDefined();
    await sync(engine);
    expect(files.text("B.md")).toBe("b");
    expect(files.text("A.md")).toBe("my edit");
    // The warning is logged once.
    await sync(engine);
    expect(state.log.filter((l) => l.note === "A.md" && /only read/.test(l.what))).toHaveLength(1);
  });

  it("a viewer's edit to a note changed in 10x Wiki: the server's version is kept, the edit stays in a local copy", async () => {
    const { wiki, files, engine } = await setup({ role: "viewer" });
    wiki.put(V, "A.md", "a");
    await sync(engine);
    files.put("A.md", "my edit");
    wiki.put(V, "A.md", "theirs");
    await sync(engine);
    expect(files.text("A.md")).toBe("theirs");
    expect(files.text("A (conflict 2026-12-08 1432).md")).toBe("my edit");
    expect(wiki.saves).toHaveLength(0);
  });

  it("a contributor made viewer: the refused save switches to read only", async () => {
    const { wiki, files, engine, state } = await setup();
    wiki.put(V, "A.md", "a");
    await sync(engine);
    wiki.vaults.get(V)!.roles.set("ana@example.com", "viewer");
    files.put("A.md", "edit");
    await sync(engine);
    expect(state.role).toBe("viewer");
    expect(wiki.content(V, "A.md")).toBe("a");
  });

  it("a corrupt state file reads as none; rebuilding finds what is already in sync, losing and duplicating nothing (T11)", async () => {
    const { wiki, files, engine, state, saved, api } = await setup();
    wiki.put(V, "A.md", "a");
    files.put("B.md", "b");
    files.put("C.md", "c");
    wiki.put(V, "D.md", "d");
    await sync(engine);
    files.put("C.md", "c edited");
    const good = JSON.stringify(saved.at(-1));
    for (const corrupt of [good.slice(0, good.length / 2), "", "null", '{"v":1}', good.replace('"device":"dev1"', '"device":"other"')]) {
      expect(parseState(corrupt, "dev1"), corrupt.slice(0, 20)).toBeNull();
    }
    // A record with broken note entries keeps the rest.
    const partly = parseState(good.replace(/"hash":"[0-9a-f]{64}"/, '"hash":"x"'), "dev1")!;
    expect(Object.keys(partly.notes)).toHaveLength(3);
    // Rebuild: the pairing kept, the per-note record gone; first-pairing rules (7.6).
    const rebuilt = { ...structuredClone(state), cursor: null, notes: {} };
    const again = new Engine(rebuilt, { remote: api, files, configDir: ".obsidian", now: () => Date.parse("2026-12-08T14:32:00"), persist: () => {} });
    const r = await again.pass({ remote: true });
    expect(r).toMatchObject({ downloaded: 0, conflicts: 1 }); // C.md was edited after the last sync
    expect(Object.keys(rebuilt.notes).sort()).toEqual(["A.md", "B.md", "C (conflict 2026-12-08 1432).md", "C.md", "D.md"].sort());
    expect([...wiki.vaults.get(V)!.notes.keys()].sort()).toEqual(["A.md", "B.md", "C (conflict 2026-12-08 1432).md", "C.md", "D.md"].sort());
    expect(files.list().filter((f) => !f.path.startsWith(".trash")).length).toBe(5);
  });

  it("a state from before a rebuild with no edits since: nothing changes at all", async () => {
    const { wiki, files, engine, state, api } = await setup();
    wiki.put(V, "A.md", "a");
    files.put("B.md", "b");
    await sync(engine);
    const saves = wiki.saves.length;
    const rebuilt = { ...structuredClone(state), cursor: null, notes: {} };
    const r = await new Engine(rebuilt, { remote: api, files, configDir: ".obsidian", persist: () => {} }).pass({ remote: true });
    expect(r).toMatchObject({ downloaded: 0, uploaded: 0, conflicts: 0 });
    expect(wiki.saves).toHaveLength(saves);
  });

  it("the log keeps the last 200 events", async () => {
    const { files, engine, state } = await setup();
    for (let i = 0; i < 230; i++) files.put(`n${i}.md`, `${i}`);
    await sync(engine);
    expect(state.log).toHaveLength(200);
    expect(state.log.at(-1)!.what).toMatch(/Uploaded/);
  });
});
