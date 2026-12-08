/**
 * When passes run (plugin spec 4, 7.7, Q2): one at a time; an upload-only
 * pass a few seconds after local edits; a full pass every minute while
 * Obsidian is in front and when it comes back to the front; backing off
 * after network errors (5 s, 30 s, 2 min, then every 5 min).
 */
import { type Engine, OfflineError, PausedError, ServerError, SignedOutError } from "./engine";
import type { Status } from "./status";

export const EDIT_DELAY_MS = 5_000;
export const BACKOFF_MS = [5_000, 30_000, 120_000, 300_000] as const;

/** How long to wait after the nth network failure in a row (1-based). */
export const backoff = (failures: number): number => BACKOFF_MS[Math.min(Math.max(failures, 1), BACKOFF_MS.length) - 1]!;

export interface Timers {
  set(fn: () => void, ms: number): number;
  clear(id: number): void;
  now(): number;
}

export interface RunnerDeps {
  engine: () => Engine | null;
  status: (s: Status) => void;
  /** The pass stopped to ask about deletions (7.7). */
  held: () => void;
  /** The sign-in ended: stop until the person signs in again. */
  signedOut: (message: string) => void;
  timers: Timers;
}

export class SyncRunner {
  private timer: number | null = null;
  private due = Infinity;
  private wantRemote = false;
  private running: Promise<void> | null = null;
  private again = false;
  private failures = 0;
  private stopped = false;

  constructor(private readonly deps: RunnerDeps) {}

  /** Asks for a pass: "remote" checks the server too; "local" only uploads. */
  request(kind: "local" | "remote", delayMs = 0): void {
    if (this.stopped) return;
    if (kind === "remote") this.wantRemote = true;
    if (this.running) {
      this.again = true;
      return;
    }
    // While backing off, an edit doesn't bring the next try forward.
    if (this.failures > 0 && delayMs < this.due - this.deps.timers.now()) return;
    this.schedule(delayMs);
  }

  /** A pass now, whatever the backoff (the "Sync now" command). Resolves when it ends. */
  async now(): Promise<void> {
    this.stopped = false;
    this.failures = 0;
    this.wantRemote = true;
    if (this.running) {
      this.again = true;
      await this.running;
      return;
    }
    this.cancel();
    await this.run();
  }

  start(): void {
    this.stopped = false;
    this.failures = 0;
    this.request("remote");
  }

  /** Stops scheduling passes; one already running finishes. */
  stop(): void {
    this.stopped = true;
    this.cancel();
    this.wantRemote = false;
    this.again = false;
  }

  /** Resolves when no pass is running. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private schedule(delayMs: number): void {
    const at = this.deps.timers.now() + delayMs;
    if (this.timer !== null && at >= this.due) return;
    this.cancel();
    this.due = at;
    this.timer = this.deps.timers.set(() => {
      this.timer = null;
      this.due = Infinity;
      void this.run();
    }, delayMs);
  }

  private cancel(): void {
    if (this.timer !== null) this.deps.timers.clear(this.timer);
    this.timer = null;
    this.due = Infinity;
  }

  private run(): Promise<void> {
    if (this.running) return this.running;
    this.running = this.pass().finally(() => {
      this.running = null;
      if (this.again && !this.stopped) {
        this.again = false;
        this.schedule(0);
      }
    });
    return this.running;
  }

  private async pass(): Promise<void> {
    const engine = this.deps.engine();
    if (!engine || this.stopped) return;
    const remote = this.wantRemote;
    this.wantRemote = false;
    const vault = engine.state.vaultName;
    this.deps.status({ kind: "syncing", vault });
    try {
      const report = await engine.pass({ remote });
      this.failures = 0;
      this.deps.status(
        report.conflicts > 0
          ? { kind: "conflicts", vault, count: report.conflicts }
          : { kind: "synced", vault, at: this.deps.timers.now(), notSynced: report.pending, readOnly: engine.readOnly },
      );
    } catch (error) {
      if (error instanceof PausedError) {
        this.deps.status({ kind: "paused", message: error.message });
        if (engine.state.held) this.deps.held();
      } else if (error instanceof SignedOutError) {
        this.stop();
        this.deps.signedOut(error.message);
      } else if (error instanceof OfflineError) {
        this.failures++;
        this.deps.status({ kind: "offline", queued: await engine.pendingCount().catch(() => 0) });
        this.wantRemote = true;
        this.schedule(backoff(this.failures));
      } else if (error instanceof ServerError) {
        this.failures++;
        this.deps.status({ kind: "error", message: error.message });
        this.wantRemote = true;
        this.schedule(error.retryAfter !== null ? Math.max(error.retryAfter * 1000, backoff(this.failures)) : backoff(this.failures));
      } else {
        this.failures++;
        console.error("10x Wiki Sync: a sync pass failed", error);
        this.deps.status({ kind: "error", message: "Sync stopped on an unexpected problem. It will try again; the log may say more." });
        this.wantRemote = true;
        this.schedule(backoff(this.failures));
      }
    }
  }
}
