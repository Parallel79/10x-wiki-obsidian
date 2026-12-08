/**
 * Settings → 10x Wiki Sync: the install's address, this device's name, the
 * account, and the pairing (plugin spec 4: Connect, Pair, Disconnect). Built
 * with Obsidian's Setting API; no HTML from anywhere else.
 */
import { type App, PluginSettingTab, Setting } from "obsidian";
import type { RemoteVault } from "./api";
import type TenxWikiSync from "./main";
import { clientName } from "./install";
import { cleanFolder } from "./paths";
import { statusView } from "./status";

const ROLE: Record<RemoteVault["role"], string> = { viewer: "can read", contributor: "can edit", admin: "admin" };

export class SyncSettingTab extends PluginSettingTab {
  /** The vaults this account can open, once loaded; a message if loading failed. */
  private vaults: RemoteVault[] | string | null = null;
  private loading = false;
  private draft = { vault: "", folder: "", exclude: "" };
  private previewing = false;

  constructor(
    app: App,
    private readonly plugin: TenxWikiSync,
  ) {
    super(app, plugin);
  }

  /** Redraws when the sign-in or sync changes, if the tab is open. */
  refresh(): void {
    if (this.containerEl.isShown()) this.display();
  }

  /** Forgets the loaded vault list (signed out, or another account). */
  reset(): void {
    this.vaults = null;
  }

  override display(): void {
    const { containerEl, plugin } = this;
    containerEl.empty();
    const session = plugin.session.current();

    new Setting(containerEl)
      .setName("Your 10x Wiki's address")
      .setDesc(session ? `Signed in to ${session.origin}. Sign out to use another 10x Wiki.` : "For example, https://10x-wiki.example.workers.dev. Copy it from your browser when you have the web app open.")
      .addText((text) =>
        text
          .setPlaceholder("https://…")
          .setValue(plugin.settings.install)
          .setDisabled(session !== null)
          .onChange(async (value) => {
            plugin.settings.install = value;
            await plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("This device's name")
      .setDesc(`Your 10x Wiki lists this device as "${clientName(plugin.deviceName)}" under Connected apps. A new name takes effect the next time you sign in.`)
      .addText((text) =>
        text
          .setPlaceholder(plugin.defaultDeviceName)
          .setValue(plugin.settings.deviceName)
          .onChange(async (value) => {
            plugin.settings.deviceName = value;
            await plugin.saveSettings();
          }),
      );

    const view = statusView(plugin.status);
    const account = new Setting(containerEl).setName("Account");
    const email = plugin.session.current()?.email ?? null;
    if (session) {
      account.setDesc(plugin.status.kind === "ended" || plugin.status.kind === "error" || plugin.status.kind === "offline" ? view.title : `Signed in as ${email ?? "…"}.`);
      account.addButton((b) => b.setButtonText("Check").onClick(() => void plugin.check(true)));
      account.addButton((b) =>
        b
          .setButtonText("Sign out")
          .setWarning()
          .onClick(() => void plugin.signOut()),
      );
    } else {
      account.setDesc(plugin.status.kind === "signing_in" || plugin.status.kind === "ended" || plugin.status.kind === "error" || plugin.status.kind === "offline" ? view.title : "Not signed in. Signing in opens your browser; you sign in there with your email, and it hands you back to Obsidian.");
      account.addButton((b) =>
        b
          .setButtonText(plugin.status.kind === "signing_in" ? "Start again" : "Sign in")
          .setCta()
          .onClick(() => void plugin.signIn()),
      );
    }

    const pair = plugin.pairState;
    if (pair) this.paired(containerEl);
    else if (session) this.pairing(containerEl);
  }

  /** Sync is set up: what is paired with what, and the controls. */
  private paired(el: HTMLElement): void {
    const { plugin } = this;
    const s = plugin.pairState!;
    new Setting(el).setName("Sync").setHeading();
    new Setting(el)
      .setName(s.folder === "" ? "This whole vault" : `Folder: ${s.folder}`)
      .setDesc(`Syncs with the 10x Wiki vault "${s.vaultName}" (you ${ROLE[s.role]}). ${statusView(plugin.status).title}`)
      .addButton((b) => b.setButtonText("Sync now").onClick(() => void plugin.syncNow()))
      .addButton((b) => b.setButtonText("Log").onClick(() => plugin.showLog()));
    if (s.conflicts.length) {
      new Setting(el)
        .setName(`Conflicts: ${s.conflicts.length}`)
        .setDesc("Notes changed here and in 10x Wiki. Both versions are kept.")
        .addButton((b) => b.setButtonText("Show").onClick(() => plugin.showConflicts()));
    }
    new Setting(el)
      .setName("Not synced")
      .setDesc(
        `Always: ${this.app.vault.configDir}/, .trash/, attachments and anything that isn't a Markdown note, and index.md and log.md (10x Wiki makes those).${s.exclude.length ? ` Your list: ${s.exclude.join(", ")}.` : ""} To change your list, unpair and pair again.`,
      );
    new Setting(el)
      .setName("Unpair")
      .setDesc("Stops sync and forgets what was synced. The notes stay, here and in 10x Wiki.")
      .addButton((b) =>
        b
          .setButtonText("Unpair")
          .setWarning()
          .onClick(() => plugin.confirmUnpair()),
      );
  }

  /** Not paired yet: choose a vault and folder, then Preview (4, Pair). */
  private pairing(el: HTMLElement): void {
    const { plugin, draft } = this;
    new Setting(el).setName("Pair with a 10x Wiki vault").setHeading();

    const vaultSetting = new Setting(el).setName("10x Wiki vault");
    if (this.vaults === null) {
      vaultSetting.setDesc("Loading your vaults…");
      if (!this.loading) {
        this.loading = true;
        plugin
          .listVaults()
          .then((v) => (this.vaults = v))
          .catch((error: unknown) => (this.vaults = error instanceof Error ? error.message : "Couldn't load your vaults."))
          .finally(() => {
            this.loading = false;
            this.refresh();
          });
      }
    } else if (typeof this.vaults === "string") {
      vaultSetting.setDesc(this.vaults).addButton((b) =>
        b.setButtonText("Try again").onClick(() => {
          this.vaults = null;
          this.display();
        }),
      );
    } else if (this.vaults.length === 0) {
      vaultSetting.setDesc("Your account has no vaults yet. Create one in the web app.");
    } else {
      const vaults = this.vaults;
      if (!vaults.some((v) => v.id === draft.vault)) draft.vault = vaults[0]!.id;
      const chosen = vaults.find((v) => v.id === draft.vault)!;
      vaultSetting.setDesc(chosen.role === "viewer" ? "You can only read this vault: notes download, and changes made here stay here." : `You ${ROLE[chosen.role]} this vault.`);
      vaultSetting.addDropdown((d) => {
        for (const v of vaults) d.addOption(v.id, `${v.name} (${ROLE[v.role]})`);
        d.setValue(draft.vault).onChange((value) => {
          draft.vault = value;
          this.display();
        });
      });
    }

    new Setting(el)
      .setName("Folder in this Obsidian vault")
      .setDesc("Leave empty to sync the whole vault. The folder must exist.")
      .addText((t) =>
        t
          .setPlaceholder("Whole vault")
          .setValue(draft.folder)
          .onChange((v) => (draft.folder = v)),
      );

    new Setting(el)
      .setName("Don't sync")
      .setDesc(
        `One pattern per line, inside the folder: Journal/** skips a folder, *.excalidraw.md skips by name. Always skipped: ${this.app.vault.configDir}/, .trash/, attachments, and index.md and log.md (10x Wiki makes those).`,
      )
      .addTextArea((t) => {
        t.setPlaceholder("Journal/**")
          .setValue(draft.exclude)
          .onChange((v) => (draft.exclude = v));
        t.inputEl.rows = 3;
      });

    const ready = Array.isArray(this.vaults) && this.vaults.length > 0;
    new Setting(el)
      .setName("Preview")
      .setDesc("Shows what would download, upload and stay as it is, without changing anything. Sync starts from the preview.")
      .addButton((b) =>
        b
          .setButtonText(this.previewing ? "Looking…" : "Preview")
          .setCta()
          .setDisabled(!ready || this.previewing)
          .onClick(async () => {
            const vault = (this.vaults as RemoteVault[]).find((v) => v.id === draft.vault);
            if (!vault) return;
            this.previewing = true;
            this.display();
            try {
              await plugin.previewPairing(
                vault,
                cleanFolder(draft.folder),
                draft.exclude.split("\n").map((l) => l.trim()).filter(Boolean),
              );
            } finally {
              this.previewing = false;
              this.refresh();
            }
          }),
      );
  }
}
