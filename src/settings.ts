/**
 * Settings → 10x Wiki Sync: the install's address, this device's name, and
 * the account. Built with Obsidian's Setting API; no HTML from anywhere else.
 */
import { type App, PluginSettingTab, Setting } from "obsidian";
import type TenxWikiSync from "./main";
import { clientName } from "./install";
import { statusView } from "./status";

export class SyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: TenxWikiSync,
  ) {
    super(app, plugin);
  }

  /** Redraws when the sign-in changes, if the tab is open. */
  refresh(): void {
    if (this.containerEl.isShown()) this.display();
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
    if (session) {
      account.setDesc(plugin.status.kind === "connected" ? `Signed in as ${plugin.status.email}.` : view.title);
      account.addButton((b) => b.setButtonText("Check").onClick(() => void plugin.check(true)));
      account.addButton((b) =>
        b
          .setButtonText("Sign out")
          .setWarning()
          .onClick(() => void plugin.signOut()),
      );
    } else {
      account.setDesc(plugin.status.kind === "signing_in" ? view.title : plugin.status.kind === "ended" || plugin.status.kind === "error" || plugin.status.kind === "offline" ? view.title : "Not signed in. Signing in opens your browser; you sign in there with your email, and it hands you back to Obsidian.");
      account.addButton((b) =>
        b
          .setButtonText(plugin.status.kind === "signing_in" ? "Start again" : "Sign in")
          .setCta()
          .onClick(() => void plugin.signIn()),
      );
    }
  }
}
