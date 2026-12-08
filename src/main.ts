/**
 * 10x Wiki Sync for Obsidian (plugin spec): sign in with a device token, pair
 * a folder with a 10x Wiki vault, and keep its Markdown notes in two-way sync.
 *
 * Network: requests go only to the install address the person enters, over
 * HTTPS. No telemetry (P8).
 */
import { Notice, Platform, Plugin, requestUrl, TAbstractFile, TFile, TFolder, type ObsidianProtocolData } from "obsidian";
import { SyncApi, type RemoteVault } from "./api";
import { begin, checkCallback, discover, exchange, PROTOCOL_ACTION, register, type PendingSignIn } from "./auth";
import { Engine } from "./engine";
import { type Http, OfflineError, ServerError, SignedOutError } from "./http";
import { clientName, cleanDeviceName, parseInstall } from "./install";
import { ConfirmModal, ConflictsModal, HeldModal, LogModal, PreviewModal } from "./modals";
import { toLocal, toNote, webUrl } from "./paths";
import { EDIT_DELAY_MS, SyncRunner } from "./runner";
import { Session, type SecretBox } from "./session";
import { SyncSettingTab } from "./settings";
import { newState, type ConflictCopy, type PairState } from "./state";
import { type Status, statusView } from "./status";
import { type Pairing, pairingOf, StateStore } from "./store";
import { pluginFiles, VaultFiles } from "./vault-files";

export interface Settings {
  /** The install's address, as typed. */
  install: string;
  /** This device's name, shown under Connected apps. Empty: a default for this kind of device. */
  deviceName: string;
  /** Which secret in Obsidian's secret storage holds this device's sign-in. */
  secretId: string;
  /** A sign-in waiting for the browser. Short-lived; holds no token. */
  pending: PendingSignIn | null;
  /**
   * Each device's pairing, by device key: enough to rebuild the sync state if
   * its file is lost (T11). Keyed, because .obsidian/ may be synced between
   * devices, and each pairs on its own.
   */
  pairings: Record<string, Pairing>;
}

const DEFAULTS: Settings = { install: "", deviceName: "", secretId: "", pending: null, pairings: {} };
/** How often the sign-in and vault access are checked while Obsidian is open. */
const CHECK_EVERY_MS = 5 * 60 * 1000;
/** How often 10x Wiki is asked for changes while Obsidian is in front (Q2). */
const PULL_EVERY_MS = 60 * 1000;

/** requestUrl, which works on mobile; never throws for an HTTP status. */
const http: Http = async (r) => {
  const res = await requestUrl({ url: r.url, method: r.method, headers: r.headers, body: r.body, contentType: r.contentType, throw: false });
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = v;
  return { status: res.status, text: res.text, headers };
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
  private api!: SyncApi;
  private files!: VaultFiles;
  private store!: StateStore;
  private deviceKey = "";
  private engine: Engine | null = null;
  private runner!: SyncRunner;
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
    this.api = new SyncApi(this.session);
    this.files = new VaultFiles(this.app.vault);
    this.deviceKey = this.loadDeviceKey();
    this.store = new StateStore(pluginFiles(this.app.vault), this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`, this.deviceKey);
    this.runner = new SyncRunner({
      engine: () => this.engine,
      status: (s) => this.setStatus(s),
      held: () => this.showHeld(),
      signedOut: (message) => this.setStatus({ kind: "ended", message }),
      timers: { set: (fn, ms) => window.setTimeout(fn, ms), clear: (id) => window.clearTimeout(id), now: () => Date.now() },
    });

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("tenx-status");
    this.registerDomEvent(this.statusEl, "click", () => this.statusClicked());

    this.tab = new SyncSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, (params) => void this.finishSignIn(params));

    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void this.syncNow() });
    this.addCommand({
      id: "open-in-web",
      name: "Open in 10x Wiki",
      checkCallback: (checking) => {
        const target = this.webTarget();
        if (checking) return target !== null;
        if (target) window.open(target);
        return true;
      },
    });
    this.addCommand({ id: "show-conflicts", name: "Show conflicts", callback: () => this.showConflicts() });
    this.addCommand({ id: "show-log", name: "Show sync log", callback: () => this.showLog() });
    this.addCommand({ id: "sign-in", name: "Sign in", callback: () => void this.signIn() });
    this.addCommand({ id: "sign-out", name: "Sign out", callback: () => void this.signOut() });
    this.addCommand({ id: "check-connection", name: "Check connection", callback: () => void this.check(true) });

    const signedIn = this.session.current();
    this.setStatus(signedIn ? { kind: "connected", email: signedIn.email ?? "…" } : { kind: "signed_out" });
    // Vault events only after the vault has loaded: before that, every file "is created".
    this.app.workspace.onLayoutReady(async () => {
      await this.loadPairing();
      this.watchVault();
      void this.check(false);
    });
    this.registerInterval(window.setInterval(() => void this.check(false), CHECK_EVERY_MS));
    this.registerInterval(
      window.setInterval(() => {
        if (document.hasFocus()) this.pull();
      }, PULL_EVERY_MS),
    );
    this.registerDomEvent(window, "focus", () => this.pull());
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") this.pull();
    });
  }

  override onunload(): void {
    this.runner?.stop();
  }

  get deviceName(): string {
    return cleanDeviceName(this.settings.deviceName, defaultDeviceName());
  }

  get defaultDeviceName(): string {
    return defaultDeviceName();
  }

  /** This device's pairing and sync state, when paired. */
  get pairState(): PairState | null {
    return this.engine?.state ?? null;
  }

  async loadSettings(): Promise<void> {
    const saved = ((await this.loadData()) ?? {}) as Partial<Settings>;
    this.settings = { ...DEFAULTS, ...saved, pairings: { ...(saved.pairings ?? {}) } };
    if (!/^[a-z0-9-]+$/.test(this.settings.secretId)) {
      this.settings.secretId = `tenx-wiki-sync-${randomHex(8)}`;
      await this.saveSettings();
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /**
   * A random key for this device, kept in secret storage (which stays on the
   * device): it names this device's state file and pairing.
   */
  private loadDeviceKey(): string {
    const id = `${this.settings.secretId}-device`;
    const key = this.app.secretStorage.getSecret(id);
    if (key && /^[0-9a-f]{16}$/.test(key)) return key;
    const fresh = randomHex(8);
    this.app.secretStorage.setSecret(id, fresh);
    return fresh;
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

  // ── Sign-in ──────────────────────────────────────────────────────────────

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
      this.runner.stop();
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
      this.tab?.reset();
      new Notice(`Signed in to 10x Wiki as ${me.email}.`);
      this.setStatus({ kind: "connected", email: me.email });
      // Another account may have another role in the paired vault: check it before syncing.
      await this.check(false);
    } catch (error) {
      this.failed(error);
    }
  }

  async signOut(): Promise<void> {
    const had = this.session.current();
    this.runner.stop();
    await this.runner.idle();
    const told = await this.session.signOut().catch(() => false);
    this.tab?.reset();
    this.setStatus({ kind: "signed_out" });
    if (!had) new Notice("This device isn't signed in.");
    else if (told) new Notice("Signed out. This device no longer has access to your 10x Wiki. Your notes stay here.");
    else new Notice("Signed out on this device, but your 10x Wiki couldn't be told. Disconnect it under Connected apps in the web app.", 10000);
  }

  /**
   * Checks the sign-in still works, and that this account can still open the
   * paired vault (its role may have changed). `loud` shows the answer.
   */
  async check(loud: boolean): Promise<void> {
    if (!this.session.current()) {
      this.setStatus({ kind: "signed_out" });
      if (loud) new Notice("This device isn't signed in.");
      return;
    }
    try {
      const me = await this.session.me();
      const s = this.engine?.state;
      if (!s) {
        this.setStatus({ kind: "connected", email: me.email });
        if (loud) new Notice(`Connected to 10x Wiki as ${me.email}.`);
        return;
      }
      if (this.originProblem()) return;
      const vault = (await this.api.vaults()).find((v) => v.id === s.vault);
      if (!vault) {
        this.runner.stop();
        this.setStatus({ kind: "error", message: `${me.email} can't open the 10x Wiki vault "${s.vaultName}" any more. Ask one of its admins, or unpair. Your notes stay here.` });
        if (loud) new Notice(statusView(this.status).title);
        return;
      }
      if (vault.role !== s.role) {
        s.role = vault.role;
        this.engine!.log("", vault.role === "viewer" ? "You can only read this vault now: changes made here stay here." : "You can edit this vault now: changes made here upload.", vault.role === "viewer");
        await this.store.save(s);
      }
      if (loud) new Notice(`Connected to 10x Wiki as ${me.email}.`);
      this.resume();
    } catch (error) {
      this.failed(error, loud);
    }
  }

  private failed(error: unknown, loud = true): void {
    if (error instanceof SignedOutError) {
      this.runner.stop();
      this.setStatus({ kind: "ended", message: error.message });
    } else if (error instanceof OfflineError) this.setStatus({ kind: "offline", queued: this.status.kind === "offline" ? this.status.queued : 0 });
    else if (error instanceof ServerError) this.setStatus({ kind: "error", message: error.message });
    else {
      console.error("10x Wiki Sync:", error);
      this.setStatus({ kind: "error", message: "Something went wrong. Try again." });
    }
    if (loud) new Notice(statusView(this.status).title);
  }

  // ── Pairing ──────────────────────────────────────────────────────────────

  listVaults(): Promise<RemoteVault[]> {
    return this.api.vaults();
  }

  /** The dry run (7.6), then the preview; "Start sync" pairs. */
  async previewPairing(vault: RemoteVault, folder: string, exclude: string[]): Promise<void> {
    const session = this.session.current();
    if (!session) return;
    if (!this.files.isFolder(folder)) {
      new Notice(`There's no folder "${folder}" in this vault. Create it, or leave the folder empty to sync the whole vault.`);
      return;
    }
    const draft = newState({ device: this.deviceKey, origin: session.origin, vault: vault.id, vaultName: vault.name, role: vault.role, folder, exclude });
    try {
      const preview = await new Engine(draft, this.deps(() => {})).preview();
      new PreviewModal(this.app, { folder, vault: vault.name, readOnly: vault.role === "viewer" }, preview, async () => {
        draft.started = true;
        draft.log = [];
        this.settings.pairings[this.deviceKey] = pairingOf(draft);
        await this.saveSettings();
        await this.store.save(draft);
        this.engine = new Engine(draft, this.deps((s) => void this.store.save(s)));
        this.engine.log("", `Paired ${folder === "" ? "this vault" : `"${folder}"`} with "${vault.name}".`);
        this.runner.start();
      }).open();
    } catch (error) {
      this.failed(error);
    }
  }

  confirmUnpair(): void {
    const s = this.engine?.state;
    if (!s) return;
    new ConfirmModal(
      this.app,
      { title: "Unpair?", body: `Sync with "${s.vaultName}" stops and this device forgets what it synced. The notes stay, here and in 10x Wiki. Pairing again starts with a preview.`, yes: "Unpair" },
      () => void this.unpair(),
    ).open();
  }

  private async unpair(): Promise<void> {
    this.runner.stop();
    await this.runner.idle();
    this.engine = null;
    await this.store.remove();
    delete this.settings.pairings[this.deviceKey];
    await this.saveSettings();
    const email = this.session.current()?.email;
    this.setStatus(email ? { kind: "connected", email } : { kind: "signed_out" });
    new Notice("Unpaired. Your notes stay where they are.");
  }

  private deps(persist: (s: PairState) => void) {
    return { remote: this.api, files: this.files, configDir: this.app.vault.configDir, persist };
  }

  /** Loads this device's state, or rebuilds it from the pairing (T11). */
  private async loadPairing(): Promise<void> {
    const loaded = await this.store.load(this.settings.pairings[this.deviceKey] ?? null);
    if (!loaded) return;
    this.engine = new Engine(loaded.state, this.deps((s) => void this.store.save(s)));
    if (loaded.from === "backup") this.engine.log("", "The sync records were cut short; using the copy before. Notes that match are kept as synced.", true);
    if (loaded.from === "rebuilt") {
      this.engine.log("", "The sync records couldn't be read, so notes are compared with 10x Wiki again. Nothing is deleted; notes that differ are kept as conflict copies.", true);
      new Notice("10x Wiki Sync couldn't read its records, so it is comparing your notes with 10x Wiki again. Nothing is deleted.", 10000);
    }
    if (loaded.from !== "file") await this.store.save(loaded.state);
    this.resume();
  }

  /** Starts syncing when paired and signed in to the paired install. */
  private resume(): void {
    if (!this.engine || !this.session.current() || this.originProblem()) return;
    if (this.engine.state.held) {
      this.setStatus({ kind: "paused", message: `Waiting for you: ${this.engine.state.held.notes.length} notes were deleted. Click to answer.` });
      return;
    }
    this.runner.start();
  }

  /** Signed in to a different install than the one paired: don't sync. */
  private originProblem(): boolean {
    const s = this.engine?.state;
    const session = this.session.current();
    if (!s || !session || s.origin === session.origin) return false;
    this.runner.stop();
    this.setStatus({ kind: "error", message: `This vault is paired with ${s.origin}, but this device is signed in to ${session.origin}. Sign in to ${s.origin}, or unpair.` });
    return true;
  }

  private pull(): void {
    if (this.engine && this.session.current() && !this.engine.state.held) this.runner.request("remote");
  }

  // ── Watching the vault ───────────────────────────────────────────────────

  private inScope(path: string): boolean {
    const s = this.engine?.state;
    return !!s && toNote(path, s.folder) !== null;
  }

  private watchVault(): void {
    const edited = (file: TAbstractFile) => {
      if (this.inScope(file.path) && this.session.current()) this.runner.request("local", EDIT_DELAY_MS);
    };
    this.registerEvent(this.app.vault.on("create", edited));
    this.registerEvent(this.app.vault.on("modify", edited));
    this.registerEvent(this.app.vault.on("delete", edited));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.recordRename(file, oldPath);
        if (this.inScope(file.path) || this.inScope(oldPath)) edited(file);
      }),
    );
  }

  /**
   * Remembers a rename so it uploads as one change (T5). A folder's rename
   * covers every synced note in it. A move out of the folder is a delete, and
   * one into it a new note: the scan sees those.
   */
  private recordRename(file: TAbstractFile, oldPath: string): void {
    const s = this.engine?.state;
    if (!s) return;
    const moves: [string, string][] = [];
    if (file instanceof TFolder) {
      const prefix = `${oldPath}/`;
      for (const note of [...Object.keys(s.notes), ...Object.keys(s.renames)]) {
        const local = toLocal(note, s.folder);
        if (local.startsWith(prefix)) moves.push([local, `${file.path}/${local.slice(prefix.length)}`]);
      }
    } else if (file instanceof TFile) moves.push([oldPath, file.path]);
    let changed = false;
    for (const [from, to] of moves) {
      const oldNote = toNote(from, s.folder);
      const newNote = toNote(to, s.folder);
      if (!oldNote || !newNote || !newNote.endsWith(".md")) continue;
      const origin = s.renames[oldNote] ?? (s.notes[oldNote] ? oldNote : null);
      if (!origin) continue;
      delete s.renames[oldNote];
      if (origin !== newNote) s.renames[newNote] = origin;
      changed = true;
    }
    if (changed) void this.store.save(s);
  }

  // ── Commands and dialogs ─────────────────────────────────────────────────

  async syncNow(): Promise<void> {
    if (!this.engine) {
      new Notice("Nothing to sync yet: pair a folder with a 10x Wiki vault in settings.");
      this.openSettings();
      return;
    }
    if (!this.session.current()) {
      new Notice("Sign in to sync.");
      this.openSettings();
      return;
    }
    if (this.engine.state.held) {
      this.showHeld();
      return;
    }
    if (this.originProblem()) return;
    await this.runner.now();
  }

  private statusClicked(): void {
    if (this.engine?.state.held) this.showHeld();
    else if (this.engine) this.showLog();
    else this.openSettings();
  }

  showHeld(): void {
    const held = this.engine?.state.held;
    if (!held || !this.engine) return;
    const engine = this.engine;
    new HeldModal(this.app, held, (remove) => {
      engine.answerHeld(remove);
      void this.store.save(engine.state).then(() => this.runner.now());
    }).open();
  }

  showLog(): void {
    const s = this.engine?.state;
    if (!s) {
      new Notice("Not paired yet: there's no sync log.");
      return;
    }
    const actions: { label: string; run: () => void }[] = [{ label: "Sync now", run: () => void this.syncNow() }];
    if (s.conflicts.length) actions.push({ label: `Conflicts (${s.conflicts.length})`, run: () => this.showConflicts() });
    actions.push({ label: "Settings", run: () => this.openSettings() });
    new LogModal(this.app, statusView(this.status).title, s.log, actions).open();
  }

  showConflicts(): void {
    const s = this.engine?.state;
    if (!s) {
      new Notice("Not paired yet.");
      return;
    }
    new ConflictsModal(this.app, s.conflicts, (c) => void this.openConflict(c)).open();
  }

  private async openConflict(c: ConflictCopy): Promise<void> {
    const s = this.engine?.state;
    if (!s) return;
    const note = this.app.vault.getAbstractFileByPath(toLocal(c.note, s.folder));
    const copy = this.app.vault.getAbstractFileByPath(toLocal(c.copy, s.folder));
    if (note instanceof TFile) await this.app.workspace.getLeaf(false).openFile(note);
    if (copy instanceof TFile) await this.app.workspace.getLeaf("split").openFile(copy);
  }

  /** The web app's address for the open note, when it syncs. */
  private webTarget(): string | null {
    const s = this.engine?.state;
    const file = this.app.workspace.getActiveFile();
    if (!s || !file) return null;
    const note = toNote(file.path, s.folder);
    return note && s.notes[note] ? webUrl(s.origin, s.vault, note) : null;
  }

  openSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }
}
