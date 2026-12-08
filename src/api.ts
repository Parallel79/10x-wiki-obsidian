/**
 * The sync API (10x Wiki D91), as this device. Answers are checked for shape;
 * anything unexpected is a ServerError, never a crash.
 */
import { ServerError } from "./http";
import type { Session } from "./session";

export type Role = "viewer" | "contributor" | "admin";

export interface RemoteVault {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly personal: boolean;
  readonly role: Role;
}

export interface Feed {
  readonly cursor: string;
  /** Every note is listed (no cursor, or too many changes since it); absent ones are gone. */
  readonly full: boolean;
  /** Revision now; null when deleted. */
  readonly notes: ReadonlyMap<string, string | null>;
}

export interface RemoteNote {
  readonly path: string;
  readonly content: string;
  readonly revision: string;
}

/** One note in a save (D91): content, a delete, or a rename (`from`). */
export interface Change {
  readonly path: string;
  readonly content?: string;
  readonly delete?: true;
  readonly from?: string;
  /** null for a new note. */
  readonly base: string | null;
}

export interface Saved {
  readonly changeId: string;
  /** New revision by note path; null for a deleted or renamed-away note. */
  readonly revisions: ReadonlyMap<string, string | null>;
}

/** The read and save limits: the server allows more; these keep each call small (7.3). */
export const LIMITS = { readPaths: 100, saveNotes: 20, saveBytes: 1024 * 1024 } as const;

const bad = () => new ServerError(200, "bad_answer", "Your 10x Wiki gave an answer this plugin doesn't understand.");
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const ROLES = new Set<unknown>(["viewer", "contributor", "admin"]);

export class SyncApi {
  constructor(private readonly session: Session) {}

  async vaults(): Promise<RemoteVault[]> {
    const body = await this.session.call("GET", "/vaults");
    if (!isObj(body) || !Array.isArray(body.vaults)) throw bad();
    return body.vaults.flatMap((v: unknown) =>
      isObj(v) && str(v.id) && str(v.name) && ROLES.has(v.role)
        ? [{ id: v.id, name: v.name, description: str(v.description) ? v.description : "", personal: v.personal === true, role: v.role as Role }]
        : [],
    );
  }

  async changes(vault: string, since: string | null): Promise<Feed> {
    const q = since ? `?since=${encodeURIComponent(since)}` : "";
    const body = await this.session.call("GET", `/${encodeURIComponent(vault)}/changes${q}`);
    if (!isObj(body) || !str(body.cursor) || !Array.isArray(body.notes)) throw bad();
    const notes = new Map<string, string | null>();
    for (const n of body.notes) {
      if (!isObj(n) || !str(n.path) || !(str(n.revision) || n.revision === null)) throw bad();
      notes.set(n.path, n.revision);
    }
    return { cursor: body.cursor, full: body.full === true, notes };
  }

  /** Reads notes in batches, asking again for the ones the install sends `later`. Missing notes are left out. */
  async read(vault: string, paths: readonly string[]): Promise<{ notes: Map<string, RemoteNote>; missing: Set<string> }> {
    const notes = new Map<string, RemoteNote>();
    const missing = new Set<string>();
    let todo = [...new Set(paths)];
    while (todo.length) {
      const batch = todo.slice(0, LIMITS.readPaths);
      todo = todo.slice(LIMITS.readPaths);
      const body = await this.session.call("POST", `/${encodeURIComponent(vault)}/read`, { paths: batch });
      if (!isObj(body) || !Array.isArray(body.notes) || !Array.isArray(body.missing) || !Array.isArray(body.later)) throw bad();
      for (const n of body.notes) {
        if (!isObj(n) || !str(n.path) || !str(n.content) || !str(n.revision)) throw bad();
        notes.set(n.path, { path: n.path, content: n.content, revision: n.revision });
      }
      for (const m of body.missing) if (str(m)) missing.add(m);
      const later = body.later.filter(str);
      // Nothing came back but some are later: the install sent none, so ask for fewer.
      if (later.length && body.notes.length === 0) throw bad();
      todo = [...later, ...todo];
    }
    return { notes, missing };
  }

  async save(vault: string, changes: readonly Change[], summary?: string): Promise<Saved> {
    const body = await this.session.call("POST", `/${encodeURIComponent(vault)}/save`, {
      changes: changes.map((c) => ({
        path: c.path,
        ...(c.content !== undefined ? { content: c.content } : {}),
        ...(c.delete ? { delete: true } : {}),
        ...(c.from !== undefined ? { from: c.from } : {}),
        base_revision: c.base,
      })),
      ...(summary ? { summary } : {}),
    });
    if (!isObj(body) || !str(body.change_id) || !isObj(body.revisions)) throw bad();
    const revisions = new Map<string, string | null>();
    for (const [p, r] of Object.entries(body.revisions)) {
      if (!(str(r) || r === null)) throw bad();
      revisions.set(p, r);
    }
    return { changeId: body.change_id, revisions };
  }
}
