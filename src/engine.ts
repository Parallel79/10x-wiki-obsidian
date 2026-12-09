/**
 * The sync engine (plugin spec 7): one pass at a time, plan then apply.
 *
 * A pass compares three things for every note: the file on disk, what this
 * device last synced (state), and what the server reports. Local changes are
 * found by comparing files with state (mtime and size first, then the hash),
 * so edits made while offline or while Obsidian was closed are never missed:
 * the "queue" is the difference between disk and state, and it survives
 * restarts by construction.
 *
 * Rules that never bend:
 * - Nothing is overwritten that this device hasn't synced: a note changed on
 *   both sides keeps the server's version at its path and this device's
 *   version as a conflict copy beside it (7.5).
 * - Nothing is deleted on disk unless this device synced it and it is
 *   unchanged since; deletes go to Obsidian's trash (P6, 7.7).
 * - More than ten deletions at once wait for the person (7.7).
 */
import { LIMITS, type Change, type Feed, type RemoteNote, type RemoteVault, type Saved } from "./api";
import { OfflineError, ServerError, SignedOutError } from "./http";
import { ALWAYS_EXCLUDED, conflictName, excluder, MAX_NOTE_BYTES, notePathProblem, toLocal, toNote } from "./paths";
import { LOG_SIZE, type NoteState, type PairState } from "./state";
import { decode, encode, hashBytes } from "./text";

/** A file on disk, by its path in the vault. */
export interface LocalStat {
  readonly path: string;
  readonly mtime: number;
  readonly size: number;
}

/** The vault's files, as the engine needs them. Obsidian's Vault API in the plugin; memory in tests. */
export interface LocalFiles {
  /** Every file in the vault, any type. */
  list(): LocalStat[];
  stat(path: string): LocalStat | null;
  isFolder(path: string): boolean;
  read(path: string): Promise<Uint8Array>;
  /** Writes a file, creating its folders; overwrites one that exists. */
  write(path: string, bytes: Uint8Array): Promise<LocalStat>;
  /** Moves a file to Obsidian's trash (the vault's .trash folder). */
  trash(path: string): Promise<void>;
}

/** The sync API calls the engine makes. */
export interface Remote {
  vaults(): Promise<RemoteVault[]>;
  changes(vault: string, since: string | null): Promise<Feed>;
  read(vault: string, paths: readonly string[]): Promise<{ notes: Map<string, RemoteNote>; missing: Set<string> }>;
  save(vault: string, changes: readonly Change[], summary?: string): Promise<Saved>;
}

/** More deletions than this within a minute wait for the person (7.7). */
export const DELETE_GUARD = 10;
const MINUTE = 60_000;
/** The reason a file that isn't a note doesn't sync (T10). */
const ATTACHMENT = "attachments don't sync";

/** Why a pass stopped before the end: shown in the status bar. */
export class PausedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PausedError";
  }
}

/** What a pass did, for the status bar. */
export interface PassReport {
  downloaded: number;
  uploaded: number;
  deletedHere: number;
  deletedThere: number;
  conflicts: number;
  /** Local changes not uploaded yet (read only, refused, or a batch that failed). */
  pending: number;
}

/** The first-pairing dry run (7.6), or any pass's plan, without doing it. */
export interface Preview {
  download: string[];
  upload: string[];
  identical: string[];
  conflicts: string[];
  /** Files in the folder that don't sync, with why. */
  notSynced: { path: string; reason: string }[];
  deleteHere: string[];
  deleteThere: string[];
}

type Op =
  | { kind: "download"; note: string; rev: string; expect: LocalStat | null }
  | { kind: "compare"; note: string; local: LocalStat; rev: string | null }
  | { kind: "trash"; note: string; local: LocalStat }
  | { kind: "forget"; note: string }
  | { kind: "create"; note: string; local: LocalStat }
  | { kind: "edit"; note: string; local: LocalStat; base: string }
  | { kind: "delete"; note: string; base: string }
  | { kind: "rename"; note: string; from: string; local: LocalStat; base: string; changed: boolean };

interface Plan {
  ops: Op[];
  notSynced: { path: string; reason: string }[];
  local: Map<string, LocalStat>;
}

interface Body {
  bytes: Uint8Array;
  hash: string;
  stat: LocalStat;
}

export interface EngineDeps {
  remote: Remote;
  files: LocalFiles;
  /** The vault's config folder (usually .obsidian): never synced. */
  configDir: string;
  now?: () => number;
  /** Called after each change to the state, to save it. */
  persist: (state: PairState) => void;
}

export class Engine {
  private readonly remote: Remote;
  private readonly files: LocalFiles;
  private readonly now: () => number;
  private readonly persist: (state: PairState) => void;
  private readonly configDir: string;
  /** Bytes read during a pass, so a note is read once. */
  private bodies = new Map<string, Body>();

  constructor(
    readonly state: PairState,
    deps: EngineDeps,
  ) {
    this.remote = deps.remote;
    this.files = deps.files;
    this.now = deps.now ?? (() => Date.now());
    this.persist = deps.persist;
    this.configDir = deps.configDir;
  }

  get readOnly(): boolean {
    return this.state.role === "viewer";
  }

  /** Writes to the sync log (the last 200 events; 4, Everyday). */
  log(note: string, what: string, problem = false): void {
    this.state.log.push({ t: this.now(), note, what, ...(problem ? { problem: true } : {}) });
    if (this.state.log.length > LOG_SIZE) this.state.log.splice(0, this.state.log.length - LOG_SIZE);
  }

  /**
   * The dry run (7.6): what a pass would do now, reading the server's notes
   * where both sides have one, to tell identical from conflicting. Changes
   * nothing, on disk or in state.
   */
  async preview(): Promise<Preview> {
    this.bodies.clear();
    const feed = await this.remote.changes(this.state.vault, this.state.started ? this.state.cursor : null);
    const plan = await this.plan(feed);
    const compares = plan.ops.filter((o): o is Extract<Op, { kind: "compare" }> => o.kind === "compare");
    const { notes } = compares.length ? await this.remote.read(this.state.vault, compares.map((o) => o.note)) : { notes: new Map<string, RemoteNote>() };
    const identical: string[] = [];
    const conflicts: string[] = [];
    for (const o of compares) {
      const r = notes.get(o.note);
      if (!r) continue;
      const body = await this.body(o.note, o.local);
      ((await hashBytes(encode(r.content))) === body.hash ? identical : conflicts).push(o.note);
    }
    const of = (...kinds: Op["kind"][]) => plan.ops.filter((o) => kinds.includes(o.kind)).map((o) => o.note);
    this.bodies.clear();
    return {
      download: of("download"),
      upload: this.readOnly ? [] : of("create", "edit", "rename"),
      identical,
      conflicts,
      notSynced: plan.notSynced,
      deleteHere: of("trash"),
      deleteThere: this.readOnly ? [] : of("delete"),
    };
  }

  /**
   * One pass. With `remote`, asks the server what changed first; without,
   * only uploads local changes (a pass after an edit doesn't need the feed).
   * Throws OfflineError, SignedOutError, ServerError or PausedError; what it
   * did before that is kept.
   */
  async pass(options: { remote: boolean }): Promise<PassReport> {
    const s = this.state;
    const report: PassReport = { downloaded: 0, uploaded: 0, deletedHere: 0, deletedThere: 0, conflicts: 0, pending: 0 };
    if (!s.started) throw new PausedError("Preview the first sync, then start it, in the plugin's settings.");
    if (s.folder !== "" && !this.files.isFolder(s.folder)) {
      throw new PausedError(`The folder "${s.folder}" isn't in this vault any more. Sync is paused so nothing is deleted. Choose the folder again in the plugin's settings.`);
    }
    if (s.held) throw new PausedError(`Waiting for you: ${s.held.notes.length} notes were deleted ${s.held.kind === "local" ? "here" : "in 10x Wiki"}.`);
    this.bodies.clear();
    try {
      const feed = options.remote || s.restore.length ? await this.remote.changes(s.vault, s.cursor) : null;
      const plan = await this.plan(feed);
      this.reportNotSynced(plan.notSynced);
      if (this.holdDeletes(plan)) {
        this.persist(s);
        throw new PausedError(`Waiting for you: ${s.held!.notes.length} notes were deleted ${s.held!.kind === "local" ? "here" : "in 10x Wiki"}.`);
      }
      await this.applyRemote(plan, report);
      if (feed) s.cursor = feed.cursor;
      s.restore = [];
      s.approved = [];
      this.persist(s);
      await this.applyLocal(plan, report);
      // A refused upload can make a conflict copy (resolveStale): send it in this pass too.
      if (!this.readOnly && s.conflicts.some((c) => !s.notes[c.copy] && this.files.stat(toLocal(c.copy, s.folder)) !== null)) {
        await this.applyLocal({ ...plan, ops: [] }, report);
      }
      this.tidyConflicts();
      report.conflicts = s.conflicts.length;
      report.pending = await this.pendingCount();
      this.persist(s);
      return report;
    } finally {
      this.bodies.clear();
    }
  }

  /** The person's answer to held deletions (7.7). */
  answerHeld(remove: boolean): void {
    const held = this.state.held;
    if (!held) return;
    this.state.held = null;
    if (remove) this.state.approved = [...held.notes];
    else if (held.kind === "local") {
      // Keep them in 10x Wiki: fetch them back here.
      this.state.restore = [...new Set([...this.state.restore, ...held.notes])];
      for (const n of held.notes) delete this.state.notes[n];
      this.log("", `Kept ${held.notes.length} notes in 10x Wiki; they are downloaded again.`);
    } else {
      // Keep them here: they are new notes again, uploaded on the next pass.
      for (const n of held.notes) delete this.state.notes[n];
      this.log("", `Kept ${held.notes.length} notes here; they are uploaded to 10x Wiki again.`);
    }
    this.persist(this.state);
  }

  /** Local changes not yet in 10x Wiki: notes changed, added or deleted since they were synced. */
  async pendingCount(): Promise<number> {
    const { local } = this.scan();
    let n = 0;
    for (const [note, stat] of local) {
      const st = this.state.notes[note];
      if (this.state.refused[note]) continue;
      if (!st) n++;
      else if (stat.mtime !== st.mtime || stat.size !== st.size) n++;
    }
    for (const note of Object.keys(this.state.notes)) if (!local.has(note)) n++;
    return n;
  }

  // ── Planning ─────────────────────────────────────────────────────────────

  /** The local notes that sync, by note path, and the files that don't, with why. */
  private scan(): { local: Map<string, LocalStat>; notSynced: { path: string; reason: string }[]; skip: (note: string) => boolean } {
    const s = this.state;
    const excluded = excluder([...ALWAYS_EXCLUDED, ...s.exclude]);
    const local = new Map<string, LocalStat>();
    const notSynced: { path: string; reason: string }[] = [];
    const config = `${this.configDir}/`;
    for (const f of this.files.list()) {
      if (f.path.startsWith(config) || f.path.startsWith(".trash/")) continue;
      const note = toNote(f.path, s.folder);
      if (note === null) continue;
      // Hidden files and folders are skipped without a word, like Obsidian itself.
      if (note.split("/").some((part) => part.startsWith("."))) continue;
      if (excluded(note)) {
        if (note.endsWith(".md")) notSynced.push({ path: f.path, reason: "excluded by your list" });
        continue;
      }
      const problem = notePathProblem(note);
      if (problem) {
        notSynced.push({ path: f.path, reason: /only Markdown/.test(problem) ? ATTACHMENT : problem });
        continue;
      }
      if (local.has(note)) {
        notSynced.push({ path: f.path, reason: "another note has the same name in another Unicode form" });
        continue;
      }
      local.set(note, f);
    }
    return { local, notSynced, skip: (note) => excluded(note) || notePathProblem(note) !== null };
  }

  private async plan(feed: Feed | null): Promise<Plan> {
    const s = this.state;
    const { local, notSynced, skip } = this.scan();
    const ops: Op[] = [];
    const remoteRev = (note: string): string | null | undefined => {
      if (feed?.notes.has(note)) return feed.notes.get(note)!;
      if (s.restore.includes(note)) return undefined; // fetched below
      return feed?.full ? null : undefined;
    };
    const handled = new Set<string>();

    // Renames this device made (7.3): one change on the server.
    for (const [to, from] of Object.entries(s.renames)) {
      const L = local.get(to);
      const old = s.notes[from];
      const valid = L && old && !local.has(from) && !s.notes[to] && !skip(to);
      const r = remoteRev(from);
      if (!valid || (r !== undefined && r !== old.rev)) {
        delete s.renames[to]; // fall back to a create and a delete, or a restore
        continue;
      }
      const body = await this.body(to, L);
      ops.push({ kind: "rename", note: to, from, local: L, base: old.rev, changed: body.hash !== old.hash });
      handled.add(to).add(from);
    }

    const notes = new Set<string>([...local.keys(), ...Object.keys(s.notes), ...(feed ? [...feed.notes.keys()].filter((n) => !skip(n)) : [])]);
    for (const note of s.restore) if (!skip(note)) notes.add(note);
    for (const note of [...notes].sort()) {
      if (handled.has(note)) continue;
      const S = s.notes[note];
      const L = local.get(note) ?? null;
      const R = remoteRev(note);
      if (s.restore.includes(note) && !S) {
        // Fetch it whatever the feed says; a note that's gone is "missing" and dropped.
        ops.push(L ? { kind: "compare", note, local: L, rev: null } : { kind: "download", note, rev: "", expect: null });
        continue;
      }
      if (!S) {
        if (L && (R === undefined || R === null)) ops.push({ kind: "create", note, local: L });
        else if (L && R) ops.push({ kind: "compare", note, local: L, rev: R });
        else if (!L && R) ops.push({ kind: "download", note, rev: R, expect: null });
        continue;
      }
      const localChanged = L ? await this.changed(note, L, S) : true;
      const remoteChanged = R !== undefined && R !== S.rev;
      if (!localChanged && !remoteChanged) continue;
      if (!localChanged) ops.push(R === null ? { kind: "trash", note, local: L! } : { kind: "download", note, rev: R!, expect: L });
      else if (!remoteChanged) ops.push(L ? { kind: "edit", note, local: L, base: S.rev } : { kind: "delete", note, base: S.rev });
      else if (L && R) ops.push({ kind: "compare", note, local: L, rev: R });
      else if (L) {
        // Deleted in 10x Wiki, changed here: keep it, and upload it again as a new note (7.4).
        delete s.notes[note];
        this.log(note, "Deleted in 10x Wiki but changed here: kept, and uploaded again as a new note.");
        ops.push({ kind: "create", note, local: L });
      } else if (R) ops.push({ kind: "download", note, rev: R, expect: null }); // deleted here, changed there: the change wins
      else ops.push({ kind: "forget", note });
    }
    return { ops, notSynced, local };
  }

  /** Whether a synced note changed on disk: mtime and size first, then the hash. */
  private async changed(note: string, L: LocalStat, S: NoteState): Promise<boolean> {
    if (L.mtime === S.mtime && L.size === S.size) return false;
    const body = await this.body(note, L);
    if (body.hash !== S.hash) return true;
    S.mtime = L.mtime; // touched, not changed
    S.size = L.size;
    return false;
  }

  private async body(note: string, L: LocalStat): Promise<Body> {
    const cached = this.bodies.get(note);
    if (cached && cached.stat.mtime === L.mtime && cached.stat.size === L.size) return cached;
    const bytes = await this.files.read(L.path);
    const body = { bytes, hash: await hashBytes(bytes), stat: L };
    this.bodies.set(note, body);
    return body;
  }

  /**
   * Logs each file that doesn't sync once (7.8). Attachments are counted, not
   * listed: there can be tens of thousands, and the state is saved often.
   */
  private reportNotSynced(list: { path: string; reason: string }[]): void {
    const now: Record<string, string> = {};
    let attachments = 0;
    for (const { path, reason } of list) {
      if (reason === ATTACHMENT) {
        attachments++;
        continue;
      }
      now[path] = reason;
      if (this.state.reported[path] !== reason) this.log(path, `Not synced: ${reason}.`);
    }
    if (attachments > 0 && attachments !== this.state.attachments) {
      this.log("", `Not synced: ${attachments === 1 ? "1 attachment" : `${attachments} attachments`} (files that aren't Markdown notes). They stay on this device.`);
    }
    this.state.reported = now;
    this.state.attachments = attachments;
  }

  /** Holds deletions over the guard for the person's answer (7.7). True when held. */
  private holdDeletes(plan: Plan): boolean {
    const s = this.state;
    const recent = s.deletedAt.filter((t) => this.now() - t < MINUTE);
    s.deletedAt = recent;
    const approved = new Set(s.approved);
    const remote = plan.ops.filter((o) => o.kind === "trash" && !approved.has(o.note)).map((o) => o.note);
    const local = this.readOnly ? [] : plan.ops.filter((o) => o.kind === "delete" && !approved.has(o.note)).map((o) => o.note);
    for (const [kind, notes] of [["remote", remote], ["local", local]] as const) {
      if (notes.length > 0 && notes.length + recent.length > DELETE_GUARD) {
        s.held = { kind, notes };
        this.log("", `Paused: ${notes.length} notes were deleted ${kind === "local" ? "here" : "in 10x Wiki"}. Waiting for you to confirm.`, true);
        return true;
      }
    }
    return false;
  }

  // ── Server → this device ─────────────────────────────────────────────────

  private async applyRemote(plan: Plan, report: PassReport): Promise<void> {
    const s = this.state;
    const wanted = plan.ops.filter((o) => o.kind === "download" || o.kind === "compare").map((o) => o.note);
    const { notes, missing } = wanted.length ? await this.remote.read(s.vault, wanted) : { notes: new Map<string, RemoteNote>(), missing: new Set<string>() };
    const taken = new Set([...plan.local.keys()].map((n) => n.toLowerCase()));
    for (const op of plan.ops) {
      if (op.kind === "forget") delete s.notes[op.note];
      else if (op.kind === "trash") {
        const now = this.files.stat(op.local.path);
        const S = s.notes[op.note];
        if (!now || !S || now.mtime !== op.local.mtime || now.size !== op.local.size) continue; // changed meanwhile: next pass decides
        await this.files.trash(op.local.path);
        delete s.notes[op.note];
        s.deletedAt.push(this.now());
        report.deletedHere++;
        this.log(op.note, "Deleted in 10x Wiki: moved to Obsidian's trash here.");
      } else if (op.kind === "download" || op.kind === "compare") {
        const r = notes.get(op.note);
        if (!r) {
          if (missing.has(op.note) && op.kind === "compare") {
            // Gone from the server since the feed: this device's copy is new again.
            delete s.notes[op.note];
          }
          continue;
        }
        if (op.kind === "download") {
          // The file's own name: on macOS it may be the decomposed form of the note's NFC name.
          const path = plan.local.get(op.note)?.path ?? toLocal(op.note, s.folder);
          const now = this.files.stat(path);
          // A file appeared or changed since the plan: treat it as a conflict instead of overwriting it.
          if (now && (!op.expect || now.mtime !== op.expect.mtime || now.size !== op.expect.size)) {
            if (await this.conflict(op.note, now, r, report)) report.downloaded++;
            continue;
          }
          if (!now && taken.has(op.note.toLowerCase())) {
            this.log(op.note, "Not synced: another note here has the same name with different capitals.", true);
            continue;
          }
          if (!(await this.writeRemote(op.note, r, path))) continue;
          taken.add(op.note.toLowerCase());
          report.downloaded++;
          this.log(op.note, now ? "Updated from 10x Wiki." : "Downloaded from 10x Wiki.");
        } else {
          const now = this.files.stat(op.local.path) ?? op.local;
          await this.conflict(op.note, now, r, report);
        }
      }
    }
  }

  /** Writes the server's version of a note to disk and records it as synced. */
  private async writeRemote(note: string, r: RemoteNote, path = toLocal(note, this.state.folder)): Promise<boolean> {
    const bytes = encode(r.content);
    try {
      const stat = await this.files.write(path, bytes);
      this.state.notes[note] = { rev: r.revision, hash: await hashBytes(bytes), mtime: stat.mtime, size: stat.size };
      return true;
    } catch {
      this.log(note, "Not synced: this device can't save a file with that name.", true);
      return false;
    }
  }

  /**
   * Both sides have the note. Identical: synced. Different: the server's
   * version stays at the path and this device's goes to a conflict copy
   * beside it (7.5). True when something was written.
   */
  private async conflict(note: string, L: LocalStat, r: RemoteNote, report: PassReport): Promise<boolean> {
    const s = this.state;
    const body = await this.body(note, L);
    if ((await hashBytes(encode(r.content))) === body.hash) {
      s.notes[note] = { rev: r.revision, hash: body.hash, mtime: L.mtime, size: L.size };
      return false;
    }
    const copy = conflictName(note, new Date(this.now()), (n) => this.files.stat(toLocal(n, s.folder)) !== null);
    await this.files.write(toLocal(copy, s.folder), body.bytes);
    if (!(await this.writeRemote(note, r, L.path))) return false;
    s.conflicts.push({ copy, note, at: this.now() });
    report.conflicts++;
    this.log(note, `Changed here and in 10x Wiki: 10x Wiki's version is kept here, and yours is in "${copy.split("/").pop()}".`, true);
    return true;
  }

  // ── This device → server ─────────────────────────────────────────────────

  private async applyLocal(plan: Plan, report: PassReport): Promise<void> {
    const s = this.state;
    const ups = plan.ops.filter((o): o is Extract<Op, { kind: "create" | "edit" | "delete" | "rename" }> => ["create", "edit", "delete", "rename"].includes(o.kind));
    // Conflict copies written this pass are new notes too.
    for (const c of s.conflicts) {
      const path = toLocal(c.copy, s.folder);
      const stat = this.files.stat(path);
      if (stat && !s.notes[c.copy] && !ups.some((u) => u.note === c.copy) && notePathProblem(c.copy) === null) ups.push({ kind: "create", note: c.copy, local: stat });
    }
    if (ups.length === 0) return;
    if (this.readOnly) {
      await this.keepLocal(ups);
      return;
    }
    const changes: { op: (typeof ups)[number]; change: Change; size: number }[] = [];
    for (const op of ups) {
      if (op.kind === "delete") {
        changes.push({ op, change: { path: op.note, delete: true, base: op.base }, size: 0 });
        continue;
      }
      const body = await this.body(op.note, op.local);
      const refused = s.refused[op.note];
      if (refused && refused.hash === body.hash) continue; // still refused; shown in the log once
      delete s.refused[op.note];
      if (body.bytes.length > MAX_NOTE_BYTES) {
        this.refuse(op.note, body.hash, `larger than 10x Wiki's limit of ${MAX_NOTE_BYTES / 1024} KB`);
        continue;
      }
      const text = decode(body.bytes);
      if (text === null) {
        this.refuse(op.note, body.hash, "it isn't UTF-8 text");
        continue;
      }
      if (op.kind === "rename") changes.push({ op, change: { path: op.note, from: op.from, base: op.base, ...(op.changed ? { content: text } : {}) }, size: op.changed ? body.bytes.length : 0 });
      else changes.push({ op, change: { path: op.note, content: text, base: op.kind === "edit" ? op.base : null }, size: body.bytes.length });
    }
    // Batches of up to 20 notes or 1 MB (7.3).
    let batch: typeof changes = [];
    let bytes = 0;
    const batches: (typeof changes)[] = [];
    for (const c of changes) {
      if (batch.length && (batch.length >= LIMITS.saveNotes || bytes + c.size > LIMITS.saveBytes)) {
        batches.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(c);
      bytes += c.size;
    }
    if (batch.length) batches.push(batch);
    for (const b of batches) {
      if (this.readOnly) break;
      await this.upload(b, report);
      this.persist(s);
    }
  }

  /** Uploads one batch; a refusal about some notes is handled and the rest sent again. */
  private async upload(batch: { op: Extract<Op, { kind: "create" | "edit" | "delete" | "rename" }>; change: Change; size: number }[], report: PassReport): Promise<void> {
    const s = this.state;
    if (batch.length === 0) return;
    let saved: Saved;
    try {
      saved = await this.remote.save(s.vault, batch.map((b) => b.change));
    } catch (error) {
      if (!(error instanceof ServerError)) throw error;
      const about = new Set(error.paths);
      const hit = batch.filter((b) => about.has(b.change.path) || (b.change.from !== undefined && about.has(b.change.from)));
      if (error.code === "read_only") {
        s.role = "viewer";
        this.log("", "You can only read this vault now: local changes stay here.", true);
        return;
      }
      if (error.status === 413 && batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        await this.upload(batch.slice(0, half), report);
        await this.upload(batch.slice(half), report);
        return;
      }
      if (error.status === 413) {
        const b = batch[0]!;
        if (b.op.kind !== "delete") this.refuse(b.op.note, (await this.body(b.op.note, b.op.local)).hash, "too large for 10x Wiki");
        return;
      }
      // A refusal that names no note in the batch is about the batch: stop, and try again later.
      if (hit.length === 0) throw error;
      if (error.code === "bad_format") {
        for (const b of hit) {
          if (b.op.kind === "delete") continue;
          this.refuse(b.op.note, (await this.body(b.op.note, b.op.local)).hash, `10x Wiki refused it: ${reasonFor(error.message, b.change.path)}`);
        }
      } else if (error.code === "stale" || error.code === "not_found") {
        await this.resolveStale(hit, report);
      } else throw error;
      await this.upload(batch.filter((b) => !hit.includes(b)), report);
      return;
    }
    for (const b of batch) {
      const op = b.op;
      if (op.kind === "delete") {
        delete s.notes[op.note];
        s.deletedAt.push(this.now());
        report.deletedThere++;
        this.log(op.note, "Deleted here: deleted in 10x Wiki too.");
        continue;
      }
      const rev = saved.revisions.get(op.note);
      if (!rev) continue;
      const body = await this.body(op.note, op.local);
      s.notes[op.note] = { rev, hash: body.hash, mtime: op.local.mtime, size: op.local.size };
      if (op.kind === "rename") {
        delete s.notes[op.from];
        delete s.renames[op.note];
        this.log(op.note, `Renamed from "${op.from}" in 10x Wiki too.`);
      } else this.log(op.note, op.kind === "create" ? "Uploaded to 10x Wiki." : "Changes uploaded to 10x Wiki.");
      report.uploaded++;
    }
  }

  /**
   * The server changed these notes since this device synced them. Fetch its
   * version: a deleted-here note comes back, a changed one becomes a conflict
   * copy, a rename falls back to a new note (the old one comes back on the
   * next pass).
   */
  private async resolveStale(hit: { op: Extract<Op, { kind: "create" | "edit" | "delete" | "rename" }> }[], report: PassReport): Promise<void> {
    const s = this.state;
    for (const { op } of hit) {
      if (op.kind === "rename") {
        delete s.renames[op.note];
        this.log(op.note, `Couldn't rename "${op.from}" in 10x Wiki (it changed there): uploaded as a new note instead.`);
        continue;
      }
      const { notes } = await this.remote.read(s.vault, [op.note]);
      const r = notes.get(op.note);
      if (op.kind === "delete") {
        if (r && (await this.writeRemote(op.note, r))) this.log(op.note, "Deleted here but changed in 10x Wiki: downloaded again.");
        else delete s.notes[op.note];
        continue;
      }
      if (!r) {
        delete s.notes[op.note]; // deleted there: a new note next pass
        continue;
      }
      await this.conflict(op.note, this.files.stat(op.local.path) ?? op.local, r, report);
    }
  }

  private refuse(note: string, hash: string, reason: string): void {
    this.state.refused[note] = { hash, reason };
    this.log(note, `Not synced: ${reason}.`, true);
  }

  /** A viewer's local changes stay local (T8), each logged once. */
  private async keepLocal(ups: Extract<Op, { kind: "create" | "edit" | "delete" | "rename" }>[]): Promise<void> {
    const s = this.state;
    for (const op of ups) {
      if (op.kind === "delete") {
        // A viewer can't delete in 10x Wiki: the note comes back on the next pass.
        delete s.notes[op.note];
        s.restore = [...new Set([...s.restore, op.note])];
        this.log(op.note, "You can only read this vault, so the note is downloaded again.", true);
        continue;
      }
      const body = await this.body(op.note, op.local);
      if (s.refused[op.note]?.hash === body.hash) continue;
      this.refuse(op.note, body.hash, "you can only read this vault, so your change stays on this device");
    }
  }

  /** A conflict is resolved when its copy is gone (the person deleted or renamed it). */
  private tidyConflicts(): void {
    const s = this.state;
    s.conflicts = s.conflicts.filter((c) => this.files.stat(toLocal(c.copy, s.folder)) !== null);
  }
}

/** The server's words about one note, from a refusal that lists several ("- memory/a.md: holds …"). */
function reasonFor(message: string, note: string): string {
  const key = `${note}: `;
  const line = message.split("\n").find((l) => l.includes(key));
  return (line ? line.slice(line.indexOf(key) + key.length) : message).trim().replace(/\.$/, "");
}

export { OfflineError, ServerError, SignedOutError };
