/**
 * Just enough of Obsidian's API to run the plugin's main.ts in tests
 * (plugin.test.ts): a vault in memory that fires Obsidian's events, plugin
 * data, secret storage, and dialogs whose buttons a test can press.
 * Not type-checked against obsidian.d.ts; the plugin's own code is.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

export const ui = {
  notices: [] as string[],
  modals: [] as Modal[],
  opened: [] as string[],
};

export class El {
  text = "";
  attrs: Record<string, string> = {};
  classes = new Set<string>();
  children: El[] = [];
  constructor(public tag = "div") {}
  createEl(tag: string, o: { text?: string; cls?: string } = {}): El {
    const e = new El(tag);
    if (o.text) e.text = o.text;
    if (o.cls) e.classes.add(o.cls);
    this.children.push(e);
    return e;
  }
  createDiv(o?: { text?: string; cls?: string }) {
    return this.createEl("div", o);
  }
  createSpan(o?: { text?: string; cls?: string }) {
    return this.createEl("span", o);
  }
  empty() {
    this.children = [];
    this.text = "";
  }
  setText(t: string) {
    this.text = t;
  }
  setAttr(k: string, v: string) {
    this.attrs[k] = v;
  }
  addClass(c: string) {
    this.classes.add(c);
  }
  toggleClass(c: string, on: boolean) {
    if (on) this.classes.add(c);
    else this.classes.delete(c);
  }
  isShown() {
    return false;
  }
  /** All text in this element and below, one line per element. */
  allText(): string {
    return [this.text, ...this.children.map((c) => c.allText())].filter(Boolean).join("\n");
  }
}

class Button {
  text = "";
  disabled = false;
  handler: (() => unknown) | null = null;
  setButtonText(t: string) {
    this.text = t;
    return this;
  }
  setCta() {
    return this;
  }
  setWarning() {
    return this;
  }
  setDisabled(d: boolean) {
    this.disabled = d;
    return this;
  }
  onClick(f: () => unknown) {
    this.handler = f;
    return this;
  }
}

export class Setting {
  buttons: Button[] = [];
  desc = "";
  constructor(public el: El) {
    (el as any).settings = [...((el as any).settings ?? []), this];
  }
  setName() {
    return this;
  }
  setDesc(d: string) {
    this.desc = d;
    this.el.createEl("p", { text: d });
    return this;
  }
  setHeading() {
    return this;
  }
  addButton(f: (b: Button) => unknown) {
    const b = new Button();
    f(b);
    this.buttons.push(b);
    return this;
  }
  addText() {
    return this;
  }
  addTextArea() {
    return this;
  }
  addDropdown() {
    return this;
  }
}

export class Modal {
  contentEl = new El();
  title = "";
  constructor(public app: any) {}
  setTitle(t: string) {
    this.title = t;
    return this;
  }
  open() {
    ui.modals.push(this);
    (this as any).onOpen?.();
  }
  close() {
    ui.modals = ui.modals.filter((m) => m !== this);
    (this as any).onClose?.();
  }
  /** Presses the button with this text. */
  async press(text: string) {
    const settings: Setting[] = (this.contentEl as any).settings ?? [];
    const b = settings.flatMap((s) => s.buttons).find((x) => x.text === text);
    if (!b?.handler) throw new Error(`no button "${text}" in: ${settings.flatMap((s) => s.buttons.map((x) => x.text)).join(", ")}`);
    await b.handler();
  }
}

export class Notice {
  constructor(m: string) {
    ui.notices.push(m);
  }
}

export const Platform = { isMacOS: true, isIosApp: false, isAndroidApp: false, isTablet: false, isWin: false, isLinux: false, isMobile: false };

export const http = { handler: null as null | ((r: any) => Promise<any>) };
export async function requestUrl(r: any) {
  const res = await http.handler!(r);
  return { status: res.status, text: res.text, headers: res.headers ?? {} };
}

export const normalizePath = (p: string) => p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");

export class TAbstractFile {
  constructor(public path: string) {}
  get name() {
    return this.path.split("/").pop()!;
  }
}
export class TFile extends TAbstractFile {
  stat = { mtime: 0, ctime: 0, size: 0 };
  bytes = new Uint8Array();
  get extension() {
    return this.name.includes(".") ? this.name.split(".").pop()! : "";
  }
}
export class TFolder extends TAbstractFile {}

let clock = 1_000_000;

/** A vault in memory, with Obsidian's index (hidden folders aren't in it) and events. */
export class Vault {
  configDir = ".obsidian";
  private items = new Map<string, TFile | TFolder>();
  /** Files the index doesn't show: .obsidian/ and .trash/. */
  hidden = new Map<string, Uint8Array>();
  private handlers = new Map<string, ((...a: any[]) => void)[]>();

  on(name: string, f: (...a: any[]) => void) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), f]);
    return { name, f };
  }
  private emit(name: string, ...a: any[]) {
    for (const f of this.handlers.get(name) ?? []) f(...a);
  }

  getFiles(): TFile[] {
    return [...this.items.values()].filter((f): f is TFile => f instanceof TFile);
  }
  getAbstractFileByPath(p: string) {
    if (p === "") return new TFolder("");
    return this.items.get(p) ?? null;
  }
  async readBinary(f: TFile) {
    return f.bytes.slice().buffer;
  }
  private set(path: string, bytes: Uint8Array): TFile {
    let f = this.items.get(path);
    if (!(f instanceof TFile)) {
      f = new TFile(path);
      this.items.set(path, f);
    }
    f.bytes = new Uint8Array(bytes);
    f.stat = { mtime: ++clock, ctime: clock, size: bytes.length };
    return f;
  }
  private parents(path: string) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const d = path.slice(0, i);
      if (!this.items.has(d)) this.items.set(d, new TFolder(d));
    }
  }
  async createBinary(path: string, data: ArrayBuffer) {
    if (this.items.has(path)) throw new Error("File already exists.");
    if (!this.items.has(path.slice(0, path.lastIndexOf("/"))) && path.includes("/")) throw new Error("folder missing");
    const f = this.set(path, new Uint8Array(data));
    this.emit("create", f);
    return f;
  }
  async modifyBinary(f: TFile, data: ArrayBuffer) {
    this.set(f.path, new Uint8Array(data));
    this.emit("modify", f);
  }
  async createFolder(path: string) {
    if (this.items.has(path)) throw new Error("Folder already exists.");
    const d = new TFolder(path);
    this.items.set(path, d);
    this.emit("create", d);
    return d;
  }
  async trash(f: TAbstractFile, system: boolean) {
    if (system) throw new Error("the plugin must use Obsidian's trash, not the system's");
    this.items.delete(f.path);
    this.hidden.set(`.trash/${f.name}`, (f as TFile).bytes);
    this.emit("delete", f);
  }
  adapter = {
    files: new Map<string, string>(),
    exists: async (p: string) => this.adapter.files.has(p),
    read: async (p: string) => this.adapter.files.get(p)!,
    write: async (p: string, t: string) => void this.adapter.files.set(p, t),
    remove: async (p: string) => void this.adapter.files.delete(p),
    stat: async (p: string) => {
      const f = this.items.get(p);
      return f instanceof TFile ? { type: "file", ...f.stat } : null;
    },
  };

  // ── What the person does in Obsidian ──
  write(path: string, text: string | Uint8Array) {
    const existed = this.items.has(path);
    this.parents(path);
    const f = this.set(path, typeof text === "string" ? new TextEncoder().encode(text) : text);
    this.emit(existed ? "modify" : "create", f);
  }
  text(path: string): string | undefined {
    const f = this.items.get(path);
    return f instanceof TFile ? new TextDecoder().decode(f.bytes) : undefined;
  }
  remove(path: string) {
    const f = this.items.get(path)!;
    this.items.delete(path);
    this.emit("delete", f);
  }
  rename(from: string, to: string) {
    const f = this.items.get(from)!;
    this.parents(to);
    if (f instanceof TFolder) {
      const prefix = `${from}/`;
      for (const [p, item] of [...this.items]) {
        if (!p.startsWith(prefix)) continue;
        this.items.delete(p);
        item.path = `${to}/${p.slice(prefix.length)}`;
        this.items.set(item.path, item);
      }
    }
    this.items.delete(from);
    f.path = to;
    this.items.set(to, f);
    this.emit("rename", f, from);
  }
}

export class Plugin {
  data: unknown = null;
  commands = new Map<string, any>();
  protocol: ((p: any) => unknown) | null = null;
  constructor(
    public app: any,
    public manifest: any,
  ) {}
  async loadData() {
    return this.data;
  }
  async saveData(d: unknown) {
    this.data = JSON.parse(JSON.stringify(d));
  }
  addStatusBarItem() {
    return new El();
  }
  registerDomEvent() {}
  addSettingTab() {}
  registerObsidianProtocolHandler(_a: string, h: (p: any) => unknown) {
    this.protocol = h;
  }
  addCommand(c: any) {
    this.commands.set(c.id, c);
  }
  registerInterval(id: number) {
    return id;
  }
  registerEvent() {}
}

export class PluginSettingTab {
  containerEl = new El();
  constructor(
    public app: any,
    public plugin: any,
  ) {}
}

/** An app with an empty vault. */
export function makeApp() {
  const secrets = new Map<string, string>();
  const ready: (() => unknown)[] = [];
  const app = {
    vault: new Vault(),
    secretStorage: {
      getSecret: (id: string) => secrets.get(id) ?? null,
      setSecret: (id: string, v: string) => {
        if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`bad secret id ${id}`);
        secrets.set(id, v);
      },
    },
    workspace: {
      onLayoutReady: (f: () => unknown) => ready.push(f),
      getActiveFile: () => null as TFile | null,
      getLeaf: () => ({ openFile: async () => {} }),
    },
    /** Runs what waited for the layout, as Obsidian does once the vault has loaded. */
    async layoutReady() {
      for (const f of ready.splice(0)) await f();
    },
    secrets,
  };
  return app;
}
