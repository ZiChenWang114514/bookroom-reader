export interface Env {
  AUTH_DIGEST: string;
  READING_STATE: DurableObjectNamespace;
}

const MAX_DATA_BYTES = 2 * 1024 * 1024;
const PERSONAL_ORIGIN = "https://zichenwang114514.github.io";
const LOCAL_ORIGIN = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;
const ENCODED_CIPHERTEXT = /^[A-Za-z0-9_-]*$/;

function allowedOrigin(request: Request): string | null {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  if (origin === PERSONAL_ORIGIN || LOCAL_ORIGIN.test(origin)) return origin;
  return null;
}

function headers(request: Request, contentType = "application/json"): Headers {
  const result = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": contentType,
    "Vary": "Origin"
  });
  const origin = allowedOrigin(request);
  if (origin) {
    result.set("Access-Control-Allow-Origin", origin);
    result.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
    result.set("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
    result.set("Access-Control-Max-Age", "600");
  }
  return result;
}

function response(request: Request, status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: headers(request) });
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let index = 0; index < a.length; index++) mismatch |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return mismatch === 0;
}

async function isAuthorized(request: Request, expectedDigest: string): Promise<boolean> {
  const authorization = request.headers.get("Authorization") ?? "";
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization);
  if (!match || !/^[a-f0-9]{64}$/i.test(expectedDigest)) return false;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(match[1]));
  return same(hex(digest), expectedDigest.toLowerCase());
}

function isStatePath(request: Request): boolean {
  return new URL(request.url).pathname === "/v1/state";
}

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: allowedOrigin(request) ? 204 : 403, headers: headers(request) });
    }
    if (!allowedOrigin(request) || !isStatePath(request)) return response(request, 404, { error: "not_found" });
    if (request.method !== "GET" && request.method !== "PUT") return response(request, 405, { error: "method_not_allowed" });
    if (!(await isAuthorized(request, env.AUTH_DIGEST))) return response(request, 401, { error: "unauthorized" });
    return env.READING_STATE.getByName("reading-state").fetch(request);
  }
} satisfies ExportedHandler<Env>;

type SavedState = { version: number; data: string | null };

export class ReadingState implements DurableObject {
  constructor(private readonly state: DurableObjectState) {
    state.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS reading_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, data TEXT NOT NULL)"
    );
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method === "GET") return this.read(request);
    if (request.method === "PUT") return this.write(request);
    return response(request, 405, { error: "method_not_allowed" });
  }

  private read(request: Request): Response {
    const row = this.state.storage.sql
      .exec<SavedState>("SELECT version, data FROM reading_state WHERE singleton = 1")
      .toArray()[0];
    return response(request, 200, row ?? { version: 0, data: null });
  }

  private async write(request: Request): Promise<Response> {
    const length = Number(request.headers.get("Content-Length"));
    if (Number.isFinite(length) && length > MAX_DATA_BYTES + 128) return response(request, 413, { error: "too_large" });
    let raw: string;
    try {
      raw = await request.text();
    } catch {
      return response(request, 400, { error: "invalid_json" });
    }
    if (new TextEncoder().encode(raw).byteLength > MAX_DATA_BYTES) return response(request, 413, { error: "too_large" });
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return response(request, 400, { error: "invalid_json" });
    }
    if (!body || typeof body !== "object") return response(request, 400, { error: "invalid_state" });
    const { expected, data } = body as { expected?: unknown; data?: unknown };
    if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0 || typeof data !== "string" || !ENCODED_CIPHERTEXT.test(data)) {
      return response(request, 400, { error: "invalid_state" });
    }
    const current = this.state.storage.sql
      .exec<SavedState>("SELECT version, data FROM reading_state WHERE singleton = 1")
      .toArray()[0];
    const version = current?.version ?? 0;
    if (version !== expected) return response(request, 409, { version });
    const next = version + 1;
    this.state.storage.sql.exec(
      "INSERT INTO reading_state (singleton, version, data) VALUES (1, ?1, ?2) ON CONFLICT(singleton) DO UPDATE SET version = excluded.version, data = excluded.data",
      next,
      data
    );
    return response(request, 200, { version: next });
  }
}
