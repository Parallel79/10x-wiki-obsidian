import { describe, expect, it } from "vitest";
import { begin, discover, exchange, register } from "./auth";
import { FakeInstall, ORIGIN } from "./fake-install";
import { OfflineError, SignedOutError } from "./http";
import { Session, type SecretBox } from "./session";
import { statusView } from "./status";

class MemoryBox implements SecretBox {
  value: string | null = null;
  writes = 0;
  read() {
    return this.value;
  }
  write(v: string | null) {
    this.writes++;
    this.value = v;
  }
}

/** Signs a device in against the fake install, as main.ts does. */
async function signedIn(name = "Obsidian on Mac", email = "ana@example.com") {
  const f = new FakeInstall();
  const box = new MemoryBox();
  let now = 0;
  const session = new Session(f.http, box, () => now);
  const ep = await discover(f.http, ORIGIN);
  const { url, pending } = await begin(ORIGIN, ep, await register(f.http, ep, name), now);
  const tokens = await exchange(f.http, pending, f.approve(url, email).code, now);
  session.save({ origin: ORIGIN, clientId: pending.clientId, tokenEndpoint: ep.token, ...tokens, email: null });
  return { f, box, session, setNow: (t: number) => (now = t) };
}

describe("the device's session", () => {
  it("says who it is signed in as, and remembers the email", async () => {
    const { session, f } = await signedIn();
    expect(await session.me()).toEqual({ email: "ana@example.com", device: "Obsidian on Mac" });
    expect(session.current()!.email).toBe("ana@example.com");
    const call = f.requests.at(-1)!;
    expect(call.url).toBe(`${ORIGIN}/api/sync/me`);
    expect(call.headers!.authorization).toMatch(/^Bearer user:/);
  });

  it("renews an expired access token before calling, and keeps the rotated refresh token", async () => {
    const { session, setNow, f } = await signedIn();
    const before = session.current()!;
    setNow(3600_000);
    await session.me();
    const after = session.current()!;
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(after.expiresAt).toBe(3600_000 + 3600_000);
    expect(f.requests.filter((r) => r.url.endsWith("/oauth/token"))).toHaveLength(2); // exchange, then one refresh
  });

  it("renews once after a 401 and tries again", async () => {
    const { session, f } = await signedIn();
    f.expireAccess();
    expect((await session.me()).email).toBe("ana@example.com");
  });

  it("shares one renewal between calls made together", async () => {
    const { session, setNow, f } = await signedIn();
    setNow(3600_000);
    await Promise.all([session.me(), session.me(), session.me()]);
    expect(f.requests.filter((r) => new URLSearchParams(r.body ?? "").get("grant_type") === "refresh_token")).toHaveLength(1);
  });

  it("a sign-in revoked in the web app ends on the next request, and is forgotten (T1)", async () => {
    const { session, f, box } = await signedIn();
    for (const g of f.grants.values()) g.revoked = true;
    const error = await session.me().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SignedOutError);
    expect(box.value).toBeNull();
    expect(statusView({ kind: "ended", message: (error as Error).message }).text).toBe("10x Wiki: sign in again");
    await expect(session.me()).rejects.toThrow("Not signed in.");
  });

  it("a removed member is signed out too (403 not_a_member)", async () => {
    const { session, f, box } = await signedIn();
    f.once.set("/api/sync/me", { status: 403, text: JSON.stringify({ error: "not_a_member", message: "You're not a member of this 10x Wiki.", paths: [] }) });
    await expect(session.me()).rejects.toThrow("You're not a member of this 10x Wiki.");
    expect(box.value).toBeNull();
  });

  it("offline is not signed out: the sign-in is kept", async () => {
    const { session, f, box } = await signedIn();
    f.offline = true;
    await expect(session.me()).rejects.toBeInstanceOf(OfflineError);
    expect(box.value).not.toBeNull();
  });

  it("other refusals are shown in the install's words, and keep the sign-in", async () => {
    const { session, f, box } = await signedIn();
    f.once.set("/api/sync/me", { status: 429, text: JSON.stringify({ error: "rate_limited", message: "This device is syncing more than 10x Wiki allows. Try again in 30 seconds.", paths: [] }) });
    await expect(session.me()).rejects.toThrow(/Try again in 30 seconds/);
    expect(box.value).not.toBeNull();
  });

  it("signs out: the install revokes the grant and the device forgets it", async () => {
    const { session, f, box } = await signedIn();
    expect(await session.signOut()).toBe(true);
    expect(box.value).toBeNull();
    expect([...f.grants.values()].every((g) => g.revoked)).toBe(true);
    expect(await session.signOut()).toBe(true); // nothing left to do
  });

  it("signs out offline: forgets it here and says the install wasn't told", async () => {
    const { session, f, box } = await signedIn();
    f.offline = true;
    expect(await session.signOut()).toBe(false);
    expect(box.value).toBeNull();
  });

  it("an unreadable stored sign-in counts as none", () => {
    const box = new MemoryBox();
    const session = new Session(new FakeInstall().http, box);
    for (const v of ["", "{", "null", '{"origin":"x"}', JSON.stringify({ origin: ORIGIN, clientId: "c", tokenEndpoint: "t", accessToken: "a" })]) {
      box.value = v;
      expect(session.current(), v).toBeNull();
    }
  });

  it("sends requests to the install's address only", async () => {
    const { session, f } = await signedIn();
    await session.me();
    expect(f.requests.every((r) => new URL(r.url).origin === ORIGIN)).toBe(true);
  });
});

describe("status bar", () => {
  it("says each state in a few words, with the whole story in the tooltip", () => {
    expect(statusView({ kind: "signed_out" })).toEqual({ text: "10x Wiki: not signed in", title: "Sign in from Settings → 10x Wiki Sync.", problem: false });
    expect(statusView({ kind: "connected", email: "ana@example.com" })).toMatchObject({ text: "10x Wiki: connected", title: expect.stringMatching(/^Signed in as ana@example.com. Pair a folder/) });
    expect(statusView({ kind: "syncing", vault: "Team" }).text).toBe("10x Wiki: syncing…");
    expect(statusView({ kind: "synced", vault: "Team", at: 0, notSynced: 0, readOnly: false })).toMatchObject({ text: "10x Wiki: synced", problem: false });
    expect(statusView({ kind: "synced", vault: "Team", at: 0, notSynced: 2, readOnly: true })).toMatchObject({ text: "10x Wiki: synced (read only)", title: expect.stringMatching(/2 changes here aren't in 10x Wiki/) });
    expect(statusView({ kind: "conflicts", vault: "Team", count: 3 })).toMatchObject({ text: "10x Wiki: 3 conflicts", problem: true });
    expect(statusView({ kind: "offline", queued: 4 }).text).toBe("10x Wiki: offline (4 queued)");
    expect(statusView({ kind: "paused", message: "Waiting." })).toMatchObject({ text: "10x Wiki: waiting for you", title: "Waiting.", problem: true });
    expect(statusView({ kind: "offline", queued: 0 }).problem).toBe(true);
    expect(statusView({ kind: "error", message: "Boom." })).toMatchObject({ text: "10x Wiki: error", title: "Boom.", problem: true });
  });
});
