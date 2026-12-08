/**
 * Which files sync, and under what name (plugin spec 7.1, 7.8).
 *
 * A note's id on both sides is its path relative to the paired folder, in
 * Unicode NFC (macOS may hand names over decomposed). The server's rules
 * (10x Wiki D91) are mirrored here, so a note the server would refuse is
 * reported as "not synced" before it is sent, instead of failing a batch.
 */

/** The server caps a page's path at 300 characters including "memory/". */
const MAX_NOTE_PATH = 300 - "memory/".length;
/** Notes at the top of the folder that 10x Wiki generates; never synced (P3). */
const RESERVED = new Set(["index.md", "log.md"]);
/** A page's size cap on the server (10x Wiki MAX_PAGE_BYTES). */
export const MAX_NOTE_BYTES = 256 * 1024;

/** Why a note path can't sync, in plain words, or null. Same rules as the server's notePathProblem. */
export function notePathProblem(path: string): string | null {
  if (path === "") return "it has no name";
  if (RESERVED.has(path)) return `${path} at the top of the folder is made by 10x Wiki, so a note with that name doesn't sync`;
  if (!path.toLowerCase().endsWith(".md")) return "only Markdown notes sync";
  if (!path.endsWith(".md")) return "its name must end in .md, in lower case";
  if (path.length > MAX_NOTE_PATH) return `its path is longer than ${MAX_NOTE_PATH} characters`;
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return "its name has a backslash or a control character";
  if (/[\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u.test(path)) return "its name has an invisible character or an unusual space";
  if (path.split("/").some((p) => p === "" || p === "." || p === ".." || p.startsWith("."))) return "it is in a hidden folder, or its name starts with a dot";
  return null;
}

/** A local path's note id (relative to the folder, NFC), or null when it is outside the folder. */
export function toNote(localPath: string, folder: string): string | null {
  if (folder === "") return localPath.normalize("NFC");
  return localPath.startsWith(`${folder}/`) ? localPath.slice(folder.length + 1).normalize("NFC") : null;
}

/** Where a note lives in the vault. */
export const toLocal = (note: string, folder: string) => (folder === "" ? note : `${folder}/${note}`);

/** A folder as the person types it: no leading or trailing slash; "" or "/" is the whole vault. */
export function cleanFolder(input: string): string {
  return input.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
}

/**
 * Exclusion patterns, one per line, relative to the paired folder:
 * `Journal/**` (a folder and everything in it), `*.excalidraw.md`, `Drafts/?-*.md`.
 * `*` and `?` stay within one folder; `**` crosses folders. A pattern with
 * no slash matches the file name anywhere.
 */
export function excluder(patterns: readonly string[]): (note: string) => boolean {
  const tests = patterns
    .map((p) => p.trim())
    .filter((p) => p !== "" && !p.startsWith("#"))
    .map((p) => {
      const pattern = p.replace(/^\/+/, "").replace(/\/$/, "/**");
      const anywhere = !pattern.includes("/");
      let re = "";
      for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i]!;
        if (c === "*" && pattern[i + 1] === "*") {
          re += pattern[i + 2] === "/" ? "(?:.*/)?" : ".*";
          i += pattern[i + 2] === "/" ? 2 : 1;
        } else if (c === "*") re += "[^/]*";
        else if (c === "?") re += "[^/]";
        else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      }
      return new RegExp(anywhere ? `(?:^|/)${re}$` : `^${re}$`, "u");
    });
  return (note) => tests.some((t) => t.test(note));
}

/** Patterns always excluded, whatever the person lists (7.8). The config folder is added at run time. */
export const ALWAYS_EXCLUDED = [".trash/**"];

/**
 * The name for the local copy kept beside a note in a conflict (7.5):
 * `Plan (conflict 2026-12-08 1432).md`, with a number if that is taken.
 */
export function conflictName(note: string, at: Date, taken: (note: string) => boolean): string {
  const slash = note.lastIndexOf("/");
  const dir = slash < 0 ? "" : note.slice(0, slash + 1);
  const base = note.slice(slash + 1).replace(/\.md$/, "");
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}${pad(at.getMinutes())}`;
  for (let n = 1; ; n++) {
    const name = `${dir}${base} (conflict ${stamp}${n > 1 ? ` ${n}` : ""}).md`;
    if (!taken(name)) return name;
  }
}

/** The note's address in the web app (the "Open in 10x Wiki" command). */
export function webUrl(origin: string, vault: string, note: string): string {
  return `${origin}/b/${encodeURIComponent(vault)}/${`memory/${note}`.split("/").map(encodeURIComponent).join("/")}`;
}
