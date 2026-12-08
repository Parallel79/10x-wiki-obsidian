/** The state store (T11) and the pass scheduler (7.7 backoff, Q2). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine, type PassReport } from "./engine";
import { OfflineError, ServerError, SignedOutError } from "./http";
import { backoff, SyncRunner } from "./runner";
import { newState, type PairState } from "./state";
import type { Status } from "./status";
import { type Pairing, pairingOf, StateStore, type TextFiles } from "./store";

class MemoryText implements TextFiles {
  files = new Map<string, string>();
  async read(p: string) {
    return this.files.get(p) ?? null;
  }
  async write(p: string, t: string) {
    this.files.set(p, t);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
}

const pairing: Pairing = { origin: "https://wiki.test", vault: "artifacts:team", vaultName: "Team", role: "contributor", folder: "Wiki", exclude: ["Journal/**"] };
const HASH = "a".repeat(64);

function stateWith(notes: string[]): PairState {
  const s = newState({ device: "dev1", ...pairing });
  s.started = true;
  for (const n of notes) s.notes[n] = { rev: "r1", hash: HASH, mtime: 1, size: 1 };
  return s;
}

describe("StateStore", () => {
  it("saves and loads, in a file named for this device", async () => {
    const files = new MemoryText();
    const store = new StateStore(files, ".obsidian/plugins/10x-wiki-sync", "dev1");
    await store.save(stateWith(["a.md"]));
    expect([...files.files.keys()]).toEqual([".obsidian/plugins/10x-wiki-sync/sync-dev1.json"]);
    const loaded = await new StateStore(files, ".obsidian/plugins/10x-wiki-sync", "dev1").load(pairing);
    expect(loaded).toMatchObject({ from: "file", state: { notes: { "a.md": { rev: "r1" } } } });
  });

  it("a state copied in from another device (synced .obsidian/) isn't this device's", async () => {
    const files = new MemoryText();
    await new StateStore(files, "p", "other").save({ ...stateWith(["a.md"]), device: "other" });
    files.files.set("p/sync-dev1.json", files.files.get("p/sync-other.json")!);
    expect(await new StateStore(files, "p", "dev1").load(null)).toBeNull();
  });

  it("falls back to the save before when the file is cut short", async () => {
    const files = new MemoryText();
    const store = new StateStore(files, "p", "dev1");
    await store.save(stateWith(["a.md"]));
    await store.save(stateWith(["a.md", "b.md"]));
    files.files.set("p/sync-dev1.json", files.files.get("p/sync-dev1.json")!.slice(0, 40));
    const loaded = await new StateStore(files, "p", "dev1").load(pairing);
    expect(loaded!.from).toBe("backup");
    expect(Object.keys(loaded!.state.notes)).toEqual(["a.md"]);
  });

  it("with both files unreadable, rebuilds from the pairing: started, with no per-note record (T11)", async () => {
    const files = new MemoryText();
    files.files.set("p/sync-dev1.json", "{not json");
    files.files.set("p/sync-dev1.prev.json", "");
    const loaded = await new StateStore(files, "p", "dev1").load(pairing);
    expect(loaded!.from).toBe("rebuilt");
    expect(loaded!.state).toMatchObject({ ...pairing, started: true, cursor: null, notes: {} });
    expect(await new StateStore(new MemoryText(), "p", "dev1").load(null)).toBeNull();
  });

  it("saves run in order, and Unpair removes both files", async () => {
    const files = new MemoryText();
    const store = new StateStore(files, "p", "dev1");
    void store.save(stateWith(["a.md"]));
    void store.save(stateWith(["a.md", "b.md"]));
    await store.save(stateWith(["a.md", "b.md", "c.md"]));
    expect(Object.keys(JSON.parse(files.files.get("p/sync-dev1.json")!).notes)).toHaveLength(3);
    expect(Object.keys(JSON.parse(files.files.get("p/sync-dev1.prev.json")!).notes)).toHaveLength(2);
    await store.remove();
    expect(files.files.size).toBe(0);
  });

  it("pairingOf keeps only the pairing", () => {
    expect(pairingOf(stateWith(["a.md"]))).toEqual(pairing);
  });
});

describe("SyncRunner", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const report: PassReport = { downloaded: 0, uploaded: 0, deletedHere: 0, deletedThere: 0, conflicts: 0, pending: 0 };

  function runner(pass: (o: { remote: boolean }) => Promise<PassReport>) {
    const state = stateWith([]);
    const calls: boolean[] = [];
    const engine = {
      state,
      readOnly: false,
      pass: async (o: { remote: boolean }) => {
        calls.push(o.remote);
        return pass(o);
      },
      pendingCount: async () => 3,
    } as unknown as Engine;
    const statuses: Status[] = [];
    const ended: string[] = [];
    const r = new SyncRunner({
      engine: () => engine,
      status: (s) => statuses.push(s),
      held: () => {},
      signedOut: (m) => ended.push(m),
      timers: { set: (fn, ms) => setTimeout(fn, ms) as unknown as number, clear: (id) => clearTimeout(id), now: () => Date.now() },
    });
    return { r, calls, statuses, ended };
  }

  it("backs off 5 s, 30 s, 2 min, then every 5 min", () => {
    expect([1, 2, 3, 4, 5, 9].map(backoff)).toEqual([5_000, 30_000, 120_000, 300_000, 300_000, 300_000]);
  });

  it("edits wait a few seconds and run one upload-only pass; a remote request makes it a full pass", async () => {
    const { r, calls } = runner(async () => report);
    r.request("local", 5000);
    r.request("local", 5000);
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([false]);
    r.request("local", 5000);
    r.request("remote");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual([false, true]);
  });

  it("one pass at a time: a request during a pass runs once after it", async () => {
    let release!: () => void;
    const { r, calls } = runner(() => new Promise((res) => (release = () => res(report))));
    r.request("remote");
    await vi.advanceTimersByTimeAsync(0);
    r.request("local");
    r.request("remote");
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([true]);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([true, true]);
  });

  it("offline: says how many changes wait, and retries on the backoff", async () => {
    let offline = true;
    const { r, calls, statuses } = runner(async () => {
      if (offline) throw new OfflineError();
      return report;
    });
    r.request("local");
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)).toEqual({ kind: "offline", queued: 3 });
    r.request("local", 1000); // an edit doesn't hurry the retry
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls).toHaveLength(2);
    offline = false;
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);
    expect(statuses.at(-1)).toMatchObject({ kind: "synced", vault: "Team" });
  });

  it("waits as long as the server's retry-after says", async () => {
    let n = 0;
    const { calls, r } = runner(async () => {
      if (n++ === 0) throw new ServerError(429, "rate_limited", "Slow down.", [], 60);
      return report;
    });
    r.request("remote");
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(2);
  });

  it("stops when the sign-in ends, until started again", async () => {
    const { r, calls, ended } = runner(async () => {
      throw new SignedOutError("Your sign-in ended.");
    });
    r.request("remote");
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toEqual(["Your sign-in ended."]);
    r.request("remote");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toHaveLength(1);
  });

  it("Sync now runs at once, even while backing off", async () => {
    let offline = true;
    const { r, calls } = runner(async () => {
      if (offline) throw new OfflineError();
      return report;
    });
    r.request("remote");
    await vi.advanceTimersByTimeAsync(0);
    offline = false;
    await r.now();
    expect(calls).toEqual([true, true]);
  });
});
