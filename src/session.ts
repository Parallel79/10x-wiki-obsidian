/**
 * This device's sign-in, kept in Obsidian's secret storage (plugin spec 6),
 * never in the vault's data file, so tools that copy .obsidian/ don't copy
 * it. Calls to the sync API go through here: the access token is renewed
 * before it runs out, and once more after a 401, and a sign-in the install
 * has ended is forgotten.
 */
import { needsRefresh, refresh, revoke, type Tokens } from "./auth";
import { type Http, ServerError, SignedOutError, parseJson, refusal, send, stringField } from "./http";

export interface DeviceSession extends Tokens {
  readonly origin: string;
  readonly clientId: string;
  readonly tokenEndpoint: string;
  /** Who the install says this device is signed in as. */
  readonly email: string | null;
}

/** Where the session is kept: one secret. Null clears it. */
export interface SecretBox {
  read(): string | null;
  write(value: string | null): void;
}

export interface Me {
  readonly email: string;
  readonly device: string;
}

const SYNC = "/api/sync";

function parseSession(text: string | null): DeviceSession | null {
  if (!text) return null;
  const v = parseJson(text) as Record<string, unknown> | null;
  const origin = stringField(v, "origin");
  const clientId = stringField(v, "clientId");
  const tokenEndpoint = stringField(v, "tokenEndpoint");
  const accessToken = stringField(v, "accessToken");
  const refreshToken = stringField(v, "refreshToken");
  const expiresAt = typeof v?.expiresAt === "number" ? v.expiresAt : 0;
  if (!origin || !clientId || !tokenEndpoint || !accessToken || !refreshToken) return null;
  return { origin, clientId, tokenEndpoint, accessToken, refreshToken, expiresAt, email: stringField(v, "email") };
}

export class Session {
  private renewing: Promise<DeviceSession> | null = null;

  constructor(
    private readonly http: Http,
    private readonly box: SecretBox,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** The stored sign-in, or null. An unreadable one counts as none. */
  current(): DeviceSession | null {
    try {
      return parseSession(this.box.read());
    } catch {
      return null;
    }
  }

  save(session: DeviceSession): void {
    this.box.write(JSON.stringify(session));
  }

  /** Forgets the sign-in on this device only. */
  clear(): void {
    this.renewing = null;
    this.box.write(null);
  }

  /**
   * Signs this device out: the install revokes its grant, then the device
   * forgets it. Returns false when the install couldn't be told (offline):
   * the device forgets it anyway, and it stays listed under Connected apps
   * until it is disconnected there or runs out.
   */
  async signOut(): Promise<boolean> {
    const s = this.current();
    this.clear();
    if (!s) return true;
    return revoke(this.http, s.tokenEndpoint, s.clientId, s.refreshToken);
  }

  /** Who this device is signed in as; also the check that the sign-in still works. */
  async me(): Promise<Me> {
    const body = await this.call("GET", "/me");
    const email = stringField(body, "email");
    const device = stringField(body, "device");
    if (!email || !device) throw new ServerError(200, "bad_answer", "Your 10x Wiki gave an answer this plugin doesn't understand.");
    const s = this.current();
    if (s && s.email !== email) this.save({ ...s, email });
    return { email, device };
  }

  /**
   * One sync API call, as this device. Throws SignedOutError (and forgets the
   * sign-in) when the install has ended it, OfflineError when there was no
   * answer, ServerError for any other refusal.
   */
  async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let s = this.current();
    if (!s) throw new SignedOutError("Not signed in.");
    if (needsRefresh(s, this.now())) s = await this.renew(s);
    let res = await this.send(s, method, path, body);
    if (res.status === 401) {
      s = await this.renew(s);
      res = await this.send(s, method, path, body);
    }
    if (res.status === 401 || (res.status === 403 && stringField(parseJson(res.text), "error") === "not_a_member")) {
      const why = refusal(res, "Your sign-in has ended. Sign in again.");
      this.clear();
      throw new SignedOutError(why.message);
    }
    if (res.status < 200 || res.status >= 300) throw refusal(res, `Your 10x Wiki answered ${res.status}.`);
    return parseJson(res.text);
  }

  private send(s: DeviceSession, method: "GET" | "POST", path: string, body: unknown) {
    return send(this.http, {
      url: `${s.origin}${SYNC}${path}`,
      method,
      headers: { authorization: `Bearer ${s.accessToken}`, accept: "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body), contentType: "application/json" } : {}),
    });
  }

  /** New tokens, once at a time: two calls that both find the token expired share one renewal. */
  private renew(s: DeviceSession): Promise<DeviceSession> {
    this.renewing ??= (async () => {
      try {
        const tokens = await refresh(this.http, s.tokenEndpoint, s.clientId, s.refreshToken, this.now());
        const next = { ...s, ...tokens };
        this.save(next);
        return next;
      } catch (error) {
        if (error instanceof SignedOutError) this.clear();
        throw error;
      } finally {
        this.renewing = null;
      }
    })();
    return this.renewing;
  }
}
