/**
 * The one way this plugin talks to the network. In Obsidian it is
 * `requestUrl` (it works on mobile and ignores CORS); in tests, a fake.
 * Every request goes to the install the person configured, nowhere else.
 */
export interface HttpRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers?: Record<string, string>;
  /** Already encoded; contentType says how. */
  readonly body?: string;
  readonly contentType?: string;
}

export interface HttpResponse {
  readonly status: number;
  /** The body as text; JSON is parsed by the caller. */
  readonly text: string;
}

/** Resolves with any HTTP status; rejects only when the request didn't get an answer. */
export type Http = (request: HttpRequest) => Promise<HttpResponse>;

/** No answer from the install: offline, DNS, TLS, or the install is down. */
export class OfflineError extends Error {
  constructor() {
    super("Can't reach your 10x Wiki. Check your connection.");
    this.name = "OfflineError";
  }
}

/** The device's sign-in has ended (revoked, expired, removed from the install). */
export class SignedOutError extends Error {
  constructor(message = "Your sign-in has ended. Sign in again.") {
    super(message);
    this.name = "SignedOutError";
  }
}

/** The install answered with a refusal or something unexpected. Its message is safe to show. */
export class ServerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ServerError";
  }
}

/** Sends a request; turns "no answer" into OfflineError. */
export async function send(http: Http, request: HttpRequest): Promise<HttpResponse> {
  try {
    return await http(request);
  } catch {
    throw new OfflineError();
  }
}

/** Parses a JSON answer, or null when it isn't JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A field of a JSON object, if it is a non-empty string. */
export function stringField(v: unknown, key: string): string | null {
  if (!isRecord(v)) return null;
  const x = v[key];
  return typeof x === "string" && x !== "" ? x : null;
}

/** A refusal from the install, in its own words when it gave some (the sync API's { error, message }, or OAuth's). */
export function refusal(res: HttpResponse, fallback: string): ServerError {
  const body = parseJson(res.text);
  const code = stringField(body, "error") ?? `http_${res.status}`;
  const message = stringField(body, "message") ?? stringField(body, "error_description") ?? fallback;
  return new ServerError(res.status, code, message.slice(0, 300));
}
