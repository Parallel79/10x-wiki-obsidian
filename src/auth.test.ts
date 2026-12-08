import { describe, expect, it } from "vitest";
import { begin, challengeFor, checkCallback, discover, exchange, needsRefresh, PENDING_TTL_MS, REDIRECT_URI, refresh, register, revoke } from "./auth";
import { FakeInstall, ORIGIN } from "./fake-install";
import { OfflineError, ServerError, SignedOutError } from "./http";
import { clientName, cleanDeviceName, parseInstall } from "./install";

describe("the install's address", () => {
  it("keeps only the origin, adds https://, and allows plain http only to this computer", () => {
    expect(parseInstall("10x-wiki.example.workers.dev")).toEqual({ ok: true, origin: "https://10x-wiki.example.workers.dev" });
    expect(parseInstall("  https://Wiki.Example.com/b/artifacts%3Ab-1/memory/x.md?y=1#z ")).toEqual({ ok: true, origin: "https://wiki.example.com" });
    expect(parseInstall("http://localhost:8787")).toEqual({ ok: true, origin: "http://localhost:8787" });
    for (const [bad, why] of [
      ["", /Enter/],
      ["http://wiki.example.com", /https/],
      ["ftp://wiki.example.com", /https/],
      ["https://ana:pw@wiki.example.com", /user name/],
      ["wiki", /incomplete/],
      ["https://", /web address/],
    ] as const) {
      const r = parseInstall(bad);
      expect(r.ok, bad).toBe(false);
      if (!r.ok) expect(r.problem, bad).toMatch(why);
    }
  });

  it("cleans a device name, and labels it the way Connected apps shows it", () => {
    expect(cleanDeviceName("  Ana's\tMacBook\u200b Pro ", "Mac")).toBe("Ana's MacBook Pro");
    expect(cleanDeviceName("\u0000 ", "iPhone")).toBe("iPhone");
    expect(cleanDeviceName("x".repeat(100), "Mac")).toHaveLength(60);
    expect(clientName("iPhone")).toBe("Obsidian on iPhone");
  });
});

describe("sign-in with PKCE (plugin spec 6)", () => {
  it("discovers the endpoints, registers the device by name, and builds the authorize address", async () => {
    const f = new FakeInstall();
    const ep = await discover(f.http, ORIGIN);
    expect(ep).toEqual({ authorize: `${ORIGIN}/authorize`, token: `${ORIGIN}/oauth/token`, register: `${ORIGIN}/oauth/register` });
    const clientId = await register(f.http, ep, "Obsidian on Mac");
    expect(f.clients.get(clientId)).toEqual({ name: "Obsidian on Mac", redirect: "obsidian://10x-wiki-auth" });
    const { url, pending } = await begin(ORIGIN, ep, clientId, 1000);
    const q = new URL(url).searchParams;
    expect(url.startsWith(`${ORIGIN}/authorize?`)).toBe(true);
    expect(Object.fromEntries(q)).toEqual({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      state: pending.state,
      code_challenge: await challengeFor(pending.verifier),
      code_challenge_method: "S256",
      scope: "wiki",
      resource: `${ORIGIN}/mcp`,
    });
    expect(pending.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pending.state).not.toBe(pending.verifier);
    expect(pending.expiresAt).toBe(1000 + PENDING_TTL_MS);
  });

  it("computes the RFC 7636 challenge", async () => {
    // Appendix B of RFC 7636.
    expect(await challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("refuses an address that isn't a 10x Wiki, or whose endpoints point elsewhere", async () => {
    const f = new FakeInstall();
    f.once.set("/.well-known/oauth-authorization-server", { status: 404, text: "Not found" });
    await expect(discover(f.http, ORIGIN)).rejects.toThrow(/doesn't look like a 10x Wiki/);
    f.once.set("/.well-known/oauth-authorization-server", {
      status: 200,
      text: JSON.stringify({ authorization_endpoint: `${ORIGIN}/authorize`, token_endpoint: "https://evil.example/token", registration_endpoint: `${ORIGIN}/oauth/register` }),
    });
    await expect(discover(f.http, ORIGIN)).rejects.toThrow(/doesn't look like a 10x Wiki/);
    f.offline = true;
    await expect(discover(f.http, ORIGIN)).rejects.toBeInstanceOf(OfflineError);
  });

  it("finishes only the sign-in this device started, in time, and says why not", async () => {
    const f = new FakeInstall();
    const ep = await discover(f.http, ORIGIN);
    const { url, pending } = await begin(ORIGIN, ep, await register(f.http, ep, "Obsidian on Mac"), 0);
    const { code, state } = f.approve(url);
    expect(checkCallback({ action: "10x-wiki-auth", code, state }, pending, 5)).toEqual({ ok: true, code });
    expect(checkCallback({ code, state }, null)).toMatchObject({ ok: false, problem: expect.stringMatching(/No sign-in was started/) });
    expect(checkCallback({ code, state: "forged" }, pending, 5)).toMatchObject({ ok: false, problem: expect.stringMatching(/doesn't match/) });
    expect(checkCallback({ code }, pending, 5)).toMatchObject({ ok: false, problem: expect.stringMatching(/doesn't match/) });
    expect(checkCallback({ code, state }, pending, PENDING_TTL_MS + 1)).toMatchObject({ ok: false, problem: expect.stringMatching(/too long/) });
    expect(checkCallback({ state, error: "access_denied" }, pending, 5)).toEqual({ ok: false, problem: "Sign-in was cancelled." });
    expect(checkCallback({ state, error: "server_error", error_description: "Not a member of this 10x Wiki." }, pending, 5)).toMatchObject({ ok: false, problem: expect.stringMatching(/Not a member/) });
    expect(checkCallback({ state }, pending, 5)).toMatchObject({ ok: false, problem: expect.stringMatching(/no code/) });
  });

  it("exchanges the code with the verifier for tokens, once", async () => {
    const f = new FakeInstall();
    const ep = await discover(f.http, ORIGIN);
    const { url, pending } = await begin(ORIGIN, ep, await register(f.http, ep, "Obsidian on Mac"));
    const { code } = f.approve(url);
    const tokens = await exchange(f.http, pending, code, 0);
    expect(tokens).toEqual({ accessToken: expect.stringMatching(/:access/), refreshToken: expect.stringMatching(/:refresh/), expiresAt: 3600_000 });
    await expect(exchange(f.http, pending, code)).rejects.toThrow(ServerError);
    // A wrong verifier is refused by the install.
    const second = await begin(ORIGIN, ep, pending.clientId);
    const c2 = f.approve(second.url).code;
    await expect(exchange(f.http, { ...second.pending, verifier: "x".repeat(43) }, c2)).rejects.toThrow(ServerError);
  });

  it("refreshes (rotating the refresh token), and a refused refresh means signed out", async () => {
    const f = new FakeInstall();
    const ep = await discover(f.http, ORIGIN);
    const { url, pending } = await begin(ORIGIN, ep, await register(f.http, ep, "Obsidian on Mac"));
    const first = await exchange(f.http, pending, f.approve(url).code);
    const next = await refresh(f.http, ep.token, pending.clientId, first.refreshToken);
    expect(next.refreshToken).not.toBe(first.refreshToken);
    await expect(refresh(f.http, ep.token, pending.clientId, first.refreshToken)).rejects.toBeInstanceOf(SignedOutError);
    expect(needsRefresh({ ...next, expiresAt: 100_000 }, 30_000)).toBe(false);
    expect(needsRefresh({ ...next, expiresAt: 100_000 }, 41_000)).toBe(true);
  });

  it("revokes its own grant, and says when the install couldn't be told", async () => {
    const f = new FakeInstall();
    const ep = await discover(f.http, ORIGIN);
    const { url, pending } = await begin(ORIGIN, ep, await register(f.http, ep, "Obsidian on Mac"));
    const tokens = await exchange(f.http, pending, f.approve(url).code);
    expect(await revoke(f.http, ep.token, pending.clientId, tokens.refreshToken)).toBe(true);
    expect([...f.grants.values()][0]!.revoked).toBe(true);
    const body = new URLSearchParams(f.requests.at(-1)!.body);
    expect(Object.fromEntries(body)).toEqual({ token: tokens.refreshToken, token_type_hint: "refresh_token", client_id: pending.clientId });
    f.offline = true;
    expect(await revoke(f.http, ep.token, pending.clientId, tokens.refreshToken)).toBe(false);
  });

  it("never puts a token in an error message", async () => {
    const f = new FakeInstall();
    const ep = await discover(f.http, ORIGIN);
    const secret = "user:g:SECRET-REFRESH";
    f.once.set("/oauth/token", { status: 500, text: JSON.stringify({ error: "server_error", error_description: "Internal error" }) });
    const error = (await refresh(f.http, ep.token, "c", secret).catch((e: unknown) => e)) as Error;
    expect(error.message).not.toContain("SECRET");
  });
});
