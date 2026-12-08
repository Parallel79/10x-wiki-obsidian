/**
 * A fake 10x Wiki install for tests: the OAuth endpoints and /api/sync/me,
 * answering as the real Worker does (10x Wiki D91, D92). Tokens are
 * userId:grantId:secret like the real library's; refresh rotates them.
 */
import type { Http, HttpRequest, HttpResponse } from "./http";

export const ORIGIN = "https://wiki.test";

interface Grant {
  clientId: string;
  email: string;
  device: string;
  access: string;
  refresh: string;
  revoked: boolean;
}

export class FakeInstall {
  readonly requests: HttpRequest[] = [];
  readonly clients = new Map<string, { name: string; redirect: string }>();
  readonly grants = new Map<string, Grant>();
  /** Codes waiting to be exchanged: code → grant id, PKCE challenge, client. */
  readonly codes = new Map<string, { grant: string; challenge: string; clientId: string }>();
  offline = false;
  /** The sync API beyond /me, answered as this email (FakeWiki.handle). */
  sync: ((r: HttpRequest, email: string) => HttpResponse) | null = null;
  /** Answers to send instead, by path, once. */
  readonly once = new Map<string, { status: number; text: string }>();
  private n = 0;

  readonly http: Http = async (r) => {
    this.requests.push(r);
    if (this.offline) throw new TypeError("net::ERR_INTERNET_DISCONNECTED");
    const url = new URL(r.url);
    if (url.origin !== ORIGIN) throw new Error(`request to another origin: ${url.origin}`);
    const forced = this.once.get(url.pathname);
    if (forced) {
      this.once.delete(url.pathname);
      return forced;
    }
    const json = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) });
    if (url.pathname === "/.well-known/oauth-authorization-server" && r.method === "GET") {
      return json(200, {
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/authorize`,
        token_endpoint: `${ORIGIN}/oauth/token`,
        registration_endpoint: `${ORIGIN}/oauth/register`,
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/oauth/register" && r.method === "POST") {
      const body = JSON.parse(r.body ?? "{}") as { client_name: string; redirect_uris: string[]; token_endpoint_auth_method: string };
      if (body.token_endpoint_auth_method !== "none") return json(400, { error: "invalid_client_metadata" });
      const id = `client-${++this.n}`;
      this.clients.set(id, { name: body.client_name, redirect: body.redirect_uris[0]! });
      return json(201, { client_id: id, client_name: body.client_name, redirect_uris: body.redirect_uris });
    }
    if (url.pathname === "/oauth/token" && r.method === "POST") {
      const form = new URLSearchParams(r.body ?? "");
      if (!form.get("grant_type") && form.get("token")) {
        // Revocation (RFC 7009): a refresh token ends its whole grant.
        for (const g of this.grants.values()) if (g.refresh === form.get("token") && g.clientId === form.get("client_id")) g.revoked = true;
        return { status: 200, text: "" };
      }
      if (form.get("grant_type") === "authorization_code") {
        const pending = this.codes.get(form.get("code") ?? "");
        if (!pending || pending.clientId !== form.get("client_id")) return json(400, { error: "invalid_grant", error_description: "Invalid authorization code" });
        if (form.get("redirect_uri") !== this.clients.get(pending.clientId)?.redirect) return json(400, { error: "invalid_grant" });
        if (form.get("resource") !== `${ORIGIN}/mcp`) return json(400, { error: "invalid_target" });
        const verifier = form.get("code_verifier") ?? "";
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
        const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        if (challenge !== pending.challenge) return json(400, { error: "invalid_grant", error_description: "PKCE" });
        this.codes.delete(form.get("code")!);
        const g = this.grants.get(pending.grant)!;
        return json(200, { access_token: g.access, refresh_token: g.refresh, token_type: "bearer", expires_in: 3600, scope: "wiki" });
      }
      if (form.get("grant_type") === "refresh_token") {
        const g = [...this.grants.values()].find((x) => x.refresh === form.get("refresh_token") && x.clientId === form.get("client_id"));
        if (!g || g.revoked) return json(400, { error: "invalid_grant", error_description: "Invalid refresh token" });
        this.rotate(g);
        return json(200, { access_token: g.access, refresh_token: g.refresh, token_type: "bearer", expires_in: 3600, scope: "wiki" });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/api/sync/me" && r.method === "GET") {
      const token = /^Bearer (.+)$/.exec(r.headers?.authorization ?? "")?.[1];
      const g = [...this.grants.values()].find((x) => x.access === token);
      if (!g || g.revoked) return json(401, { error: "not_signed_in", message: "This sign-in has ended or isn't for this install. Sign in again from 10x Wiki Sync.", paths: [] });
      return json(200, { email: g.email, device: g.device });
    }
    if (url.pathname.startsWith("/api/sync/") && this.sync) {
      const token = /^Bearer (.+)$/.exec(r.headers?.authorization ?? "")?.[1];
      const g = [...this.grants.values()].find((x) => x.access === token);
      if (!g || g.revoked) return json(401, { error: "not_signed_in", message: "This sign-in has ended.", paths: [] });
      return this.sync(r, g.email);
    }
    return json(404, { error: "not_found", message: "There is no such sync address.", paths: [] });
  };

  /** The person signs in and chooses reach in the browser: a code for this authorize URL. */
  approve(authorizeUrl: string, email = "ana@example.com"): { code: string; state: string } {
    const q = new URL(authorizeUrl).searchParams;
    const clientId = q.get("client_id")!;
    const client = this.clients.get(clientId)!;
    if (q.get("redirect_uri") !== client.redirect) throw new Error("redirect mismatch");
    const grant = `grant${++this.n}`;
    this.grants.set(grant, { clientId, email, device: client.name, access: "", refresh: "", revoked: false });
    this.rotate(this.grants.get(grant)!, grant);
    const code = `code-${++this.n}`;
    this.codes.set(code, { grant, challenge: q.get("code_challenge")!, clientId });
    return { code, state: q.get("state")! };
  }

  /** Expires every access token now (as an hour passing would). */
  expireAccess(): void {
    for (const g of this.grants.values()) g.access = `${g.access}-expired`;
  }

  private rotate(g: Grant, id = [...this.grants.entries()].find(([, v]) => v === g)![0]): void {
    const n = ++this.n;
    g.access = `user:${id}:access${n}`;
    g.refresh = `user:${id}:refresh${n}`;
  }
}
