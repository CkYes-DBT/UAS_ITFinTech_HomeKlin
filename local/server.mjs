// The local gateway: one HTTP server (127.0.0.1) that speaks the parts of Supabase the product uses,
// on top of an embedded Postgres (PGlite). /auth/v1, /rest/v1, /storage/v1, /realtime/v1 (WebSocket),
// /inbox (the local mailbox), plus a small SMTP sink for the app's order emails.
//
//   node local/server.mjs            (settings from the environment, see readEnvironment below)
//
// The same code runs as a throw-away test gateway: startGateway({ dataDir: null, port: 54322, ... }).
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { createAuth } from "./auth.mjs";
import { openDatabase } from "./db.mjs";
import { createInbox, startSmtpSink } from "./inbox.mjs";
import { loadSigningKey, verifyJwt } from "./jwt.mjs";
import { createRealtime } from "./realtime.mjs";
import { handleRest } from "./rest.mjs";
import { createStorage } from "./storage.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const MAX_BODY = 120 * 1024 * 1024;

function readBody(request) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolveBody(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

const jsonResponse = (status, body) => ({ status, headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body) });

/**
 * @param {object} options
 * @param {number} [options.port] default 54321
 * @param {string | null} [options.dataDir] PGlite directory; null: in memory (throw-away)
 * @param {string} [options.storageDir] default: next to dataDir, or a temp folder when in memory
 * @param {string | null} [options.keyFile] where the ES256 key lives (null: ephemeral)
 * @param {string} options.secretKey the service key (SUPABASE_SECRET_KEY)
 * @param {string} options.jwtSecret LOCAL_JWT_SECRET (HS256 tokens and signed storage URLs)
 * @param {string} [options.publishableKey] default sb_publishable_local
 * @param {string} [options.siteUrl] default http://localhost:3000
 * @param {number | null} [options.smtpPort] default 54325; null: no SMTP sink
 */
export async function startGateway(options) {
  const {
    port = 54321,
    host = "127.0.0.1",
    dataDir = join(root, ".local", "db"),
    publishableKey = "sb_publishable_local",
    secretKey,
    jwtSecret,
    siteUrl = "http://localhost:3000",
    smtpPort = 54325,
    migrationsDir = join(root, "supabase", "migrations"),
    log = () => {},
  } = options;
  if (!secretKey || !jwtSecret) throw new Error("secretKey and jwtSecret are required");
  const inMemory = dataDir === null;
  const storageDir = options.storageDir ?? (inMemory ? mkdtempSync(join(tmpdir(), "homeklin-storage-")) : join(dirname(dataDir), "storage"));
  const keyFile = options.keyFile === undefined ? (inMemory ? null : join(dirname(dataDir), "jwt-es256.json")) : options.keyFile;
  mkdirSync(storageDir, { recursive: true });

  const gw = await openDatabase({ dataDir });
  const applied = await gw.migrate(migrationsDir, log);
  if (applied > 0) log(`${applied} migrations applied`);

  const signing = loadSigningKey(keyFile);
  const issuer = `http://${host}:${port}/auth/v1`;
  const inbox = createInbox(gw);
  const auth = createAuth({
    gw,
    signing,
    jwtSecret,
    issuer,
    siteUrl,
    sendMail: (q, mail) => inbox.store(mail, q),
    autoconfirm: options.autoconfirm ?? false,
    emailCooldownSeconds: options.emailCooldownSeconds ?? 60,
    rateLimit: options.rateLimit ?? { max: 150, windowMs: 300_000 },
    jwtExpirySeconds: options.jwtExpirySeconds ?? 3600,
  });
  const storage = createStorage({ gw, dir: storageDir, jwtSecret, maxBytes: options.maxUploadBytes });

  // ---------------------------------------------------------------- who is calling

  /** An API key or JWT to { kind, role, claims }. */
  function identify(token, apikey) {
    const candidate = token ?? apikey;
    if (!candidate) return { ok: false, reason: "No API key found in request" };
    if (candidate === publishableKey) return { ok: true, identity: { kind: "key", role: "anon", claims: { role: "anon" } } };
    if (candidate === secretKey) return { ok: true, identity: { kind: "key", role: "service_role", claims: { role: "service_role" } } };
    const claims = verifyJwt(candidate, { key: signing, secret: jwtSecret });
    if (!claims) return { ok: false, reason: "invalid or expired JWT" };
    const role = claims.role;
    if (role !== "anon" && role !== "authenticated" && role !== "service_role") return { ok: false, reason: "invalid role claim" };
    return { ok: true, identity: { kind: claims.sub ? "user" : "key", role, claims } };
  }

  const validKey = (key) => key === publishableKey || key === secretKey || verifyJwt(key, { key: signing, secret: jwtSecret })?.role !== undefined;

  // ---------------------------------------------------------------- HTTP

  const cors = (request) => ({
    "access-control-allow-origin": request.headers.origin ?? "*",
    "access-control-allow-credentials": "true",
    "access-control-allow-headers": "authorization, x-client-info, apikey, content-type, prefer, accept, accept-profile, content-profile, range, x-upsert, cache-control, x-supabase-api-version, if-none-match",
    "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS",
    "access-control-expose-headers": "content-range, x-total-count, link, etag, content-length, content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  });

  const publicPath = (method, path) =>
    path === "/auth/v1/.well-known/jwks.json" ||
    path === "/auth/v1/health" ||
    (method === "GET" && path === "/auth/v1/verify") ||
    (method !== "POST" && /^\/storage\/v1\/object\/(public|sign)\//.test(path)) ||
    path === "/" || path === "/inbox" || path === "/inbox/" || path === "/inbox.json" || path === "/_local/health";

  async function route(request) {
    const url = new URL(request.url, `http://${host}:${port}`);
    const method = request.method;
    const path = url.pathname;
    const headers = request.headers;

    if (path === "/" || path === "/_local/health") {
      const migrations = (await gw.admin("select count(*)::int as n from local_meta.migrations"))[0].n;
      return jsonResponse(200, { name: "HomeKlin local gateway", status: "ok", migrations, endpoints: ["/auth/v1", "/rest/v1", "/storage/v1", "/realtime/v1", "/inbox"] });
    }
    const inboxPage = await inbox.handle({ path, searchParams: url.searchParams });
    if (inboxPage) return inboxPage;

    const apikey = headers.apikey ?? url.searchParams.get("apikey");
    if (!publicPath(method, path)) {
      if (!apikey) {
        return jsonResponse(401, { message: "No API key found in request", hint: "No `apikey` request header or url param was found." });
      }
      if (!validKey(apikey)) return jsonResponse(401, { message: "Invalid API key", hint: "Double check your Supabase `anon` or `service_role` API key." });
    }
    const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? "")?.[1] ?? null;
    const who = identify(bearer, apikey && validKey(apikey) ? apikey : null);
    const needsIdentity = !publicPath(method, path);
    if (!who.ok && needsIdentity) {
      if (path.startsWith("/auth/v1")) return jsonResponse(401, { code: 401, error_code: "bad_jwt", msg: `invalid JWT: ${who.reason}` });
      if (path.startsWith("/storage/v1")) return jsonResponse(401, { statusCode: "401", error: "Unauthorized", message: `invalid JWT: ${who.reason}` });
      return jsonResponse(401, { code: "PGRST301", details: null, hint: null, message: who.reason === "invalid or expired JWT" ? "JWT expired" : who.reason });
    }
    const identity = who.ok ? who.identity : { kind: "key", role: "anon", claims: { role: "anon" } };
    const body = method === "GET" || method === "HEAD" ? Buffer.alloc(0) : await readBody(request);
    const common = { method, searchParams: url.searchParams, headers, body, identity, ip: request.socket.remoteAddress ?? "local" };

    if (path === "/_local/shutdown" && method === "POST") {
      if (identity.role !== "service_role") return jsonResponse(403, { message: "service key required" });
      setTimeout(() => void close().then(() => process.exit(0)), 50);
      return jsonResponse(200, { status: "closing" });
    }
    if (path.startsWith("/auth/v1/")) return auth.handle({ ...common, path: path.slice("/auth/v1".length) });
    if (path.startsWith("/rest/v1")) return handleRest(gw, { ...common, path: path.slice("/rest/v1".length) });
    if (path.startsWith("/storage/v1/")) return storage.handle({ ...common, path: path.slice("/storage/v1".length) });
    return jsonResponse(404, { message: "Not found" });
  }

  const server = createServer(async (request, response) => {
    const started = Date.now();
    let result;
    try {
      if (request.method === "OPTIONS") result = { status: 204, headers: {}, body: null };
      else result = await route(request);
    } catch (error) {
      result = error?.status === 413 ? jsonResponse(413, { message: "Payload too large" }) : jsonResponse(500, { message: error?.message ?? "Internal error" });
      log(`error ${request.method} ${request.url}: ${error?.stack ?? error}`);
    }
    const headers = { ...cors(request) };
    for (const [key, value] of Object.entries(result.headers ?? {})) if (value !== undefined) headers[key] = value;
    response.writeHead(result.status, headers);
    if (result.stream) result.stream.pipe(response);
    else response.end(result.body ?? undefined);
    if (log && request.url && !request.url.startsWith("/_local/health")) log(`${request.method} ${request.url.split("?")[0]} ${result.status} ${Date.now() - started}ms${result.status >= 400 && typeof result.body === "string" ? ` ${result.body.slice(0, 300)}` : ""}`);
  });
  server.requestTimeout = 0;

  const realtime = await createRealtime({ gw, identify, log });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url, `http://${host}:${port}`);
    const apikey = url.searchParams.get("apikey");
    if (url.pathname !== "/realtime/v1/websocket" || !apikey || !validKey(apikey)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    realtime.handleUpgrade(request, socket, head, { apikey, vsn: url.searchParams.get("vsn") });
  });

  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolveListen);
  });
  const smtp = smtpPort ? await startSmtpSink({ inbox, host, port: smtpPort, log }) : null;

  let closing = null;
  function close() {
    closing ??= (async () => {
      await new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      });
      await realtime.close();
      if (smtp) await new Promise((r) => smtp.close(() => r()));
      await gw.close();
      if (inMemory && !options.storageDir) rmSync(storageDir, { recursive: true, force: true });
    })();
    return closing;
  }

  return { url: `http://${host}:${port}`, port, gw, inbox, close, signing };
}

// ------------------------------------------------------------------ command line

function readEnvironment(env = process.env) {
  const secret = (name) => {
    if (env[name]) return env[name];
    console.warn(`[gateway] ${name} is not set: using a random value for this run (sessions do not survive a restart).`);
    return randomBytes(24).toString("hex");
  };
  const dbDir = env.LOCAL_DB_DIR === "memory" ? null : resolve(env.LOCAL_DB_DIR ?? join(root, ".local", "db"));
  const number = (name, fallback) => (env[name] === undefined || env[name] === "" ? fallback : Number(env[name]));
  return {
    port: number("LOCAL_GATEWAY_PORT", 54321),
    dataDir: dbDir,
    secretKey: secret("SUPABASE_SECRET_KEY"),
    jwtSecret: secret("LOCAL_JWT_SECRET"),
    publishableKey: env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "sb_publishable_local",
    siteUrl: env.SITE_URL || "http://localhost:3000",
    smtpPort: env.LOCAL_SMTP_PORT === "off" ? null : number("LOCAL_SMTP_PORT", 54325),
    autoconfirm: env.LOCAL_AUTOCONFIRM === "1",
    emailCooldownSeconds: number("LOCAL_EMAIL_COOLDOWN", 60),
    rateLimit: number("LOCAL_RATE_LIMIT", 150) === 0 ? { max: 0, windowMs: 1 } : { max: number("LOCAL_RATE_LIMIT", 150), windowMs: 300_000 },
    storageDir: env.LOCAL_STORAGE_DIR ? resolve(env.LOCAL_STORAGE_DIR) : undefined,
    log: env.LOCAL_GATEWAY_VERBOSE === "1" ? (line) => console.log(`[gateway] ${line}`) : () => {},
  };
}

if (import.meta.main) {
  try {
    const gateway = await startGateway(readEnvironment());
    console.log(`[gateway] ready on ${gateway.url}`);
    const stop = () => void gateway.close().then(() => process.exit(0));
    for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"]) process.on(signal, stop);
  } catch (error) {
    console.error(`[gateway] failed to start: ${error?.message ?? error}`);
    process.exit(1);
  }
}
