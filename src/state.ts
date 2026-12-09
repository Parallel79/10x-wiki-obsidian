/**
 * What this device last synced, per note (plugin spec 7.2), and the pairing.
 *
 * Kept in its own file in the plugin's folder, named for this device
 * (`sync-<device key>.json`), not in data.json: when .obsidian/ is synced
 * between devices, each device reads only its own file, and a copy from
 * another device is never taken for this one's (it would claim notes are
 * synced that this device never saw).
 */
import type { Role } from "./api";
import { parseJson } from "./http";

export interface NoteState {
  /** The server's revision when this device last synced the note. */
  rev: string;
  /** SHA-256 of the bytes on disk then. */
  hash: string;
  /** The file's mtime and size then: unchanged ones aren't hashed again. */
  mtime: number;
  size: number;
}

export interface ConflictCopy {
  /** The copy holding this device's version. */
  copy: string;
  /** The note it was in conflict with, which holds the server's version. */
  note: string;
  at: number;
}

export interface LogEntry {
  t: number;
  /** A note path, or "" for the whole vault. */
  note: string;
  what: string;
  problem?: boolean;
}

export interface PairState {
  v: 1;
  /** This device's key; a state with another key was copied from elsewhere. */
  device: string;
  origin: string;
  vault: string;
  vaultName: string;
  role: Role;
  /** The local folder, relative to the vault; "" is the whole vault. */
  folder: string;
  /** Exclusion patterns (paths.excluder). */
  exclude: string[];
  /** The person saw the preview and started sync (4, Pair step 4). */
  started: boolean;
  cursor: string | null;
  notes: Record<string, NoteState>;
  /** Renames waiting to upload: new note → old note (7.3). */
  renames: Record<string, string>;
  conflicts: ConflictCopy[];
  /** Notes the server refused, until their content changes. */
  refused: Record<string, { hash: string; reason: string }>;
  /** Deletions waiting for the person's answer (7.7). */
  held: { kind: "local" | "remote"; notes: string[] } | null;
  /** Deletions the person approved, applied by the next pass. */
  approved: string[];
  /** Notes to fetch again from the server (the person chose to keep them). */
  restore: string[];
  /** When recent deletions were applied, for the one-minute window. */
  deletedAt: number[];
  /** Files already reported as not synced, with the reason, so each is logged once. */
  reported: Record<string, string>;
  /**
   * How many attachments (files that aren't notes) were last reported. They
   * are counted, not listed: a vault can hold tens of thousands, and this
   * file is written several times a pass.
   */
  attachments: number;
  log: LogEntry[];
}

export const LOG_SIZE = 200;

export function newState(fields: Pick<PairState, "device" | "origin" | "vault" | "vaultName" | "role" | "folder" | "exclude">): PairState {
  return { v: 1, ...fields, started: false, cursor: null, notes: {}, renames: {}, conflicts: [], refused: {}, held: null, approved: [], restore: [], deletedAt: [], reported: {}, attachments: 0, log: [] };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * Reads a saved state. Anything malformed in the per-note record drops that
 * note's record only (it is then treated as never synced: first-pairing
 * rules, 7.6). An unreadable file, or one from another device, gives null.
 */
export function parseState(text: string | null, device: string): PairState | null {
  const v = text ? parseJson(text) : null;
  if (!isObj(v) || v.v !== 1 || v.device !== device) return null;
  const { origin, vault, vaultName, role, folder } = v;
  if (typeof origin !== "string" || typeof vault !== "string" || typeof vaultName !== "string" || typeof folder !== "string") return null;
  if (role !== "viewer" && role !== "contributor" && role !== "admin") return null;
  const notes: Record<string, NoteState> = {};
  if (isObj(v.notes)) {
    for (const [k, n] of Object.entries(v.notes)) {
      if (isObj(n) && typeof n.rev === "string" && typeof n.hash === "string" && /^[0-9a-f]{64}$/.test(n.hash) && typeof n.mtime === "number" && typeof n.size === "number") {
        notes[k] = { rev: n.rev, hash: n.hash, mtime: n.mtime, size: n.size };
      }
    }
  }
  const renames: Record<string, string> = {};
  if (isObj(v.renames)) for (const [k, o] of Object.entries(v.renames)) if (typeof o === "string") renames[k] = o;
  const refused: Record<string, { hash: string; reason: string }> = {};
  if (isObj(v.refused)) for (const [k, r] of Object.entries(v.refused)) if (isObj(r) && typeof r.hash === "string" && typeof r.reason === "string") refused[k] = { hash: r.hash, reason: r.reason };
  const reported: Record<string, string> = {};
  if (isObj(v.reported)) for (const [k, r] of Object.entries(v.reported)) if (typeof r === "string") reported[k] = r;
  const held = isObj(v.held) && (v.held.kind === "local" || v.held.kind === "remote") ? { kind: v.held.kind as "local" | "remote", notes: strs(v.held.notes) } : null;
  return {
    v: 1,
    device,
    origin,
    vault,
    vaultName,
    role,
    folder,
    exclude: strs(v.exclude),
    started: v.started === true,
    cursor: typeof v.cursor === "string" ? v.cursor : null,
    notes,
    renames,
    conflicts: Array.isArray(v.conflicts)
      ? v.conflicts.flatMap((c: unknown) => (isObj(c) && typeof c.copy === "string" && typeof c.note === "string" ? [{ copy: c.copy, note: c.note, at: typeof c.at === "number" ? c.at : 0 }] : []))
      : [],
    refused,
    held,
    approved: strs(v.approved),
    restore: strs(v.restore),
    deletedAt: Array.isArray(v.deletedAt) ? v.deletedAt.filter((x): x is number => typeof x === "number") : [],
    reported,
    attachments: typeof v.attachments === "number" && Number.isInteger(v.attachments) && v.attachments >= 0 ? v.attachments : 0,
    log: Array.isArray(v.log)
      ? v.log.flatMap((e: unknown) => (isObj(e) && typeof e.t === "number" && typeof e.note === "string" && typeof e.what === "string" ? [{ t: e.t, note: e.note, what: e.what, ...(e.problem === true ? { problem: true } : {}) }] : [])).slice(-LOG_SIZE)
      : [],
  };
}
