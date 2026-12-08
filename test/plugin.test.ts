/**
 * The plugin as Obsidian runs it (main.ts, with obsidian.ts standing in for
 * Obsidian), against a fake 10x Wiki: sign-in, the pairing preview, vault
 * events, renames, the dialogs, state on disk and its rebuild, unpairing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TenxWikiSync from "../src/main";
import { FakeInstall, ORIGIN } from "../src/fake-install";
import { FakeWiki } from "../src/fake-wiki";
import { http, makeApp, type Modal, TFile, ui } from "./obsidian";

const V = "artifacts:team";
const TEAM = { id: V, name: "Team", description: "", personal: false, role: "contributor" as const };
const DIR = ".obsidian/plugins/10x-wiki-sync";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(new Date("2026-12-08T14:32:00"));
  const g = globalThis as any;
  g.window = g;
  g.open = (url: string) => ui.opened.push(url);
  g.document = { hasFocus: () => true, visibilityState: "visible" };
  ui.notices.length = 0;
  ui.modals.length = 0;
  ui.opened.length = 0;
});
afterEach(() => vi.useRealTimers());

async function start(app = makeApp(), data: unknown = { install: ORIGIN }, world?: { install: FakeInstall; wiki: FakeWiki }) {
  const install = world?.install ?? new FakeInstall();
  const wiki = world?.wiki ?? new FakeWiki();
  if (!world) {
    install.sync = (r, who) => wiki.handle(r, who);
    wiki.addVault(V, "Team", { "ana@example.com": "contributor" });
  }
  http.handler = install.http;
  const plugin = new TenxWikiSync(app as any, { id: "10x-wiki-sync", dir: DIR } as any) as any;
  plugin.data = data;
  await plugin.onload();
  await app.layoutReady();
  await plugin.runner.idle();
  /** Lets time pass, then waits for any pass it started. */
  const wait = async (ms = 0) => {
    await vi.advanceTimersByTimeAsync(ms);
    await plugin.runner.idle();
    // A pass asked for from inside a timer runs on the next tick.
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(1);
      await plugin.runner.idle();
    }
  };
  return { app, plugin, install, wiki, wait, vault: app.vault };
}

async function signIn(t: Awaited<ReturnType<typeof start>>) {
  await t.plugin.signIn();
  const { code, state } = t.install.approve(ui.opened.pop()!, "ana@example.com");
  await t.plugin.finishSignIn({ action: "10x-wiki-auth", code, state });
  await t.wait();
}

async function paired(setup: (t: Awaited<ReturnType<typeof start>>) => void = (t) => t.vault.write("Wiki/Welcome.md", "hi")) {
  const t = await start();
  await signIn(t);
  setup(t);
  await t.plugin.previewPairing(TEAM, "Wiki", ["Private/**"]);
  await (ui.modals.at(-1) as Modal & { press(s: string): Promise<void> }).press("Start sync");
  await t.wait();
  return t;
}

const lastModal = () => ui.modals.at(-1) as Modal & { press(s: string): Promise<void>; title: string; contentEl: any };

describe("pairing (4, Pair; 7.6)", () => {
  it("the preview shows what would happen and changes nothing; Start sync does it", async () => {
    const t = await start();
    await signIn(t);
    expect(t.plugin.statusEl.text).toBe("10x Wiki: connected");
    t.vault.write("Wiki/Local.md", "l");
    t.vault.write("Wiki/Same.md", "same");
    t.vault.write("Wiki/diagram.png", new Uint8Array([1, 2]));
    t.vault.write("Wiki/Private/diary.md", "mine");
    t.vault.write("Outside.md", "not in the folder");
    t.wiki.put(V, "Remote.md", "r");
    t.wiki.put(V, "Same.md", "same");
    await t.plugin.previewPairing(TEAM, "Wiki", ["Private/**"]);
    const preview = lastModal();
    const text = preview.contentEl.allText();
    expect(text).toContain("To download from 10x Wiki: 1");
    expect(text).toContain("To upload to 10x Wiki: 1");
    expect(text).toContain("Already the same on both sides: 1");
    expect(text).toContain("Not synced: 2");
    expect(text).toContain("Private/diary.md: excluded by your list");
    expect(text).not.toContain("Outside.md");
    expect(t.wiki.saves).toHaveLength(0);
    expect(t.vault.text("Wiki/Remote.md")).toBeUndefined();
    expect(t.vault.adapter.files.size).toBe(0);

    await preview.press("Start sync");
    await t.wait();
    expect(t.vault.text("Wiki/Remote.md")).toBe("r");
    expect(t.wiki.content(V, "Local.md")).toBe("l");
    expect(t.wiki.content(V, "Private/diary.md")).toBeUndefined();
    expect(t.wiki.content(V, "diagram.png")).toBeUndefined();
    expect(t.plugin.statusEl.text).toBe("10x Wiki: synced");
    const key = Object.keys(t.plugin.data.pairings)[0];
    expect(t.plugin.data.pairings[key]).toEqual({ origin: ORIGIN, vault: V, vaultName: "Team", role: "contributor", folder: "Wiki", exclude: ["Private/**"] });
    expect([...t.vault.adapter.files.keys()]).toContain(`${DIR}/sync-${key}.json`);
    // No token in data.json or the state file.
    const stored = JSON.stringify(t.plugin.data) + [...t.vault.adapter.files.values()].join("");
    expect(stored).not.toMatch(/access\d|refresh\d/);
  });

  it("a folder that isn't there is refused before anything runs", async () => {
    const t = await start();
    await signIn(t);
    await t.plugin.previewPairing(TEAM, "Nope", []);
    expect(ui.notices.at(-1)).toMatch(/There's no folder "Nope"/);
    expect(ui.modals).toHaveLength(0);
  });
});

describe("everyday sync through Obsidian's events", () => {
  it("an edit uploads about 5 seconds later (T2)", async () => {
    const t = await paired((t) => t.vault.write("Wiki/Plan.md", "v1"));
    t.vault.write("Wiki/Plan.md", "v2");
    await t.wait(4_000);
    expect(t.wiki.content(V, "Plan.md")).toBe("v1");
    await t.wait(1_000);
    expect(t.wiki.content(V, "Plan.md")).toBe("v2");
  });

  it("a page the AI saves arrives within a minute while Obsidian is in front (T3)", async () => {
    const t = await paired();
    t.wiki.put(V, "From AI.md", "---\ntags: [x]\n---\nSee [[Plan]].\n");
    await t.wait(60_000);
    expect(t.vault.text("Wiki/From AI.md")).toBe("---\ntags: [x]\n---\nSee [[Plan]].\n");
  });

  it("a rename is one change in 10x Wiki (T5), and so is each note in a renamed folder", async () => {
    const t = await paired((t) => {
      t.vault.write("Wiki/Old.md", "body");
      t.vault.write("Wiki/Projects/A.md", "a");
      t.vault.write("Wiki/Projects/B.md", "b");
    });
    const history = () => t.wiki.vaults.get(V)!.history;
    const before = history().length;
    t.vault.rename("Wiki/Old.md", "Wiki/Archive/New.md");
    await t.wait(5_000);
    expect(history()).toHaveLength(before + 1);
    expect(history().at(-1)!.paths).toEqual(["Old.md", "Archive/New.md"]);
    t.vault.rename("Wiki/Projects", "Wiki/Done");
    await t.wait(5_000);
    expect(t.wiki.saves.at(-1)!.changes).toEqual([
      { path: "Done/A.md", from: "Projects/A.md", base_revision: expect.any(String) },
      { path: "Done/B.md", from: "Projects/B.md", base_revision: expect.any(String) },
    ]);
    expect([...t.wiki.vaults.get(V)!.notes.keys()].sort()).toEqual(["Archive/New.md", "Done/A.md", "Done/B.md"]);
  });

  it("a note moved out of the folder is deleted in 10x Wiki; one moved in is uploaded", async () => {
    const t = await paired((t) => t.vault.write("Wiki/A.md", "a"));
    t.vault.rename("Wiki/A.md", "Elsewhere/A.md");
    t.vault.write("Elsewhere/B.md", "b");
    t.vault.rename("Elsewhere/B.md", "Wiki/B.md");
    await t.wait(5_000);
    expect([...t.wiki.vaults.get(V)!.notes.keys()]).toEqual(["B.md"]);
  });

  it("a note deleted in 10x Wiki goes to Obsidian's trash, not the system's (P6)", async () => {
    const t = await paired((t) => t.vault.write("Wiki/A.md", "a"));
    t.wiki.remove(V, "A.md");
    await t.wait(60_000);
    expect(t.vault.text("Wiki/A.md")).toBeUndefined();
    expect(t.vault.hidden.get(".trash/A.md")).toBeDefined();
  });

  it("offline edits wait, the status says how many, and they upload on reconnect (T7)", async () => {
    const t = await paired((t) => t.vault.write("Wiki/A.md", "a"));
    t.install.offline = true;
    t.vault.write("Wiki/A.md", "offline 1");
    t.vault.write("Wiki/B.md", "offline 2");
    await t.wait(5_000);
    expect(t.plugin.statusEl.text).toBe("10x Wiki: offline (2 queued)");
    t.install.offline = false;
    await t.wait(5_000);
    expect(t.wiki.content(V, "A.md")).toBe("offline 1");
    expect(t.wiki.content(V, "B.md")).toBe("offline 2");
    expect(t.plugin.statusEl.text).toBe("10x Wiki: synced");
  });

  it("a conflict shows in the status bar and the conflict list opens both versions (T4)", async () => {
    const t = await paired((t) => t.vault.write("Wiki/Plan.md", "v1"));
    t.install.offline = true;
    t.vault.write("Wiki/Plan.md", "mine");
    await t.wait(5_000);
    t.wiki.put(V, "Plan.md", "theirs", "web");
    t.install.offline = false;
    await t.wait(5_000);
    expect(t.plugin.statusEl.text).toBe("10x Wiki: 1 conflict");
    expect(t.vault.text("Wiki/Plan.md")).toBe("theirs");
    expect(t.vault.text("Wiki/Plan (conflict 2026-12-08 1432).md")).toBe("mine");
    t.plugin.commands.get("show-conflicts").callback();
    expect(lastModal().title).toBe("Conflicts");
    expect(lastModal().contentEl.allText()).toContain("Your version: Plan (conflict 2026-12-08 1432).md");
  });

  it("deleting 20 notes pauses and asks; the answer is applied (T6)", async () => {
    const t = await paired((t) => {
      for (let i = 0; i < 20; i++) t.vault.write(`Wiki/n${i}.md`, `${i}`);
    });
    for (let i = 0; i < 20; i++) t.vault.remove(`Wiki/n${i}.md`);
    await t.wait(5_000);
    expect(t.plugin.statusEl.text).toBe("10x Wiki: waiting for you");
    expect(lastModal().title).toBe("Delete these 20 notes in 10x Wiki too?");
    expect(t.wiki.vaults.get(V)!.notes.size).toBe(20);
    // Passes don't run while it waits.
    await t.wait(120_000);
    expect(t.wiki.vaults.get(V)!.notes.size).toBe(20);
    await lastModal().press("Yes, delete them in 10x Wiki");
    await t.wait();
    expect(t.wiki.vaults.get(V)!.notes.size).toBe(0);
    expect(t.plugin.statusEl.text).toBe("10x Wiki: synced");
  });

  it("Open in 10x Wiki opens the current note in the web app", async () => {
    const t = await paired((t) => t.vault.write("Wiki/Q1 Plan.md", "x"));
    const cmd = t.plugin.commands.get("open-in-web");
    expect(cmd.checkCallback(true)).toBe(false);
    t.app.workspace.getActiveFile = () => t.vault.getAbstractFileByPath("Wiki/Q1 Plan.md") as TFile;
    expect(cmd.checkCallback(true)).toBe(true);
    cmd.checkCallback(false);
    expect(ui.opened.at(-1)).toBe(`${ORIGIN}/b/artifacts%3Ateam/memory/Q1%20Plan.md`);
  });
});

describe("state on disk (T11), sign-out and unpair", () => {
  it("restarting with an unreadable state rebuilds it from the pairing: nothing lost, nothing doubled", async () => {
    const t = await paired((t) => {
      t.vault.write("Wiki/A.md", "a");
      t.wiki.put(V, "B.md", "b");
    });
    t.plugin.onunload();
    for (const p of [...t.vault.adapter.files.keys()]) t.vault.adapter.files.set(p, "{garbage");
    const again = await start(t.app, t.plugin.data, { install: t.install, wiki: t.wiki });
    await again.wait();
    expect(ui.notices.some((n) => /couldn't read its records/.test(n))).toBe(true);
    expect(t.vault.getFiles().map((f) => f.path).sort()).toEqual(["Wiki/A.md", "Wiki/B.md"]);
    expect([...t.wiki.vaults.get(V)!.notes.keys()].sort()).toEqual(["A.md", "B.md"]);
    expect(again.plugin.statusEl.text).toBe("10x Wiki: synced");
    expect(again.plugin.pairState.notes).toHaveProperty("A.md");
  });

  it("another device's copy of .obsidian/ (same data.json, its own secret storage) doesn't sync as this one", async () => {
    const t = await paired((t) => t.vault.write("Wiki/A.md", "a"));
    const otherDevice = makeApp();
    for (const [p, v] of t.vault.adapter.files) otherDevice.vault.adapter.files.set(p, v);
    const other = await start(otherDevice, t.plugin.data, { install: t.install, wiki: t.wiki });
    expect(other.plugin.pairState).toBeNull();
    expect(other.plugin.statusEl.text).toBe("10x Wiki: not signed in");
  });

  it("signing in as an account that can only read the paired vault switches to read only before any upload (T8)", async () => {
    const t = await paired((t) => t.vault.write("Wiki/A.md", "a"));
    t.wiki.vaults.get(V)!.roles.set("bo@example.com", "viewer");
    await t.plugin.signOut();
    await t.plugin.signIn();
    const { code, state } = t.install.approve(ui.opened.pop()!, "bo@example.com");
    t.vault.write("Wiki/A.md", "edited by a viewer");
    const saves = t.wiki.saves.length;
    await t.plugin.finishSignIn({ action: "10x-wiki-auth", code, state });
    await t.wait(5_000);
    expect(t.plugin.pairState.role).toBe("viewer");
    expect(t.wiki.saves).toHaveLength(saves);
    expect(t.plugin.statusEl.text).toBe("10x Wiki: synced (read only)");
  });

  it("sign out stops sync; the notes stay", async () => {
    const t = await paired((t) => t.vault.write("Wiki/A.md", "a"));
    await t.plugin.signOut();
    t.vault.write("Wiki/A.md", "after sign-out");
    await t.wait(60_000);
    expect(t.wiki.content(V, "A.md")).toBe("a");
    expect(t.vault.text("Wiki/A.md")).toBe("after sign-out");
    expect(t.plugin.statusEl.text).toBe("10x Wiki: not signed in");
  });

  it("unpair forgets the state and keeps every note", async () => {
    const t = await paired((t) => t.vault.write("Wiki/A.md", "a"));
    t.plugin.confirmUnpair();
    await lastModal().press("Unpair");
    await t.wait();
    expect(t.vault.adapter.files.size).toBe(0);
    expect(t.plugin.data.pairings).toEqual({});
    expect(t.vault.text("Wiki/A.md")).toBe("a");
    expect(t.wiki.content(V, "A.md")).toBe("a");
    expect(t.plugin.statusEl.text).toBe("10x Wiki: connected");
  });
});
