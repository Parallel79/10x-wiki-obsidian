/**
 * The plugin's dialogs: the first-pairing preview (7.6), held deletions
 * (7.7), the sync log and the conflict list (4). Note paths and server
 * messages are untrusted text: set as text, never as HTML (9).
 */
import { type App, Modal, Setting } from "obsidian";
import type { Preview } from "./engine";
import type { ConflictCopy, LogEntry } from "./state";

/** More than this to upload or download asks again before starting (7.6). */
export const BIG_PAIRING = 500;
const LIST_MAX = 300;

function list(parent: HTMLElement, title: string, items: readonly string[], open = false): void {
  if (items.length === 0) return;
  const details = parent.createEl("details", { cls: "tenx-list" });
  if (open) details.setAttr("open", "");
  details.createEl("summary", { text: `${title}: ${items.length}` });
  const ul = details.createEl("ul");
  for (const item of items.slice(0, LIST_MAX)) ul.createEl("li", { text: item });
  if (items.length > LIST_MAX) ul.createEl("li", { text: `and ${items.length - LIST_MAX} more`, cls: "tenx-muted" });
}

export class PreviewModal extends Modal {
  private confirmed = false;

  constructor(
    app: App,
    private readonly where: { folder: string; vault: string; readOnly: boolean },
    private readonly preview: Preview,
    private readonly start: () => Promise<void>,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl, preview: p, where } = this;
    contentEl.empty();
    this.setTitle("Before sync starts");
    contentEl.createEl("p", { text: `${where.folder === "" ? "This whole vault" : `The folder "${where.folder}"`} and the 10x Wiki vault "${where.vault}". Nothing has changed yet.` });
    if (where.readOnly) contentEl.createEl("p", { text: "You can only read this vault: notes download, and changes made here stay on this device.", cls: "tenx-muted" });
    const total = p.download.length + p.upload.length + p.identical.length + p.conflicts.length + p.notSynced.length;
    if (total === 0) contentEl.createEl("p", { text: "Both sides are empty. New notes sync from now on." });
    list(contentEl, "To download from 10x Wiki", p.download);
    list(contentEl, "To upload to 10x Wiki", p.upload);
    list(contentEl, "Already the same on both sides", p.identical);
    if (p.conflicts.length) {
      list(contentEl, "Different on both sides", p.conflicts, true);
      contentEl.createEl("p", { text: "For these, 10x Wiki's version is kept at the note's name and yours is kept beside it as a conflict copy. Nothing is lost.", cls: "tenx-muted" });
    }
    list(
      contentEl,
      "Not synced",
      p.notSynced.map((n) => `${n.path}: ${n.reason}`),
    );
    list(contentEl, "To move to Obsidian's trash", p.deleteHere, true);
    list(contentEl, "To delete in 10x Wiki", p.deleteThere, true);

    const big = p.download.length > BIG_PAIRING || p.upload.length > BIG_PAIRING;
    const buttons = new Setting(contentEl);
    if (big && this.confirmed) {
      buttons.setDesc(`That's a lot of notes: ${p.upload.length} to upload and ${p.download.length} to download. It can take a while; you can keep working. Start?`);
    }
    buttons.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
    buttons.addButton((b) =>
      b
        .setButtonText(big && this.confirmed ? "Yes, start sync" : "Start sync")
        .setCta()
        .onClick(async () => {
          if (big && !this.confirmed) {
            this.confirmed = true;
            this.render();
            return;
          }
          b.setDisabled(true);
          this.close();
          await this.start();
        }),
    );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class HeldModal extends Modal {
  constructor(
    app: App,
    private readonly held: { kind: "local" | "remote"; notes: readonly string[] },
    private readonly answer: (remove: boolean) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl, held } = this;
    const n = held.notes.length;
    this.setTitle(held.kind === "local" ? `Delete these ${n} notes in 10x Wiki too?` : `${n} notes were deleted in 10x Wiki. Delete them here too?`);
    contentEl.createEl("p", {
      text:
        held.kind === "local"
          ? "They were deleted on this device within a minute. Sync is paused until you answer."
          : "Sync is paused until you answer. Yes moves them to Obsidian's trash; no uploads them to 10x Wiki again.",
    });
    list(contentEl, "Notes", held.notes, true);
    new Setting(contentEl)
      .addButton((b) =>
        b.setButtonText(held.kind === "local" ? "No, keep them in 10x Wiki" : "No, keep them here").onClick(() => {
          this.close();
          this.answer(false);
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(held.kind === "local" ? "Yes, delete them in 10x Wiki" : "Yes, move them to the trash")
          .setWarning()
          .onClick(() => {
            this.close();
            this.answer(true);
          }),
      );
    if (held.kind === "local") contentEl.createEl("p", { text: "No downloads them to this device again. Deleted notes can also be restored from the vault's history in the web app.", cls: "tenx-muted" });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class LogModal extends Modal {
  constructor(
    app: App,
    private readonly title: string,
    private readonly entries: readonly LogEntry[],
    private readonly actions: { label: string; run: () => void }[],
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    this.setTitle("10x Wiki sync log");
    contentEl.createEl("p", { text: this.title, cls: "tenx-muted" });
    if (this.actions.length) {
      const row = new Setting(contentEl);
      for (const a of this.actions)
        row.addButton((b) =>
          b.setButtonText(a.label).onClick(() => {
            this.close();
            a.run();
          }),
        );
    }
    if (this.entries.length === 0) {
      contentEl.createEl("p", { text: "Nothing yet." });
      return;
    }
    const ul = contentEl.createEl("ul", { cls: "tenx-log" });
    for (const e of [...this.entries].reverse()) {
      const li = ul.createEl("li", { cls: e.problem ? "is-problem" : "" });
      li.createSpan({ text: new Date(e.t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }), cls: "tenx-time" });
      if (e.note) li.createSpan({ text: e.note, cls: "tenx-path" });
      li.createSpan({ text: e.what });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class ConflictsModal extends Modal {
  constructor(
    app: App,
    private readonly conflicts: readonly ConflictCopy[],
    private readonly pick: (c: ConflictCopy) => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl } = this;
    this.setTitle("Conflicts");
    if (this.conflicts.length === 0) {
      contentEl.createEl("p", { text: "No conflicts." });
      return;
    }
    contentEl.createEl("p", {
      text: "Each of these notes changed here and in 10x Wiki before they synced. The note holds 10x Wiki's version; the conflict copy holds yours. Keep what you want in the note, then delete the copy: the conflict ends.",
    });
    for (const c of this.conflicts) {
      new Setting(contentEl)
        .setName(c.note)
        .setDesc(`Your version: ${c.copy}`)
        .addButton((b) =>
          b.setButtonText("Open both").onClick(() => {
            this.close();
            this.pick(c);
          }),
        );
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

export class ConfirmModal extends Modal {
  constructor(
    app: App,
    private readonly text: { title: string; body: string; yes: string },
    private readonly yes: () => void,
  ) {
    super(app);
  }

  override onOpen(): void {
    this.setTitle(this.text.title);
    this.contentEl.createEl("p", { text: this.text.body });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(this.text.yes)
          .setWarning()
          .onClick(() => {
            this.close();
            this.yes();
          }),
      );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
