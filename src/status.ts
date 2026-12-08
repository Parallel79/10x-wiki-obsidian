/**
 * What the status bar says (plugin spec 4): Synced · Syncing · Offline (n
 * queued) · n conflicts · Error, plus the sign-in states and a pause that
 * waits for the person.
 */
export type Status =
  | { readonly kind: "signed_out" }
  | { readonly kind: "signing_in" }
  /** Signed in, no vault paired yet. */
  | { readonly kind: "connected"; readonly email: string }
  | { readonly kind: "syncing"; readonly vault: string }
  | { readonly kind: "synced"; readonly vault: string; readonly at: number; readonly notSynced: number; readonly readOnly: boolean }
  | { readonly kind: "conflicts"; readonly vault: string; readonly count: number }
  /** Waiting for the person: held deletions, or a folder that has gone. */
  | { readonly kind: "paused"; readonly message: string }
  | { readonly kind: "offline"; readonly queued: number }
  | { readonly kind: "ended"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export interface StatusView {
  readonly text: string;
  /** The tooltip: the whole story, in plain words. */
  readonly title: string;
  /** Shown in the error colour. */
  readonly problem: boolean;
}

const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function statusView(s: Status): StatusView {
  switch (s.kind) {
    case "signed_out":
      return { text: "10x Wiki: not signed in", title: "Sign in from Settings → 10x Wiki Sync.", problem: false };
    case "signing_in":
      return { text: "10x Wiki: signing in…", title: "Finish signing in in your browser. It hands you back to Obsidian.", problem: false };
    case "connected":
      return { text: "10x Wiki: connected", title: `Signed in as ${s.email}. Pair a folder with a 10x Wiki vault in Settings → 10x Wiki Sync.`, problem: false };
    case "syncing":
      return { text: "10x Wiki: syncing…", title: `Syncing with ${s.vault}.`, problem: false };
    case "synced": {
      const extra = s.notSynced > 0 ? ` ${plural(s.notSynced, "change")} here ${s.notSynced === 1 ? "isn't" : "aren't"} in 10x Wiki: click for the log.` : "";
      return {
        text: s.readOnly ? "10x Wiki: synced (read only)" : "10x Wiki: synced",
        title: `In sync with ${s.vault} at ${time(s.at)}.${s.readOnly ? " You can only read this vault: changes made here stay here." : ""}${extra}`,
        problem: false,
      };
    }
    case "conflicts":
      return { text: `10x Wiki: ${plural(s.count, "conflict")}`, title: `${plural(s.count, "note")} changed here and in ${s.vault}. Both versions are kept. Click to see them.`, problem: true };
    case "paused":
      return { text: "10x Wiki: waiting for you", title: s.message, problem: true };
    case "offline":
      return { text: s.queued > 0 ? `10x Wiki: offline (${s.queued} queued)` : "10x Wiki: offline", title: `Can't reach your 10x Wiki. It will try again.${s.queued > 0 ? ` ${plural(s.queued, "change")} will upload when it can.` : ""}`, problem: true };
    case "ended":
      return { text: "10x Wiki: sign in again", title: s.message, problem: true };
    case "error":
      return { text: "10x Wiki: error", title: s.message, problem: true };
  }
}
