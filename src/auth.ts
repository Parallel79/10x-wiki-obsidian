/**
 * Sign-in (plugin spec 6; 10x Wiki D92): the install is the OAuth server and
 * this plugin a public client, authorization code with PKCE. The browser
 * hands the code back through obsidian://10x-wiki-auth. Runs on desktop and
 * mobile: Web Crypto only, no Node.
 *
 * Tokens never appear in an error message, a notice or the console.
 */
import { type Http, OfflineError, ServerError, SignedOutError, parseJson, refusal, send, stringField } from "./http";

export const PROTOCOL_ACTION = "10x-wiki-auth";
export const REDIRECT_URI = `obsidian://${PROTOCOL_ACTION}`;
/** The scope the install grants. */
export const SCOPE = "wiki";
/** A sign-in started in the browser must finish within this time. */
export const PENDING_TTL_MS = 10 * 60 * 1000;
/** Refresh this long before the access token runs out. */
const EXPIRY_MARGIN_MS = 60 * 1000;

export interface Endpoints {
  readonly authorize: string;
  readonly token: string;
  readonly register: string;
}

export interface Tokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

/** A sign-in waiting for the browser to hand back its code. */
export interface PendingSignIn {
  readonly origin: string;
  readonly clientId: string;
  readonly state: string;
  readonly verifier: string;
  readonly endpoints: Endpoints;
  /** Epoch milliseconds. */
  readonly expiresAt: number;
}

/**
 * The tokens are for the install's resource, `<origin>/mcp`: a device's token
 * is then accepted only by the sync API, which checks it is a device's (D92).
 */
export const resourceFor = (origin: string) => `${origin}/mcp`;

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A random string for state and the PKCE verifier (32 bytes, 43 characters). */
export function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** The PKCE S256 challenge for a verifier (RFC 7636). */
export async function challengeFor(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/**
 * The install's OAuth endpoints, from its metadata (RFC 8414). Each must be
 * on the install's own origin: the plugin sends nothing anywhere else.
 */
export async function discover(http: Http, origin: string): Promise<Endpoints> {
  const res = await send(http, { url: `${origin}/.well-known/oauth-authorization-server`, method: "GET", headers: { accept: "application/json" } });
  if (res.status !== 200) throw new ServerError(res.status, "not_an_install", "That address doesn't look like a 10x Wiki. Check it and try again.");
  const meta = parseJson(res.text);
  const endpoints = {
    authorize: stringField(meta, "authorization_endpoint"),
    token: stringField(meta, "token_endpoint"),
    register: stringField(meta, "registration_endpoint"),
  };
  for (const url of Object.values(endpoints)) {
    if (!url || !sameOrigin(url, origin)) throw new ServerError(res.status, "not_an_install", "That address doesn't look like a 10x Wiki. Check it and try again.");
  }
  return endpoints as Endpoints;
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Registers this device as a client of the install (RFC 7591). Its name is what Connected apps shows. */
export async function register(http: Http, endpoints: Endpoints, name: string): Promise<string> {
  const res = await send(http, {
    url: endpoints.register,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({
      client_name: name,
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const clientId = stringField(parseJson(res.text), "client_id");
  if (res.status !== 201 && res.status !== 200) throw refusal(res, "Your 10x Wiki didn't accept this device.");
  if (!clientId) throw new ServerError(res.status, "bad_answer", "Your 10x Wiki gave an answer this plugin doesn't understand.");
  return clientId;
}

/** Starts a sign-in: the page to open in the browser, and what to keep until it comes back. */
export async function begin(origin: string, endpoints: Endpoints, clientId: string, now = Date.now()): Promise<{ url: string; pending: PendingSignIn }> {
  const state = randomToken();
  const verifier = randomToken();
  const url = new URL(endpoints.authorize);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state,
    code_challenge: await challengeFor(verifier),
    code_challenge_method: "S256",
    scope: SCOPE,
    resource: resourceFor(origin),
  }).toString();
  return { url: url.toString(), pending: { origin, clientId, state, verifier, endpoints, expiresAt: now + PENDING_TTL_MS } };
}

/** What came back through obsidian://10x-wiki-auth. */
export type Callback = { ok: true; code: string } | { ok: false; problem: string };

/** Checks the browser's answer against the sign-in this device started. */
export function checkCallback(params: Record<string, string | undefined>, pending: PendingSignIn | null, now = Date.now()): Callback {
  if (!pending) return { ok: false, problem: "No sign-in was started on this device. Start it again from the plugin's settings." };
  if (!params.state || params.state !== pending.state) return { ok: false, problem: "This sign-in link doesn't match the one this device started. Start it again from the plugin's settings." };
  if (now > pending.expiresAt) return { ok: false, problem: "The sign-in took too long. Start it again." };
  if (params.error) {
    return { ok: false, problem: params.error === "access_denied" ? "Sign-in was cancelled." : `Sign-in didn't finish: ${(params.error_description ?? params.error).slice(0, 200)}` };
  }
  if (!params.code) return { ok: false, problem: "Sign-in didn't finish: no code came back." };
  return { ok: true, code: params.code };
}

function tokensFrom(text: string, now: number): Tokens | null {
  const body = parseJson(text);
  const accessToken = stringField(body, "access_token");
  const refreshToken = stringField(body, "refresh_token");
  const expiresIn = typeof (body as { expires_in?: unknown } | null)?.expires_in === "number" ? (body as { expires_in: number }).expires_in : 3600;
  if (!accessToken || !refreshToken) return null;
  return { accessToken, refreshToken, expiresAt: now + expiresIn * 1000 };
}

/** Trades the code for this device's tokens. */
export async function exchange(http: Http, pending: PendingSignIn, code: string, now = Date.now()): Promise<Tokens> {
  const res = await send(http, {
    url: pending.endpoints.token,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: pending.clientId,
      code_verifier: pending.verifier,
      resource: resourceFor(pending.origin),
    }).toString(),
  });
  if (res.status !== 200) throw refusal(res, "Sign-in didn't finish. Start it again.");
  const tokens = tokensFrom(res.text, now);
  if (!tokens) throw new ServerError(res.status, "bad_answer", "Your 10x Wiki gave an answer this plugin doesn't understand.");
  return tokens;
}

/** New tokens from the refresh token. A refusal means the sign-in has ended. */
export async function refresh(http: Http, tokenEndpoint: string, clientId: string, refreshToken: string, now = Date.now()): Promise<Tokens> {
  const res = await send(http, {
    url: tokenEndpoint,
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }).toString(),
  });
  if (res.status === 400 || res.status === 401) throw new SignedOutError();
  if (res.status !== 200) throw refusal(res, "Your 10x Wiki couldn't renew this sign-in. It will try again.");
  const tokens = tokensFrom(res.text, now);
  if (!tokens) throw new ServerError(res.status, "bad_answer", "Your 10x Wiki gave an answer this plugin doesn't understand.");
  return tokens;
}

/**
 * Ends this device's sign-in on the install (RFC 7009): revoking the refresh
 * token revokes the whole grant, so the access token stops too. True when the
 * install confirmed it.
 */
export async function revoke(http: Http, tokenEndpoint: string, clientId: string, refreshToken: string): Promise<boolean> {
  try {
    const res = await send(http, {
      url: tokenEndpoint,
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId }).toString(),
    });
    return res.status === 200;
  } catch (error) {
    if (error instanceof OfflineError) return false;
    throw error;
  }
}

/** Whether the access token needs renewing before use. */
export const needsRefresh = (tokens: Tokens, now = Date.now()) => now >= tokens.expiresAt - EXPIRY_MARGIN_MS;
