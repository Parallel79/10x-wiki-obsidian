/**
 * The engine's view of the vault (engine.LocalFiles) through Obsidian's Vault
 * API, which works the same on desktop and mobile. Bytes in and out, so a
 * note round-trips exactly (P4).
 *
 * Obsidian doesn't index hidden folders, so .obsidian/ and .trash/ never
 * appear here at all (T10).
 */
import { normalizePath, TFile, TFolder, type Vault } from "obsidian";
import type { LocalFiles, LocalStat } from "./engine";
import type { TextFiles } from "./store";

const statOf = (f: TFile): LocalStat => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size });

/** An ArrayBuffer holding exactly these bytes. */
function bufferOf(bytes: Uint8Array): ArrayBuffer {
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
    ? bytes.buffer
    : (bytes.slice().buffer as ArrayBuffer);
}

export class VaultFiles implements LocalFiles {
  constructor(private readonly vault: Vault) {}

  list(): LocalStat[] {
    return this.vault.getFiles().map(statOf);
  }

  stat(path: string): LocalStat | null {
    const f = this.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? statOf(f) : null;
  }

  isFolder(path: string): boolean {
    if (path === "") return true;
    return this.vault.getAbstractFileByPath(path) instanceof TFolder;
  }

  async read(path: string): Promise<Uint8Array> {
    const f = this.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) throw new Error("not a file");
    return new Uint8Array(await this.vault.readBinary(f));
  }

  async write(path: string, bytes: Uint8Array): Promise<LocalStat> {
    const existing = this.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.vault.modifyBinary(existing, bufferOf(bytes));
      const fresh = await this.vault.adapter.stat(path);
      return fresh ? { path, mtime: fresh.mtime, size: fresh.size } : statOf(existing);
    }
    if (existing) throw new Error("a folder has that name");
    const slash = path.lastIndexOf("/");
    if (slash > 0) await this.folder(path.slice(0, slash));
    return statOf(await this.vault.createBinary(path, bufferOf(bytes)));
  }

  /** Obsidian's own trash (the vault's .trash folder), never the system's and never a hard delete (P6). */
  async trash(path: string): Promise<void> {
    const f = this.vault.getAbstractFileByPath(path);
    if (f instanceof TFile) await this.vault.trash(f, false);
  }

  private async folder(path: string): Promise<void> {
    const f = this.vault.getAbstractFileByPath(path);
    if (f instanceof TFolder) return;
    if (f) throw new Error("a file has that folder's name");
    const slash = path.lastIndexOf("/");
    if (slash > 0) await this.folder(path.slice(0, slash));
    await this.vault.createFolder(path);
  }
}

/** The plugin folder's files (the sync state), through the vault's adapter. */
export function pluginFiles(vault: Vault): TextFiles {
  const a = vault.adapter;
  return {
    read: async (path) => ((await a.exists(normalizePath(path))) ? a.read(normalizePath(path)) : null),
    write: (path, text) => a.write(normalizePath(path), text),
    remove: async (path) => {
      if (await a.exists(normalizePath(path))) await a.remove(normalizePath(path));
    },
  };
}
