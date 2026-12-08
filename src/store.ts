/**
 * Saves and loads this device's sync state (state.ts) in the plugin's folder.
 *
 * Each save keeps the one before as a backup, so a file cut short by a crash
 * falls back to the previous save. An older state is safe: a note whose
 * bytes match what the server has counts as synced, and anything else is a
 * conflict, never an overwrite (7.6).
 *
 * If neither file can be read, the pairing (kept in data.json) starts a new
 * state with no per-note record: the first-pairing rules then rebuild it by
 * comparing notes (T11). Notes are never deleted for want of a state.
 */
import { newState, parseState, type PairState } from "./state";

/** The plugin folder's files. Obsidian's DataAdapter in the plugin; memory in tests. */
export interface TextFiles {
  read(path: string): Promise<string | null>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
}

/** What data.json keeps about the pairing: enough to rebuild the state. */
export type Pairing = Pick<PairState, "origin" | "vault" | "vaultName" | "role" | "folder" | "exclude">;

export const pairingOf = (s: PairState): Pairing => ({ origin: s.origin, vault: s.vault, vaultName: s.vaultName, role: s.role, folder: s.folder, exclude: [...s.exclude] });

export type Loaded = { state: PairState; from: "file" | "backup" | "rebuilt" } | null;

export class StateStore {
  readonly path: string;
  readonly backup: string;
  private queue: Promise<void> = Promise.resolve();
  private last: string | null = null;

  constructor(
    private readonly files: TextFiles,
    dir: string,
    private readonly device: string,
  ) {
    this.path = `${dir}/sync-${device}.json`;
    this.backup = `${dir}/sync-${device}.prev.json`;
  }

  async load(pairing: Pairing | null): Promise<Loaded> {
    const main = parseState(await this.files.read(this.path).catch(() => null), this.device);
    if (main) {
      this.last = JSON.stringify(main);
      return { state: main, from: "file" };
    }
    const prev = parseState(await this.files.read(this.backup).catch(() => null), this.device);
    if (prev) return { state: prev, from: "backup" };
    if (!pairing) return null;
    const state = newState({ device: this.device, ...pairing });
    state.started = true;
    return { state, from: "rebuilt" };
  }

  /** Saves a snapshot now; saves run one at a time, in order. */
  save(state: PairState): Promise<void> {
    const text = JSON.stringify(state);
    this.queue = this.queue
      .then(async () => {
        if (text === this.last) return;
        if (this.last !== null) await this.files.write(this.backup, this.last);
        await this.files.write(this.path, text);
        this.last = text;
      })
      .catch((error: unknown) => console.error("10x Wiki Sync: couldn't save the sync state", error));
    return this.queue;
  }

  /** Forgets the state (Unpair). */
  async remove(): Promise<void> {
    await this.queue;
    this.last = null;
    await this.files.remove(this.path).catch(() => {});
    await this.files.remove(this.backup).catch(() => {});
  }
}
