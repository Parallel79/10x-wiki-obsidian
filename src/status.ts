/**
 * What the status bar says (plugin spec 4). Stage O1 knows only the sign-in;
 * syncing, queued and conflict counts arrive with the sync engine.
 */
export type Status =
  | { readonly kind: "signed_out" }
  | { readonly kind: "signing_in" }
  | { readonly kind: "connected"; readonly email: string }
  | { readonly kind: "offline" }
  | { readonly kind: "ended"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export interface StatusView {
  readonly text: string;
  /** The tooltip: the whole story, in plain words. */
  readonly title: string;
  /** Shown in the error colour. */
  readonly problem: boolean;
}

export function statusView(s: Status): StatusView {
  switch (s.kind) {
    case "signed_out":
      return { text: "10x Wiki: not signed in", title: "Sign in from Settings → 10x Wiki Sync.", problem: false };
    case "signing_in":
      return { text: "10x Wiki: signing in…", title: "Finish signing in in your browser. It hands you back to Obsidian.", problem: false };
    case "connected":
      return { text: "10x Wiki: connected", title: `Signed in as ${s.email}.`, problem: false };
    case "offline":
      return { text: "10x Wiki: offline", title: "Can't reach your 10x Wiki. It will try again.", problem: true };
    case "ended":
      return { text: "10x Wiki: sign in again", title: s.message, problem: true };
    case "error":
      return { text: "10x Wiki: error", title: s.message, problem: true };
  }
}
