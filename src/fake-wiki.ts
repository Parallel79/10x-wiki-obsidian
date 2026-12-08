/**
 * Test doubles for the sync engine: a 10x Wiki sync API that keeps the
 * server's rules (10x Wiki D90, D91), and a vault in memory.
 */
import type { LocalFiles, LocalStat } from "./engine";
import { FakeInstall, ORIGIN } from "./fake-install";
import type { HttpRequest, HttpResponse } from "./http";
import { notePathProblem } from "./paths";
import { Session, type SecretBox } from "./session";
import { begin, discover, exchange, register } from "./auth";
import { SyncApi } from "./api";

type Role = "viewer" | "contributor" | "admin";

interface Vault {
  name: string;
  roles: Map<string, Role>;
  notes: Map<string, { content: string; rev: string }>;
  /** One entry per change, as History shows it. */
  history: { seq: number; paths: string[]; summary: string; trigger: string }[];
}

const json = (status: number, body: unknown, headers?: Record<string, string>): HttpResponse => ({ status, text: JSON.stringify(body), ...(headers ? { headers } : {}) });
const refuse = (status: number, error: string, message: string, paths: string[] = []) => json(status, { error, message, paths });

export class FakeWiki {
  readonly vaults = new Map<string, Vault>();
  private seq = 0;
  /** Bytes one read returns before the rest come back `later`. */
  readLimit = 4 * 1024 * 1024;
  /** Calls to save, for counting batches. */
  saves: { changes: unknown[] }[] = [];

  addVault(id: string, name: string, roles: Record<string, Role>): void {
    this.vaults.set(id, { name, roles: new Map(Object.entries(roles)), notes: new Map(), history: [] });
  }

  /** Another writer (an AI, the web app) changes a note. */
  put(vault: string, path: string, content: string, trigger = "ai"): string {
    const v = this.vaults.get(vault)!;
    const rev = `r${++this.seq}`;
    v.notes.set(path, { content, rev });
    v.history.push({ seq: this.seq, paths: [path], summary: `save: ${path}`, trigger });
    return rev;
  }

  remove(vault: string, path: string): void {
    const v = this.vaults.get(vault)!;
    v.notes.delete(path);
    v.history.push({ seq: ++this.seq, paths: [path], summary: `delete ${path}`, trigger: "ai" });
  }

  content(vault: string, path: string): string | undefined {
    return this.vaults.get(vault)!.notes.get(path)?.content;
  }

  handle(r: HttpRequest, email: string): HttpResponse {
    const url = new URL(r.url);
    const parts = url.pathname.replace(/^\/api\/sync\//, "").split("/").map(decodeURIComponent);
    if (parts.length === 1 && parts[0] === "vaults") {
      return json(200, {
        vaults: [...this.vaults].flatMap(([id, v]) => (v.roles.has(email) ? [{ id, name: v.name, description: "", personal: false, role: v.roles.get(email) }] : [])),
      });
    }
    const [id, action] = parts;
    const v = id ? this.vaults.get(id) : undefined;
    const role = v?.roles.get(email);
    if (!v || !role) return refuse(403, "no_access", "You don't have access to this vault, or it doesn't exist.");
    if (action === "changes") {
      const since = url.searchParams.get("since");
      const cursor = `c${this.seq}`;
      if (!since) return json(200, { cursor, full: true, notes: [...v.notes].map(([path, n]) => ({ path, revision: n.rev })).sort((a, b) => (a.path < b.path ? -1 : 1)) });
      const m = /^c(\d+)$/.exec(since);
      if (!m) return refuse(400, "bad_format", "That sync cursor isn't one this server gave for this vault.");
      // Like the server, look back a little: a change may be listed twice.
      const from = Math.max(0, Number(m[1]) - 1);
      const touched = new Set(v.history.filter((h) => h.seq > from).flatMap((h) => h.paths));
      return json(200, { cursor, full: false, notes: [...touched].sort().map((path) => ({ path, revision: v.notes.get(path)?.rev ?? null })) });
    }
    if (action === "read") {
      const { paths } = JSON.parse(r.body ?? "{}") as { paths: string[] };
      const notes: { path: string; content: string; revision: string }[] = [];
      const missing: string[] = [];
      const later: string[] = [];
      let bytes = 0;
      for (const p of paths) {
        const n = v.notes.get(p);
        if (!n) missing.push(p);
        else if (bytes >= this.readLimit && notes.length > 0) later.push(p);
        else {
          bytes += n.content.length;
          notes.push({ path: p, content: n.content, revision: n.rev });
        }
      }
      return json(200, { notes, missing, later });
    }
    if (action === "save") {
      const body = JSON.parse(r.body ?? "{}") as { changes: { path: string; content?: string; delete?: boolean; from?: string; base_revision?: string | null }[]; summary?: string };
      this.saves.push({ changes: body.changes });
      if (role === "viewer") return refuse(403, "read_only", "You can read this vault but not change it.");
      if (body.changes.length > 100) return refuse(400, "bad_format", "A save may hold at most 100 notes.");
      const bad = body.changes.flatMap((c) => [c.path, ...(c.from ? [c.from] : [])].filter((p) => notePathProblem(p)).map((p) => `memory/${p}: bad path`));
      if (bad.length) return refuse(400, "bad_format", `Nothing was saved. Fix these and save again:\n- ${bad.join("\n- ")}`, body.changes.map((c) => c.path));
      const content = body.changes.flatMap((c) => {
        if (c.content === undefined) return [];
        if (c.content.includes("\u200b")) return [{ path: c.path, why: `memory/${c.path}: holds zero-width characters, which people can't see.` }];
        if (c.content.length > 256 * 1024) return [{ path: c.path, why: `memory/${c.path}: too large (${Math.ceil(c.content.length / 1024)} KB).` }];
        return [];
      });
      if (content.length) return refuse(400, "bad_format", `Nothing was saved. Fix these and save again:\n- ${content.map((x) => x.why).join("\n- ")}`, content.map((x) => x.path));
      // Base revisions, all or nothing.
      const stale: string[] = [];
      for (const c of body.changes) {
        if (c.from !== undefined) {
          const old = v.notes.get(c.from);
          if (!old) return refuse(404, "not_found", `${c.from} isn't in this vault any more, so it can't be renamed.`, [c.from]);
          if (old.rev !== c.base_revision) stale.push(c.from);
          if (v.notes.has(c.path)) stale.push(c.path);
          continue;
        }
        const now = v.notes.get(c.path)?.rev ?? null;
        if (now !== (c.base_revision ?? null)) stale.push(c.path);
      }
      if (stale.length) return refuse(409, "stale", "Someone changed these since you last synced them. Nothing was saved.", stale);
      const seq = ++this.seq;
      const revisions: Record<string, string | null> = {};
      const paths: string[] = [];
      for (const c of body.changes) {
        if (c.from !== undefined) {
          const old = v.notes.get(c.from)!;
          v.notes.delete(c.from);
          revisions[c.from] = null;
          v.notes.set(c.path, { content: c.content ?? old.content, rev: `r${seq}` });
          revisions[c.path] = `r${seq}`;
          paths.push(c.from, c.path);
        } else if (c.delete) {
          v.notes.delete(c.path);
          revisions[c.path] = null;
          paths.push(c.path);
        } else {
          v.notes.set(c.path, { content: c.content!, rev: `r${seq}` });
          revisions[c.path] = `r${seq}`;
          paths.push(c.path);
        }
      }
      v.history.push({ seq, paths, summary: body.summary ?? "Synced from Obsidian", trigger: "obsidian" });
      return json(200, { change_id: `ch${seq}`, revisions, search_updated: true });
    }
    return refuse(404, "not_found", "There is no such sync address.");
  }
}

/** A vault in memory. mtimes come from a counter, so every write is a new mtime. */
export class MemoryFiles implements LocalFiles {
  readonly files = new Map<string, { bytes: Uint8Array; mtime: number }>();
  readonly folders = new Set<string>();
  private clock = 1000;
  /** Throws on the next write to this path (a name this device can't save). */
  failWrite: string | null = null;

  put(path: string, text: string | Uint8Array): LocalStat {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : text;
    this.files.set(path, { bytes, mtime: ++this.clock });
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) this.folders.add(path.slice(0, i));
    return this.stat(path)!;
  }

  text(path: string): string | undefined {
    const f = this.files.get(path);
    return f ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(f.bytes) : undefined;
  }

  delete(path: string): void {
    this.files.delete(path);
  }

  /** As Obsidian does on a rename: the file moves; main.ts records it for the engine. */
  move(from: string, to: string): void {
    const f = this.files.get(from)!;
    this.files.delete(from);
    this.files.set(to, f);
  }

  list(): LocalStat[] {
    return [...this.files.keys()].map((p) => this.stat(p)!);
  }
  stat(path: string): LocalStat | null {
    const f = this.files.get(path);
    return f ? { path, mtime: f.mtime, size: f.bytes.length } : null;
  }
  isFolder(path: string): boolean {
    return this.folders.has(path);
  }
  async read(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`no file ${path}`);
    return f.bytes;
  }
  async write(path: string, bytes: Uint8Array): Promise<LocalStat> {
    if (this.failWrite === path) throw new Error("bad name");
    return this.put(path, bytes);
  }
  async trash(path: string): Promise<void> {
    const f = this.files.get(path)!;
    this.files.delete(path);
    this.files.set(`.trash/${path.split("/").pop()}`, f);
  }
}

class Box implements SecretBox {
  value: string | null = null;
  read() {
    return this.value;
  }
  write(v: string | null) {
    this.value = v;
  }
}

/** A signed-in device against a fake install holding a fake wiki: the engine's Remote over real HTTP code. */
export async function signedInWiki(email = "ana@example.com") {
  const install = new FakeInstall();
  const wiki = new FakeWiki();
  install.sync = (r, who) => wiki.handle(r, who);
  const session = new Session(install.http, new Box());
  const ep = await discover(install.http, ORIGIN);
  const { url, pending } = await begin(ORIGIN, ep, await register(install.http, ep, "Obsidian on Mac"));
  const tokens = await exchange(install.http, pending, install.approve(url, email).code);
  session.save({ origin: ORIGIN, clientId: pending.clientId, tokenEndpoint: ep.token, ...tokens, email });
  return { install, wiki, api: new SyncApi(session) };
}
