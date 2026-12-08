/**
 * 10x Wiki Sync for Obsidian. Stage O1 (plugin spec 12): settings, sign-in
 * with a device token, and the status bar. No notes sync yet.
 *
 * Network: requests go only to the install address the person enters, over
 * HTTPS. No telemetry (P8).
 */
import { Notice, Platform, Plugin, requestUrl, type ObsidianProtocolData } from "obsidian";
import { begin, checkCallback, discover, exchange, PROTOCOL_ACTION, register, type PendingSignIn } from "./auth";
import { type Http, OfflineError, ServerError, SignedOutError } from "./http";
import { clientName, cleanDeviceName, parseInstall } from "./install";
import { Session, type SecretBox } from "./session";
import { SyncSettingTab } from "./settings";
import { type Status, statusView } from "./status";

export interface Settings {
  /** The install's address, as typed. */
  install: string;
  /** This device's name, shown under Connected apps. Empty: a default for this kind of device. */
  deviceName: string;
  /** Which secret in Obsidian's secret storage holds this device's sign-in. */
  secretId: string;
  /** A sign-in waiting for the browser. Short-lived; holds no token. */
  pending: PendingSignIn | null;
}

const DEFAULTS: Settings = { install: "", deviceName: "", secretId: "", pending: null };
/** How often the sign-in is checked while Obsidian is open. */
const CHECK_EVERY_MS = 5 * 60 * 1000;

/** requestUrl, which works on mobile; never throws for an HTTP status. */
const http: Http = async (r) => {
  const res = await requestUrl({ url: r.url, method: r.method, headers: r.headers, body: r.body, contentType: r.contentType, throw: false });
  return { status: res.status, text: res.text };
};

function defaultDeviceName(): string {
  if (Platform.isIosApp) return Platform.isTablet ? "iPad" : "iPhone";
  if (Platform.isAndroidApp) return Platform.isTablet ? "Android tablet" : "Android phone";
  if (Platform.isMacOS) return "Mac";
  if (Platform.isWin) return "Windows";
  if (Platform.isLinux) return "Linux";
  return "this device";
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

export default class TenxWikiSync extends Plugin {
  settings: Settings = { ...DEFAULTS };
  session!: Session;
  status: Status = { kind: "signed_out" };
  private statusEl: HTMLElement | null = null;
  private tab: SyncSettingTab | null = null;

  override async onload(): Promise<void> {
    await this.loadSettings();
    const box: SecretBox = {
      read: () => this.app.secretStorage.getSecret(this.settings.secretId) || null,
      // Secret storage has no delete: an empty secret is none.
      write: (value) => this.app.secretStorage.setSecret(this.settings.secretId, value ?? ""),
    };
    this.session = new Session(http, box);

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("tenx-status");
    this.registerDomEvent(this.statusEl, "click", () => this.openSettings());

    this.tab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => void this.finishSignIn(params));

    this.addCommand({ id: "sign-in", name: "Sign in", callback: () => void this.signIn() });
    this.addCommand({ id: "sign-out", name: "Sign out", callback: () => void this.signOut() });
    this.addCommand({ id: "check-connection", name: "Check connection", callback: () => void this.check(true) });

    this.setStatus(this.session.current() ? { kind: "connected", email: this.session.current()!.email ?? "…" } : { kind: "signed_out" });
    this.app.workspace.onLayoutReady(() => void this.check(false));
    this.registerInterval(window.setInterval(() => void this.check(false), CHECK_EVERY_MS));
  }

  get deviceName(): string {
    return cleanDeviceName(this.settings.deviceName, defaultDeviceName());
  }

  get defaultDeviceName(): string {
    return defaultDeviceName();
  }

  async loadSettings(): Promise<void> {
    const saved = ((await this.loadData()) ?? {}) as Partial<Settings>;
    this.settings = { ...DEFAULTS, ...saved };
    if (!/^[a-z0-9-]+$/.test(this.settings.secretId)) {
      this.settings.secretId = `tenx-wiki-sync-${randomHex(8)}`;
      await this.saveSettings();
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  setStatus(status: Status): void {
    this.status = status;
    const view = statusView(status);
    if (this.statusEl) {
      this.statusEl.setText(view.text);
      this.statusEl.setAttr("aria-label", view.title);
      this.statusEl.setAttr("title", view.title);
      this.statusEl.toggleClass("is-problem", view.problem);
    }
    this.tab?.refresh();
  }

  /** Opens the browser at the install's sign-in. The browser hands back to finishSignIn. */
  async signIn(): Promise<void> {
    const install = parseInstall(this.settings.install);
    if (!install.ok) {
      new Notice(install.problem);
      this.openSettings();
      return;
    }
    this.setStatus({ kind: "signing_in" });
    try {
      // Signing in again replaces this device's sign-in: end the old one first.
      if (this.session.current()) await this.session.signOut();
      const endpoints = await discover(http, install.origin);
      // A new client each time: its name is the device's label (D92), and a client
      // id copied in with .obsidian/ from another device would carry that device's name.
      const clientId = await register(http, endpoints, clientName(this.deviceName));
      const { url, pending } = await begin(install.origin, endpoints, clientId);
      this.settings.pending = pending;
      await this.saveSettings();
      window.open(url);
    } catch (error) {
      this.failed(error);
    }
  }

  /** obsidian://10x-wiki-auth?code=…&state=… */
  private async finishSignIn(params: ObsidianProtocolData): Promise<void> {
    const pending = this.settings.pending;
    const answer = checkCallback(params as unknown as Record<string, string | undefined>, pending);
    // Whatever came back, this sign-in is over: its code can't be used twice.
    this.settings.pending = null;
    await this.saveSettings();
    if (!answer.ok || !pending) {
      new Notice(answer.ok ? "Sign-in didn't finish. Start it again." : answer.problem);
      this.setStatus(this.session.current() ? this.status : { kind: "signed_out" });
      return;
    }
    try {
      const tokens = await exchange(http, pending, answer.code);
      this.session.save({ origin: pending.origin, clientId: pending.clientId, tokenEndpoint: pending.endpoints.token, ...tokens, email: null });
      const me = await this.session.me();
      this.setStatus({ kind: "connected", email: me.email });
      new Notice(`Signed in to 10x Wiki as ${me.email}.`);
    } catch (error) {
      this.failed(error);
    }
  }

  async signOut(): Promise<void> {
    const had = this.session.current();
    const told = await this.session.signOut().catch(() => false);
    this.setStatus({ kind: "signed_out" });
    if (!had) new Notice("This device isn't signed in.");
    else if (told) new Notice("Signed out. This device no longer has access to your 10x Wiki.");
    else new Notice("Signed out on this device, but your 10x Wiki couldn't be told. Disconnect it under Connected apps in the web app.", 10000);
  }

  /** Checks the sign-in still works. `loud` shows the answer as a notice. */
  async check(loud: boolean): Promise<void> {
    if (!this.session.current()) {
      this.setStatus({ kind: "signed_out" });
      if (loud) new Notice("This device isn't signed in.");
      return;
    }
    try {
      const me = await this.session.me();
      this.setStatus({ kind: "connected", email: me.email });
      if (loud) new Notice(`Connected to 10x Wiki as ${me.email}.`);
    } catch (error) {
      this.failed(error, loud);
    }
  }

  private failed(error: unknown, loud = true): void {
    if (error instanceof SignedOutError) this.setStatus({ kind: "ended", message: error.message });
    else if (error instanceof OfflineError) this.setStatus({ kind: "offline" });
    else if (error instanceof ServerError) this.setStatus({ kind: "error", message: error.message });
    else this.setStatus({ kind: "error", message: "Something went wrong. Try again." });
    if (loud) new Notice(statusView(this.status).title);
  }

  openSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }
}
