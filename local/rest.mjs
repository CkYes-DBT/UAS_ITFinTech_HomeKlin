// A PostgREST subset, as far as supabase-js (postgrest-js) uses it here: select with column lists,
// aliases, casts and embedded tables, filters, order, limit/offset, count, insert/upsert/update/delete
// with Prefer return=..., single-object responses and RPC. All SQL is built from quoted identifiers
// and parameters; a value from the request is never pasted into SQL. Rows reach Postgres as the
// caller's role, so row-level security decides everything, as in the hosted service.
import { ident } from "./db.mjs";

const JSON_TYPE = "application/json; charset=utf-8";
const OBJECT_TYPE = "application/vnd.pgrst.object+json; charset=utf-8";

export class ApiError extends Error {
  constructor(status, code, message, details = null, hint = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.hint = hint;
  }
}

/** The status PostgREST gives to a Postgres error code. */
export function pgStatus(code, role) {
  if (!code) return 500;
  if (code === "42501") return role === "anon" ? 401 : 403;
  if (code === "P0001") return 400;
  if (code === "23503" || code === "23505") return 409;
  if (code.startsWith("PT")) return Number(code.slice(2)) || 500;
  if (code === "42883" || code === "42P01") return 404;
  if (code === "42P17" || code.startsWith("XX") || code.startsWith("53") || code.startsWith("58")) return 500;
  if (code === "57014") return 504;
  if (code === "25006") return 405;
  if (code.startsWith("08")) return 503;
  if (/^(22|23|42|40|P0|2B|0A|21|2F|44|55|54)/.test(code)) return 400;
  return 400;
}

export function errorBody(error, role) {
  if (error instanceof ApiError) {
    return { status: error.status, body: { code: error.code, details: error.details, hint: error.hint, message: error.message } };
  }
  const code = error?.code && /^[0-9A-Z]{5}$/.test(error.code) ? error.code : null;
  return {
    status: pgStatus(code, role),
    body: { code: code ?? "XX000", details: error?.detail ?? null, hint: error?.hint ?? null, message: error?.message ?? String(error) },
  };
}

// ------------------------------------------------------------------ catalog (columns, keys, functions)

async function loadCatalog(gw) {
  if (gw.restCatalog?.version === gw.catalogVersion) return gw.restCatalog;
  const columns = await gw.admin(
    `select c.relname::text as rel, a.attname::text as col, format_type(a.atttypid, a.atttypmod) as type
     from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind in ('r','v','m','p','f') and a.attnum > 0 and not a.attisdropped
     order by c.relname, a.attnum`,
  );
  const tables = new Map();
  for (const { rel, col, type } of columns) {
    if (!tables.has(rel)) tables.set(rel, new Map());
    tables.get(rel).set(col, type);
  }
  const keys = await gw.admin(
    `select c.relname::text as rel, array_agg(a.attname::text order by k.ord) as cols
     from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
     cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
     join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
     where n.nspname = 'public' and i.indisprimary group by c.relname`,
  );
  const primaryKeys = new Map(keys.map((row) => [row.rel, row.cols]));
  const fkRows = await gw.admin(
    `select con.conname::text as name, cl.relname::text as child, pl.relname::text as parent,
       (select array_agg(att.attname::text order by k.ord) from unnest(con.conkey) with ordinality as k(attnum, ord)
          join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k.attnum) as child_cols,
       (select array_agg(att.attname::text order by k.ord) from unnest(con.confkey) with ordinality as k(attnum, ord)
          join pg_attribute att on att.attrelid = con.confrelid and att.attnum = k.attnum) as parent_cols
     from pg_constraint con join pg_class cl on cl.oid = con.conrelid join pg_class pl on pl.oid = con.confrelid
       join pg_namespace n on n.oid = cl.relnamespace join pg_namespace pn on pn.oid = pl.relnamespace
     where con.contype = 'f' and n.nspname = 'public' and pn.nspname = 'public'`,
  );
  gw.restCatalog = { version: gw.catalogVersion, tables, primaryKeys, fks: fkRows };
  return gw.restCatalog;
}

// ------------------------------------------------------------------ select list and embeds

/** Splits "a,b(c,d),e" at top-level commas. */
function splitTop(text, separator = ",") {
  const parts = [];
  let depth = 0;
  let quoted = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "(") depth += 1;
    else if (!quoted && ch === ")") depth -= 1;
    else if (!quoted && depth === 0 && ch === separator) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== "");
}

function parseSelect(text) {
  const items = [];
  for (const raw of splitTop(text || "*")) {
    const open = raw.indexOf("(");
    if (open > 0 && raw.endsWith(")")) {
      let head = raw.slice(0, open);
      let alias = null;
      const colon = head.indexOf(":");
      if (colon > 0) {
        alias = head.slice(0, colon);
        head = head.slice(colon + 1);
      }
      const [name, ...flags] = head.split("!");
      let inner = false;
      let hint = null;
      for (const flag of flags) {
        if (flag === "inner") inner = true;
        else if (flag === "left") inner = false;
        else hint = flag;
      }
      items.push({ embed: true, name, alias: alias ?? name, inner, hint, children: parseSelect(raw.slice(open + 1, -1)) });
      continue;
    }
    let rest = raw;
    let cast = null;
    const castAt = rest.indexOf("::");
    if (castAt > 0) {
      cast = rest.slice(castAt + 2);
      rest = rest.slice(0, castAt);
    }
    let alias = null;
    const colon = rest.indexOf(":");
    if (colon > 0) {
      alias = rest.slice(0, colon);
      rest = rest.slice(colon + 1);
    }
    items.push({ embed: false, column: rest, alias, cast });
  }
  return items;
}

const safeType = (text) => {
  if (!/^[a-zA-Z_][a-zA-Z0-9_ ]*(\[\])?$/.test(text)) throw new ApiError(400, "PGRST100", `Invalid cast: ${text}`);
  return text;
};

class Builder {
  constructor(catalog) {
    this.catalog = catalog;
    this.params = [];
    this.aliasCount = 0;
  }
  param(value) {
    this.params.push(value);
    return `$${this.params.length}`;
  }
  alias() {
    this.aliasCount += 1;
    return `e${this.aliasCount}`;
  }
  requireTable(name) {
    const table = this.catalog.tables.get(name);
    if (!table) {
      throw new ApiError(404, "PGRST205", `Could not find the table 'public.${name}' in the schema cache`, null, null);
    }
    return table;
  }

  /** The SQL expressions of a select list on `alias` (a row of `table`). */
  selectList(items, tableName, alias) {
    const out = [];
    const exists = [];
    for (const item of items) {
      if (!item.embed) {
        if (item.column === "*") {
          out.push(`${ident(alias)}.*`);
          continue;
        }
        let expr = `${ident(alias)}.${ident(item.column)}`;
        if (item.cast) expr = `(${expr})::${safeType(item.cast)}`;
        const name = item.alias ?? item.column;
        out.push(`${expr} as ${ident(name)}`);
        continue;
      }
      const relation = this.relation(tableName, item);
      const childAlias = this.alias();
      const childTable = relation.other;
      const inner = this.selectList(item.children, childTable, childAlias);
      const join = relation.pairs.map(([mine, theirs]) => `${ident(childAlias)}.${ident(theirs)} = ${ident(alias)}.${ident(mine)}`).join(" and ");
      const sub = `select ${inner.list.join(", ") || "1"} from public.${ident(childTable)} as ${ident(childAlias)} where ${join}${inner.exists.map((e) => ` and ${e}`).join("")}`;
      const wrapper = this.alias();
      if (relation.many) out.push(`coalesce((select json_agg(${wrapper}) from (${sub}) as ${wrapper}), '[]'::json) as ${ident(item.alias)}`);
      else out.push(`(select to_json(${wrapper}) from (${sub} limit 1) as ${wrapper}) as ${ident(item.alias)}`);
      if (item.inner) {
        const existsAlias = this.alias();
        exists.push(`exists (select 1 from public.${ident(childTable)} as ${ident(existsAlias)} where ${relation.pairs.map(([mine, theirs]) => `${ident(existsAlias)}.${ident(theirs)} = ${ident(alias)}.${ident(mine)}`).join(" and ")})`);
      }
    }
    return { list: out, exists };
  }

  /** How an embedded table relates to `table`: many-to-one (an object) or one-to-many (an array). */
  relation(parentName, item) {
    this.requireTable(item.name);
    const candidates = [];
    for (const fk of this.catalog.fks) {
      const matchHint = !item.hint || fk.name === item.hint || fk.child_cols.includes(item.hint);
      if (!matchHint) continue;
      if (fk.child === parentName && fk.parent === item.name) {
        candidates.push({ many: false, other: item.name, pairs: fk.child_cols.map((c, i) => [c, fk.parent_cols[i]]) });
      } else if (fk.parent === parentName && fk.child === item.name) {
        candidates.push({ many: true, other: item.name, pairs: fk.parent_cols.map((c, i) => [c, fk.child_cols[i]]) });
      }
    }
    if (candidates.length === 0) {
      throw new ApiError(400, "PGRST200", `Could not find a relationship between '${parentName}' and '${item.name}' in the schema cache`);
    }
    if (candidates.length > 1) {
      throw new ApiError(300, "PGRST201", `Could not embed because more than one relationship was found for '${parentName}' and '${item.name}'`);
    }
    return candidates[0];
  }
}

// ------------------------------------------------------------------ filters

const RESERVED = new Set(["select", "order", "limit", "offset", "on_conflict", "columns", "and", "or", "not.and", "not.or"]);
const OPS = new Set(["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "is", "in", "cs", "cd", "ov", "match", "imatch", "fts", "plfts", "phfts", "wfts", "isdistinct", "sl", "sr", "nxr", "nxl", "adj"]);

function unquote(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replace(/\\(.)/g, "$1");
  return trimmed;
}

function columnExpr(builder, table, tableName, name) {
  let base = name;
  let tail = "";
  const arrow = name.search(/->/);
  if (arrow > 0) {
    base = name.slice(0, arrow);
    tail = name.slice(arrow);
  }
  const type = table.get(base);
  if (!type) throw new ApiError(400, "42703", `column ${tableName}.${base} does not exist`);
  if (!tail) return { sql: `${ident(tableName)}.${ident(base)}`, type };
  // JSON path: col->a->>b
  let sql = `${ident(tableName)}.${ident(base)}`;
  for (const part of tail.split(/(->>|->)/).filter(Boolean)) {
    if (part === "->" || part === "->>") sql += part;
    else sql += /^-?\d+$/.test(part) ? part : `'${part.replaceAll("'", "''")}'`;
  }
  return { sql: `(${sql})`, type: tail.includes("->>") ? "text" : "jsonb", json: true };
}

function operatorSql(builder, left, op, value) {
  const typed = (val) => `${builder.param(val)}::text::${left.type}`;
  switch (op) {
    case "eq": return `${left.sql} = ${typed(value)}`;
    case "neq": return `${left.sql} <> ${typed(value)}`;
    case "gt": return `${left.sql} > ${typed(value)}`;
    case "gte": return `${left.sql} >= ${typed(value)}`;
    case "lt": return `${left.sql} < ${typed(value)}`;
    case "lte": return `${left.sql} <= ${typed(value)}`;
    case "isdistinct": return `${left.sql} is distinct from ${typed(value)}`;
    case "like": return `${left.sql}::text like ${builder.param(value.replaceAll("*", "%"))}::text`;
    case "ilike": return `${left.sql}::text ilike ${builder.param(value.replaceAll("*", "%"))}::text`;
    case "match": return `${left.sql}::text ~ ${builder.param(value)}::text`;
    case "imatch": return `${left.sql}::text ~* ${builder.param(value)}::text`;
    case "is": {
      const v = value.toLowerCase();
      if (v === "null") return `${left.sql} is null`;
      if (v === "true") return `${left.sql} is true`;
      if (v === "false") return `${left.sql} is false`;
      if (v === "unknown") return `${left.sql} is unknown`;
      throw new ApiError(400, "PGRST100", `Invalid value for is: ${value}`);
    }
    case "in": {
      const inner = value.trim().replace(/^\(/, "").replace(/\)$/, "");
      const items = inner === "" ? [] : splitTop(inner).map(unquote);
      if (items.length === 0) return "false";
      return `${left.sql} in (${items.map((item) => typed(item)).join(", ")})`;
    }
    case "cs": return `${left.sql} @> ${typed(value)}`;
    case "cd": return `${left.sql} <@ ${typed(value)}`;
    case "ov": return `${left.sql} && ${typed(value)}`;
    case "fts": case "plfts": case "phfts": case "wfts": {
      const fn = { fts: "to_tsquery", plfts: "plainto_tsquery", phfts: "phraseto_tsquery", wfts: "websearch_to_tsquery" }[op];
      return `to_tsvector(${left.sql}::text) @@ ${fn}(${builder.param(value)}::text)`;
    }
    default:
      throw new ApiError(400, "PGRST100", `Unknown operator: ${op}`);
  }
}

/** One "op.value" or "not.op.value" test on a column. */
function testSql(builder, table, tableName, column, spec) {
  let rest = spec;
  let negate = false;
  if (rest.startsWith("not.")) {
    negate = true;
    rest = rest.slice(4);
  }
  const dot = rest.indexOf(".");
  const op = dot < 0 ? rest : rest.slice(0, dot);
  let value = dot < 0 ? "" : rest.slice(dot + 1);
  if (!OPS.has(op)) throw new ApiError(400, "PGRST100", `"failed to parse filter (${spec})"`, `unknown operator '${op}'`);
  // "like(all)" and friends are not used; quantifiers are not supported.
  if (op !== "in" && op !== "cs" && op !== "cd" && op !== "ov") value = value.trim();
  const left = columnExpr(builder, table, tableName, column);
  const sql = operatorSql(builder, left, op, op === "in" || op === "cs" || op === "cd" || op === "ov" ? value : unquote(value));
  return negate ? `not (${sql})` : sql;
}

/** Parses the inside of or=(...) / and=(...) into SQL. */
function logicSql(builder, table, tableName, text, joiner) {
  const inner = text.trim().replace(/^\(/, "").replace(/\)$/, "");
  const parts = splitTop(inner).map((part) => {
    let negate = false;
    let body = part;
    if (body.startsWith("not.")) {
      negate = true;
      body = body.slice(4);
    }
    let sql;
    const nested = /^(and|or)\(/.exec(body);
    if (nested) sql = logicSql(builder, table, tableName, body.slice(nested[1].length), nested[1]);
    else {
      const dot = body.indexOf(".");
      if (dot < 0) throw new ApiError(400, "PGRST100", `"failed to parse logic tree (${text})"`);
      sql = testSql(builder, table, tableName, body.slice(0, dot), body.slice(dot + 1));
    }
    return negate ? `not (${sql})` : sql;
  });
  return `(${parts.join(` ${joiner} `)})`;
}

function whereSql(builder, table, tableName, searchParams) {
  const conditions = [];
  for (const [key, value] of searchParams) {
    if (key === "or" || key === "and") conditions.push(logicSql(builder, table, tableName, value, key));
    else if (key === "not.or" || key === "not.and") conditions.push(`not ${logicSql(builder, table, tableName, value, key.slice(4))}`);
    else if (!RESERVED.has(key)) conditions.push(testSql(builder, table, tableName, key, value));
  }
  return conditions;
}

function orderSql(table, tableName, text) {
  if (!text) return "";
  const parts = splitTop(text).map((part) => {
    const [column, ...flags] = part.split(".");
    if (!table.has(column.split("->")[0])) throw new ApiError(400, "42703", `column ${tableName}.${column} does not exist`);
    let sql = `${ident(tableName)}.${ident(column)}`;
    for (const flag of flags) {
      if (flag === "asc" || flag === "desc") sql += ` ${flag}`;
      else if (flag === "nullsfirst") sql += " nulls first";
      else if (flag === "nullslast") sql += " nulls last";
    }
    return sql;
  });
  return ` order by ${parts.join(", ")}`;
}

const nonNegative = (text, name) => {
  if (text == null || text === "") return null;
  if (!/^\d+$/.test(text)) throw new ApiError(400, "PGRST100", `Invalid ${name}: ${text}`);
  return Number(text);
};

// ------------------------------------------------------------------ request handling

function preferences(headers) {
  const result = {};
  for (const part of String(headers.prefer ?? "").split(",")) {
    const [key, value] = part.trim().split("=");
    if (key) result[key] = value ?? true;
  }
  return result;
}

function contentRange(offset, shown, total) {
  const range = shown === 0 ? "*" : `${offset}-${offset + shown - 1}`;
  return `${range}/${total ?? "*"}`;
}

/**
 * @param {import("./db.mjs").Gateway} gw
 * @param {{ method: string, path: string, searchParams: URLSearchParams, headers: object, body: Buffer, identity: {role: string, claims: object} }} request
 */
export async function handleRest(gw, request) {
  const { method, path, identity } = request;
  try {
    const profile = request.headers["accept-profile"] ?? request.headers["content-profile"];
    if (profile && profile !== "public") {
      throw new ApiError(406, "PGRST106", `The schema must be one of the following: public`, null, null);
    }
    const name = decodeURIComponent(path.replace(/^\/+/, "").split("/")[0] ?? "");
    if (!name) return { status: 200, headers: { "content-type": JSON_TYPE }, body: JSON.stringify({ swagger: "2.0", info: { title: "HomeKlin local" } }) };
    if (name === "rpc") {
      const fn = decodeURIComponent(path.replace(/^\/+/, "").split("/")[1] ?? "");
      return await rpc(gw, request, fn);
    }
    return await tableRequest(gw, request, name);
  } catch (error) {
    const { status, body } = errorBody(error, identity.role);
    return { status, headers: { "content-type": JSON_TYPE }, body: JSON.stringify(body) };
  }
}

function parseJsonBody(request) {
  if (request.body.length === 0) return null;
  try {
    return JSON.parse(request.body.toString("utf8"));
  } catch {
    throw new ApiError(400, "PGRST102", "Empty or invalid json");
  }
}

async function tableRequest(gw, request, tableName) {
  const { method, searchParams, headers, identity } = request;
  const catalog = await loadCatalog(gw);
  const builder = new Builder(catalog);
  const table = builder.requireTable(tableName);
  const prefer = preferences(headers);
  const wantsObject = String(headers.accept ?? "").includes("application/vnd.pgrst.object+json");
  const asRepresentation = prefer.return === "representation";
  const from = `public.${ident(tableName)} as ${ident(tableName)}`;

  const items = parseSelect(searchParams.get("select") ?? "*");
  const projection = () => builder.selectList(items, tableName, tableName);

  if (method === "GET" || method === "HEAD") {
    const where = whereSql(builder, table, tableName, searchParams);
    const select = projection();
    where.push(...select.exists);
    const whereText = where.length ? ` where ${where.join(" and ")}` : "";
    const limit = nonNegative(searchParams.get("limit"), "limit");
    const offset = nonNegative(searchParams.get("offset"), "offset") ?? 0;
    const page = `${orderSql(table, tableName, searchParams.get("order"))}${limit != null ? ` limit ${limit}` : ""}${offset ? ` offset ${offset}` : ""}`;
    const sql = `select coalesce(json_agg(r), '[]'::json)::text as j, count(*)::int as n from (select ${select.list.join(", ")} from ${from}${whereText}${page}) as r`;
    const countSql = prefer.count === "exact" || prefer.count === "planned" || prefer.count === "estimated"
      ? `select count(*)::int as n from ${from}${whereText}`
      : null;
    const result = await gw.run(identity, async (q) => {
      const rows = await q(sql, builder.params);
      const total = countSql ? (await q(countSql, builder.params))[0].n : null;
      return { ...rows[0], total };
    });
    return shape({ method, wantsObject, json: result.j, count: result.n, total: result.total, offset, status: 200, representation: true });
  }

  if (method === "POST") {
    const payload = parseJsonBody(request);
    if (payload === null || typeof payload !== "object") throw new ApiError(400, "PGRST102", "Empty or invalid json");
    const rows = Array.isArray(payload) ? payload : [payload];
    const columns = [];
    for (const row of rows) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) throw new ApiError(400, "PGRST102", "All object keys must match");
      for (const key of Object.keys(row)) if (!columns.includes(key)) columns.push(key);
    }
    const restrict = searchParams.get("columns");
    const allowed = restrict ? splitTop(restrict).map(unquote) : null;
    const used = allowed ? columns.filter((c) => allowed.includes(c)) : columns;
    for (const column of used) {
      if (!table.has(column)) throw new ApiError(400, "PGRST204", `Could not find the '${column}' column of '${tableName}' in the schema cache`);
    }
    let insert;
    if (rows.length === 0) insert = null;
    else if (used.length === 0) insert = `insert into public.${ident(tableName)} default values`;
    else {
      // Like PostgREST's "missing=default": a key a row leaves out takes the column's default.
      const list = used.map(ident).join(", ");
      const tuples = rows.map((row) => {
        const cells = used.map((column) => {
          if (!Object.hasOwn(row, column)) return "default";
          const value = row[column];
          if (value === null) return "null";
          const type = table.get(column);
          let text;
          if (Array.isArray(value) && type.endsWith("[]")) text = pgArrayLiteral(value);
          else if (typeof value === "object") text = JSON.stringify(value);
          else text = String(value);
          return `${builder.param(text)}::text::${type}`;
        });
        return `(${cells.join(", ")})`;
      });
      insert = `insert into public.${ident(tableName)} (${list}) values ${tuples.join(", ")}`;
    }
    const resolution = prefer.resolution;
    if (insert && (resolution === "merge-duplicates" || resolution === "ignore-duplicates")) {
      const target = searchParams.get("on_conflict")
        ? splitTop(searchParams.get("on_conflict")).map((c) => ident(unquote(c)))
        : (catalog.primaryKeys.get(tableName) ?? []).map(ident);
      if (target.length === 0) throw new ApiError(400, "PGRST100", "on_conflict needs a primary key or columns");
      if (resolution === "ignore-duplicates") insert += ` on conflict (${target.join(", ")}) do nothing`;
      else {
        const sets = used.filter((c) => !target.includes(ident(c))).map((c) => `${ident(c)} = excluded.${ident(c)}`);
        insert += sets.length
          ? ` on conflict (${target.join(", ")}) do update set ${sets.join(", ")}`
          : ` on conflict (${target.join(", ")}) do nothing`;
      }
    }
    if (!insert) return shape({ method, wantsObject, json: "[]", count: 0, status: 201, representation: asRepresentation });
    return await mutate(gw, { builder, identity, tableName, table, mutation: insert, asRepresentation, wantsObject, status: 201, prefer, items });
  }

  if (method === "PATCH") {
    const payload = parseJsonBody(request);
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) throw new ApiError(400, "PGRST102", "Empty or invalid json");
    const keys = Object.keys(payload);
    for (const column of keys) {
      if (!table.has(column)) throw new ApiError(400, "PGRST204", `Could not find the '${column}' column of '${tableName}' in the schema cache`);
    }
    const where = whereSql(builder, table, tableName, searchParams);
    const whereText = where.length ? ` where ${where.join(" and ")}` : "";
    let mutation;
    if (keys.length === 0) mutation = `select * from public.${ident(tableName)} as ${ident(tableName)}${whereText}`;
    else {
      const body = builder.param(JSON.stringify(payload));
      mutation = `update public.${ident(tableName)} as ${ident(tableName)} set ${keys.map((c) => `${ident(c)} = r.${ident(c)}`).join(", ")} from (select * from json_populate_record(null::public.${ident(tableName)}, ${body}::text::json)) as r${whereText}`;
    }
    return await mutate(gw, { builder, identity, tableName, table, mutation, asRepresentation, wantsObject, status: asRepresentation ? 200 : 204, prefer, items, readOnly: keys.length === 0 });
  }

  if (method === "DELETE") {
    const where = whereSql(builder, table, tableName, searchParams);
    const whereText = where.length ? ` where ${where.join(" and ")}` : "";
    const mutation = `delete from public.${ident(tableName)} as ${ident(tableName)}${whereText}`;
    return await mutate(gw, { builder, identity, tableName, table, mutation, asRepresentation, wantsObject, status: asRepresentation ? 200 : 204, prefer, items });
  }

  throw new ApiError(405, "PGRST117", `Unsupported HTTP method: ${method}`);
}

async function mutate(gw, { builder, identity, tableName, table, mutation, asRepresentation, wantsObject, status, items, readOnly }) {
  const select = builder.selectList(items, tableName, tableName);
  const needsRows = asRepresentation || wantsObject;
  const sql = readOnly
    ? `with m as (${mutation}) select coalesce(json_agg(r), '[]'::json)::text as j, count(*)::int as n from (select ${select.list.join(", ")} from m as ${ident(tableName)}) as r`
    : needsRows
      ? `with m as (${mutation} returning ${ident(tableName)}.*) select coalesce(json_agg(r), '[]'::json)::text as j, count(*)::int as n from (select ${select.list.join(", ")} from m as ${ident(tableName)}) as r`
      : `with m as (${mutation} returning 1 as one) select '[]'::text as j, count(*)::int as n from m`;
  const result = await gw.run(identity, async (q) => {
    const rows = await q(sql, builder.params);
    if (wantsObject && rows[0].n !== 1) {
      // PostgREST rolls the change back when the caller asked for exactly one row and got another count.
      throw new ApiError(406, "PGRST116", "JSON object requested, multiple (or no) rows returned", `The result contains ${rows[0].n} rows`);
    }
    return rows[0];
  });
  return shape({ method: "POST", wantsObject, json: result.j, count: result.n, status, representation: needsRows, minimalStatus: status });
}

function shape({ method, wantsObject, json, count, total = null, offset = 0, status, representation }) {
  const headers = { "content-type": wantsObject ? OBJECT_TYPE : JSON_TYPE };
  if (total != null || (method === "GET" || method === "HEAD")) headers["content-range"] = contentRange(offset, count, total);
  if (wantsObject) {
    if (count !== 1) {
      return {
        status: 406,
        headers: { "content-type": JSON_TYPE },
        body: JSON.stringify({ code: "PGRST116", details: `The result contains ${count} rows`, hint: null, message: "JSON object requested, multiple (or no) rows returned" }),
      };
    }
    json = json.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  }
  if (!representation) return { status, headers: { ...headers, "content-type": undefined }, body: null };
  if (total != null && status === 200 && count < total && offset + count < total) status = 206;
  return { status, headers, body: method === "HEAD" ? null : json };
}

// ------------------------------------------------------------------ RPC

async function rpc(gw, request, fnName) {
  const { method, searchParams, headers, identity } = request;
  if (method !== "POST" && method !== "GET" && method !== "HEAD") throw new ApiError(405, "PGRST117", `Unsupported HTTP method: ${method}`);
  let args = {};
  if (method === "POST") {
    const payload = parseJsonBody(request);
    if (payload && typeof payload === "object" && !Array.isArray(payload)) args = payload;
    else if (payload !== null) throw new ApiError(400, "PGRST102", "Empty or invalid json");
  } else {
    for (const [key, value] of searchParams) if (!["select", "order", "limit", "offset"].includes(key)) args[key] = value;
  }
  const keys = Object.keys(args);

  const candidates = await gw.admin(
    `select p.oid::int as oid, p.proname::text as name, p.proretset as retset, p.prorettype::int as rettype,
       t.typtype::text as rettyptype, format_type(p.prorettype, null) as rettypename,
       coalesce(p.proargnames, '{}'::text[]) as argnames, p.pronargs::int as nargs, p.pronargdefaults::int as ndefaults,
       coalesce(p.proargmodes, '{}'::"char"[])::text[] as argmodes,
       (select array_agg(format_type(x, null) order by o) from unnest(p.proargtypes) with ordinality as u(x, o)) as argtypes,
       (select array_agg(typcategory::text order by o) from unnest(p.proargtypes) with ordinality as u(x, o) join pg_type ty on ty.oid = x) as argcats
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_type t on t.oid = p.prorettype
     where n.nspname = 'public' and p.proname = $1 and p.prokind = 'f'`,
    [fnName],
  );
  for (const c of candidates) {
    // Input arguments only (OUT and TABLE columns are listed in argnames too when modes exist).
    c.inputNames = c.argmodes.length
      ? c.argnames.filter((_, i) => ["i", "b", "v"].includes(c.argmodes[i]))
      : c.argnames.slice(0, c.nargs);
  }
  const usable = candidates.filter((c) => {
    const inputs = c.inputNames;
    const required = inputs.slice(0, Math.max(0, inputs.length - c.ndefaults));
    return keys.every((k) => inputs.includes(k)) && required.every((r) => keys.includes(r));
  });
  if (usable.length === 0) {
    throw new ApiError(404, "PGRST202", `Could not find the function public.${fnName}(${[...keys].sort().join(", ")}) in the schema cache`, null, "If a new function was created in the database with this name and parameters, try reloading the schema cache.");
  }
  usable.sort((a, b) => b.nargs - a.nargs);
  const fn = usable[0];
  const builder = new Builder(null);
  const inputNames = fn.inputNames;
  const callArgs = [];
  for (const key of keys) {
    const index = inputNames.indexOf(key);
    const type = fn.argtypes[index];
    const category = fn.argcats[index];
    const value = args[key];
    let text;
    if (value === null || value === undefined) text = null;
    else if (type === "json" || type === "jsonb") text = JSON.stringify(value);
    else if (category === "A" && Array.isArray(value)) text = pgArrayLiteral(value);
    else if (typeof value === "object") text = JSON.stringify(value);
    else text = String(value);
    callArgs.push(`${ident(key)} := ${builder.param(text)}::text::${type}`);
  }
  const call = `public.${ident(fnName)}(${callArgs.join(", ")})`;

  const composite = fn.rettyptype === "c" || fn.rettypename === "record";
  const isVoid = fn.rettypename === "void";
  let sql;
  if (isVoid) sql = `select '' as j, 0 as n from (select ${call}) as v`;
  else if (fn.retset) sql = `select coalesce(json_agg(f), '[]'::json)::text as j, count(*)::int as n from ${call} as f`;
  else if (composite) sql = `select to_json(f)::text as j, 1 as n from ${call} as f`;
  else sql = `select coalesce(to_json(${call}), 'null'::json)::text as j, 1 as n`;

  const result = await gw.run(identity, async (q) => (await q(sql, builder.params))[0]);
  if (isVoid) return { status: 204, headers: {}, body: null };
  const wantsObject = String(headers.accept ?? "").includes("application/vnd.pgrst.object+json");
  if (wantsObject && fn.retset) {
    if (result.n !== 1) {
      throw new ApiError(406, "PGRST116", "JSON object requested, multiple (or no) rows returned", `The result contains ${result.n} rows`);
    }
    return { status: 200, headers: { "content-type": OBJECT_TYPE }, body: result.j.trim().replace(/^\[/, "").replace(/\]$/, "").trim() };
  }
  return { status: 200, headers: { "content-type": JSON_TYPE }, body: method === "HEAD" ? null : result.j };
}

function pgArrayLiteral(values) {
  const one = (value) => {
    if (value === null || value === undefined) return "NULL";
    if (Array.isArray(value)) return pgArrayLiteral(value);
    const text = typeof value === "object" ? JSON.stringify(value) : String(value);
    return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  };
  return `{${values.map(one).join(",")}}`;
}
