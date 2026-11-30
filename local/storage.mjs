// A Supabase Storage subset: buckets (from storage.buckets), upload (also upsert), copy, move, remove,
// list, signed URLs and serving files (public, signed, authenticated) with Range support for video.
// Rows of storage.objects are read and written as the caller's database role, so the policies the
// migrations define decide who may do what. Files sit on disk under <dir>/<bucket>/<object id>.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import { rm, stat, writeFile, copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { signJwt, verifyJwt } from "./jwt.mjs";

class StorageError extends Error {
  constructor(status, error, message) {
    super(message);
    this.status = status;
    this.error = error;
  }
}

const json = (status, body, headers = {}) => ({ status, headers: { "content-type": "application/json; charset=utf-8", ...headers }, body: JSON.stringify(body) });

function badKey(name) {
  if (typeof name !== "string" || name === "" || name.length > 1024) return true;
  if (name.startsWith("/") || name.endsWith("/") || name.includes("\0") || name.includes("\\")) return true;
  return name.split("/").some((part) => part === "" || part === "." || part === "..");
}

function mimeAllowed(allowed, mime) {
  if (!allowed || allowed.length === 0) return true;
  const base = mime.split(";")[0].trim().toLowerCase();
  return allowed.some((rule) => {
    const r = rule.toLowerCase();
    return r === base || (r.endsWith("/*") && base.startsWith(r.slice(0, -1)));
  });
}

/** Parses a multipart/form-data body (what storage-js sends for Blob uploads). */
async function parseMultipart(body, contentType) {
  const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
  let file = null;
  let cacheControl = null;
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") {
      if (key === "cacheControl") cacheControl = value;
    } else file = value;
  }
  if (!file) throw new StorageError(400, "invalid_request", "No file in the form data");
  return { bytes: Buffer.from(await file.arrayBuffer()), mimetype: file.type || "application/octet-stream", cacheControl };
}

/**
 * @param {{ gw: import("./db.mjs").Gateway, dir: string, jwtSecret: string, maxBytes?: number }} options
 */
export function createStorage({ gw, dir, jwtSecret, maxBytes = 100 * 1024 * 1024 }) {
  const fileOf = (bucketId, objectId) => join(dir, bucketId, objectId);

  async function getBucket(id) {
    const rows = await gw.admin("select * from storage.buckets where id = $1", [id]);
    if (!rows[0]) throw new StorageError(404, "Bucket not found", "Bucket not found");
    return rows[0];
  }

  const subject = (identity) => (identity.kind === "user" ? identity.claims.sub : null);

  function objectJson(row) {
    return {
      name: row.name,
      id: row.id,
      updated_at: row.updated_at,
      created_at: row.created_at,
      last_accessed_at: row.last_accessed_at,
      metadata: row.metadata,
    };
  }

  // ---------------------------------------------------------------- upload

  async function upload(request, bucketId, name) {
    const { identity, headers } = request;
    if (badKey(name)) throw new StorageError(400, "InvalidKey", `Invalid key: ${name}`);
    const bucket = await getBucket(bucketId);
    const contentType = String(headers["content-type"] ?? "application/octet-stream");
    let bytes;
    let mimetype;
    let cacheControl = String(headers["cache-control"] ?? "max-age=3600");
    if (contentType.startsWith("multipart/form-data")) {
      const parsed = await parseMultipart(request.body, contentType);
      bytes = parsed.bytes;
      mimetype = parsed.mimetype;
      if (parsed.cacheControl) cacheControl = `max-age=${parsed.cacheControl}`;
    } else {
      bytes = request.body;
      mimetype = contentType;
    }
    const limit = bucket.file_size_limit == null ? maxBytes : Math.min(Number(bucket.file_size_limit), maxBytes);
    if (bytes.length > limit) throw new StorageError(413, "Payload too large", "The object exceeded the maximum allowed size");
    if (!mimeAllowed(bucket.allowed_mime_types, mimetype)) throw new StorageError(415, "invalid_mime_type", `mime type ${mimetype.split(";")[0]} is not supported`);
    const upsert = String(headers["x-upsert"] ?? "false") === "true";
    const metadata = {
      eTag: `"${createHash("md5").update(bytes).digest("hex")}"`,
      size: bytes.length,
      mimetype,
      cacheControl,
      lastModified: new Date().toISOString(),
      contentLength: bytes.length,
      httpStatusCode: 200,
    };
    const owner = subject(identity);
    const result = await gw.run(identity, async (q) => {
      const conflict = upsert
        ? " on conflict (bucket_id, name) do update set metadata = excluded.metadata, owner = excluded.owner, owner_id = excluded.owner_id, updated_at = now(), last_accessed_at = now()"
        : "";
      const rows = await q(
        `insert into storage.objects (bucket_id, name, owner, owner_id, metadata, version) values ($1, $2, $3::text::uuid, $3::text, $4::text::jsonb, $5)${conflict} returning id`,
        [bucketId, name, owner, JSON.stringify(metadata), randomUUID()],
      );
      const id = rows[0].id;
      const path = fileOf(bucketId, id);
      mkdirSync(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      return { Id: id, Key: `${bucketId}/${name}` };
    });
    return json(200, result);
  }

  // ---------------------------------------------------------------- reading objects

  async function findObject(identity, bucketId, name, mode) {
    if (mode === "admin") return (await gw.admin("select * from storage.objects where bucket_id = $1 and name = $2", [bucketId, name]))[0];
    return gw.run(identity, async (q) => (await q("select * from storage.objects where bucket_id = $1 and name = $2", [bucketId, name]))[0]);
  }

  async function serve(request, row) {
    const path = fileOf(row.bucket_id, row.id);
    let info;
    try {
      info = await stat(path);
    } catch {
      throw new StorageError(404, "not_found", "Object not found");
    }
    const size = info.size;
    const meta = row.metadata ?? {};
    const headers = {
      "content-type": meta.mimetype ?? "application/octet-stream",
      "accept-ranges": "bytes",
      "cache-control": meta.cacheControl ?? "max-age=3600",
      etag: meta.eTag ?? `"${row.id}"`,
      "last-modified": new Date(row.updated_at ?? Date.now()).toUTCString(),
    };
    const download = request.searchParams.get("download");
    if (download !== null) headers["content-disposition"] = `attachment; filename="${(download || row.name.split("/").pop()).replaceAll('"', "")}"`;
    let start = 0;
    let end = size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(request.headers.range ?? ""));
    if (range && size > 0) {
      if (range[1] === "" && range[2] !== "") {
        start = Math.max(0, size - Number(range[2]));
      } else {
        start = Number(range[1]);
        if (range[2] !== "") end = Math.min(size - 1, Number(range[2]));
      }
      if (start > end || start >= size) return { status: 416, headers: { "content-range": `bytes */${size}`, "content-type": "application/json" }, body: JSON.stringify({ statusCode: "416", error: "Range Not Satisfiable", message: "Range Not Satisfiable" }) };
      status = 206;
      headers["content-range"] = `bytes ${start}-${end}/${size}`;
    }
    headers["content-length"] = String(size === 0 ? 0 : end - start + 1);
    if (request.method === "HEAD" || size === 0) return { status, headers, body: null };
    return { status, headers, stream: createReadStream(path, { start, end }) };
  }

  async function getPublic(request, bucketId, name) {
    const bucket = await getBucket(bucketId);
    if (!bucket.public) throw new StorageError(400, "not_found", "Object not found");
    const row = await findObject(request.identity, bucketId, name, "admin");
    if (!row) throw new StorageError(400, "not_found", "Object not found");
    return serve(request, row);
  }

  async function getAuthenticated(request, bucketId, name) {
    const row = await findObject(request.identity, bucketId, name, "user");
    if (!row) throw new StorageError(400, "not_found", "Object not found");
    return serve(request, row);
  }

  async function getSigned(request, bucketId, name) {
    const claims = verifyJwt(request.searchParams.get("token"), { secret: jwtSecret });
    if (!claims || claims.url !== `${bucketId}/${name}`) throw new StorageError(400, "InvalidJWT", "Invalid or expired token");
    const row = await findObject(request.identity, bucketId, name, "admin");
    if (!row) throw new StorageError(400, "not_found", "Object not found");
    return serve(request, row);
  }

  // ---------------------------------------------------------------- signed URLs

  async function signOne(identity, bucketId, name, expiresIn) {
    const row = await findObject(identity, bucketId, name, "user");
    if (!row) return null;
    const now = Math.floor(Date.now() / 1000);
    const token = signJwt({ url: `${bucketId}/${name}`, iat: now, exp: now + expiresIn }, { alg: "HS256", secret: jwtSecret });
    return `/object/sign/${bucketId}/${name.split("/").map(encodeURIComponent).join("/")}?token=${token}`;
  }

  const seconds = (value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || n > 31_536_000) throw new StorageError(400, "invalid_request", "expiresIn must be a positive number of seconds");
    return Math.floor(n);
  };

  // ---------------------------------------------------------------- remove, copy, move, list

  async function removeObjects(identity, bucketId, names) {
    await getBucket(bucketId);
    const rows = await gw.run(identity, async (q) => q("delete from storage.objects where bucket_id = $1 and name = any($2::text[]) returning *", [bucketId, names]));
    for (const row of rows) await rm(fileOf(bucketId, row.id), { force: true });
    return rows.map(objectJson);
  }

  async function copyOrMove(request, move) {
    const { identity, headers } = request;
    const input = JSON.parse(request.body.toString("utf8") || "{}");
    const sourceBucket = input.bucketId;
    const destBucket = input.destinationBucket ?? sourceBucket;
    const { sourceKey, destinationKey } = input;
    if (badKey(sourceKey) || badKey(destinationKey)) throw new StorageError(400, "InvalidKey", "Invalid key");
    await getBucket(sourceBucket);
    await getBucket(destBucket);
    const upsert = String(headers["x-upsert"] ?? "false") === "true";
    const result = await gw.run(identity, async (q) => {
      const source = (await q("select * from storage.objects where bucket_id = $1 and name = $2", [sourceBucket, sourceKey]))[0];
      if (!source) throw new StorageError(400, "not_found", "Object not found");
      if (move) {
        await q("update storage.objects set bucket_id = $3, name = $4, updated_at = now() where bucket_id = $1 and name = $2", [sourceBucket, sourceKey, destBucket, destinationKey]);
        if (sourceBucket !== destBucket) {
          await mkdirSync(dirname(fileOf(destBucket, source.id)), { recursive: true });
          await copyFile(fileOf(sourceBucket, source.id), fileOf(destBucket, source.id));
          await rm(fileOf(sourceBucket, source.id), { force: true });
        }
        return { message: "Successfully moved" };
      }
      const conflict = upsert ? " on conflict (bucket_id, name) do update set metadata = excluded.metadata, updated_at = now()" : "";
      const rows = await q(
        `insert into storage.objects (bucket_id, name, owner, owner_id, metadata, version) values ($1, $2, $3::text::uuid, $3::text, $4::text::jsonb, $5)${conflict} returning id`,
        [destBucket, destinationKey, subject(identity), JSON.stringify({ ...source.metadata, lastModified: new Date().toISOString() }), randomUUID()],
      );
      const id = rows[0].id;
      mkdirSync(dirname(fileOf(destBucket, id)), { recursive: true });
      await copyFile(fileOf(sourceBucket, source.id), fileOf(destBucket, id));
      return { Id: id, Key: `${destBucket}/${destinationKey}`, name: destinationKey, bucket_id: destBucket };
    });
    return json(200, result);
  }

  async function list(request, bucketId) {
    const input = JSON.parse(request.body.toString("utf8") || "{}");
    await getBucket(bucketId);
    const prefix = String(input.prefix ?? "").replace(/^\/+|\/+$/g, "");
    const limit = Math.min(1000, Math.max(1, Number(input.limit ?? 100)));
    const offset = Math.max(0, Number(input.offset ?? 0));
    const search = String(input.search ?? "");
    const base = prefix === "" ? "" : `${prefix}/`;
    const rows = await gw.run(request.identity, async (q) =>
      q("select * from storage.objects where bucket_id = $1 and left(name, $2::int) = $3", [bucketId, base.length, base]),
    );
    const entries = new Map();
    for (const row of rows) {
      if (!row.name.startsWith(base)) continue;
      const rest = row.name.slice(base.length);
      if (search && !rest.toLowerCase().includes(search.toLowerCase())) continue;
      const slash = rest.indexOf("/");
      if (slash < 0) entries.set(rest, { ...objectJson(row), name: rest });
      else if (!entries.has(rest.slice(0, slash))) entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), id: null, updated_at: null, created_at: null, last_accessed_at: null, metadata: null });
    }
    const sortBy = input.sortBy ?? { column: "name", order: "asc" };
    const factor = String(sortBy.order).toLowerCase() === "desc" ? -1 : 1;
    const column = ["name", "updated_at", "created_at", "last_accessed_at"].includes(sortBy.column) ? sortBy.column : "name";
    const sorted = [...entries.values()].sort((a, b) => factor * String(a[column] ?? "").localeCompare(String(b[column] ?? "")));
    return json(200, sorted.slice(offset, offset + limit));
  }

  // ---------------------------------------------------------------- routing

  return {
    /** @param {{ method: string, path: string, searchParams: URLSearchParams, headers: object, body: Buffer, identity: object }} request */
    async handle(request) {
      try {
        const { method, path } = request;
        const segments = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
        const [first, second, ...rest] = segments;

        if (first === "bucket") {
          if (method === "GET" && second) {
            const bucket = await getBucket(second);
            return json(200, { id: bucket.id, name: bucket.name, owner: bucket.owner ?? "", owner_id: bucket.owner_id ?? "", public: bucket.public, file_size_limit: bucket.file_size_limit == null ? null : Number(bucket.file_size_limit), allowed_mime_types: bucket.allowed_mime_types, created_at: bucket.created_at, updated_at: bucket.updated_at });
          }
          if (method === "GET") {
            const rows = await gw.admin("select * from storage.buckets order by name");
            return json(200, rows.map((b) => ({ id: b.id, name: b.name, public: b.public, file_size_limit: b.file_size_limit == null ? null : Number(b.file_size_limit), allowed_mime_types: b.allowed_mime_types, created_at: b.created_at, updated_at: b.updated_at })));
          }
          if (request.identity.role !== "service_role") throw new StorageError(403, "Unauthorized", "new row violates row-level security policy");
          const input = JSON.parse(request.body.toString("utf8") || "{}");
          if (method === "POST") {
            await gw.admin("insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ($1, $1, $2, $3, $4)", [input.id ?? input.name, Boolean(input.public), input.file_size_limit ?? null, input.allowed_mime_types ?? null]);
            return json(200, { name: input.id ?? input.name });
          }
          if (method === "PUT" && second) {
            await gw.admin("update storage.buckets set public = coalesce($2, public), file_size_limit = $3, allowed_mime_types = $4, updated_at = now() where id = $1", [second, input.public ?? null, input.file_size_limit ?? null, input.allowed_mime_types ?? null]);
            return json(200, { message: "Successfully updated" });
          }
          if (method === "DELETE" && second) {
            await gw.admin("delete from storage.buckets where id = $1", [second]);
            return json(200, { message: "Successfully deleted" });
          }
        }

        if (first === "object") {
          if (second === "list" && method === "POST") return await list(request, rest[0]);
          if (second === "copy" && method === "POST") return await copyOrMove(request, false);
          if (second === "move" && method === "POST") return await copyOrMove(request, true);
          if (second === "sign") {
            const [bucketId, ...nameParts] = rest;
            if (method === "POST" && nameParts.length === 0) {
              const input = JSON.parse(request.body.toString("utf8") || "{}");
              const expires = seconds(input.expiresIn);
              const out = [];
              for (const name of input.paths ?? []) {
                const url = badKey(name) ? null : await signOne(request.identity, bucketId, name, expires);
                out.push(url ? { error: null, path: name, signedURL: url } : { error: "Either the object does not exist or you do not have access to it", path: name, signedURL: null });
              }
              return json(200, out);
            }
            const name = nameParts.join("/");
            if (method === "POST") {
              const input = JSON.parse(request.body.toString("utf8") || "{}");
              if (badKey(name)) throw new StorageError(400, "InvalidKey", `Invalid key: ${name}`);
              const url = await signOne(request.identity, bucketId, name, seconds(input.expiresIn));
              if (!url) throw new StorageError(400, "not_found", "Object not found");
              return json(200, { signedURL: url });
            }
            if (method === "GET" || method === "HEAD") return await getSigned(request, bucketId, name);
          }
          if ((second === "public" || second === "authenticated") && (method === "GET" || method === "HEAD")) {
            const [bucketId, ...nameParts] = rest;
            const name = nameParts.join("/");
            return second === "public" ? await getPublic(request, bucketId, name) : await getAuthenticated(request, bucketId, name);
          }
          // /object/:bucket[/*path]
          const bucketId = second;
          const name = rest.join("/");
          if ((method === "POST" || method === "PUT") && name) return await upload(request, bucketId, name);
          if ((method === "GET" || method === "HEAD") && name) return await getAuthenticated(request, bucketId, name);
          if (method === "DELETE") {
            const names = name ? [name] : (JSON.parse(request.body.toString("utf8") || "{}").prefixes ?? []);
            return json(200, await removeObjects(request.identity, bucketId, names));
          }
        }
        throw new StorageError(404, "not_found", "Route not found");
      } catch (error) {
        if (error instanceof StorageError) {
          return json(error.status, { statusCode: String(error.status), error: error.error, message: error.message });
        }
        if (error?.code === "42501") return json(403, { statusCode: "403", error: "Unauthorized", message: "new row violates row-level security policy" });
        if (error?.code === "23505") return json(409, { statusCode: "409", error: "Duplicate", message: "The resource already exists" });
        if (error instanceof SyntaxError) return json(400, { statusCode: "400", error: "invalid_request", message: "Invalid JSON body" });
        return json(500, { statusCode: "500", error: "InternalError", message: error?.message ?? "Unexpected failure" });
      }
    },
  };
}
