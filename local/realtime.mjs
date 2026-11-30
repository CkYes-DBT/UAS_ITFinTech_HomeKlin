// Realtime, the part this product uses: Phoenix channels over a WebSocket, `postgres_changes` for
// INSERT / UPDATE / DELETE with an optional column filter, and the access_token and heartbeat events.
// Changes come from triggers on the supabase_realtime publication (db.mjs, bootstrap.sql): each row
// change is queued and announced with pg_notify when its transaction commits. For every subscriber the
// gateway checks, as that subscriber's database role, that the changed row is visible (so row-level
// security decides who receives what, as in the hosted service).
import { WebSocketServer } from "ws";
import { ident } from "./db.mjs";

function parseFilter(text) {
  if (!text) return null;
  const match = /^([^=]+)=(eq|neq|gt|gte|lt|lte|in)\.(.*)$/s.exec(text);
  return match ? { column: match[1], op: match[2], value: match[3] } : null;
}

function passes(filter, row) {
  if (!filter) return true;
  if (!row) return false;
  const actual = row[filter.column];
  if (actual === undefined) return false;
  const text = actual === null ? "null" : String(actual);
  const numeric = typeof actual === "number" ? [actual, Number(filter.value)] : null;
  switch (filter.op) {
    case "eq": return text === filter.value;
    case "neq": return text !== filter.value;
    case "in": return filter.value.replace(/^\(|\)$/g, "").split(",").map((v) => v.trim().replace(/^"|"$/g, "")).includes(text);
    default: {
      const [a, b] = numeric ?? [text, filter.value];
      return { gt: a > b, gte: a >= b, lt: a < b, lte: a <= b }[filter.op];
    }
  }
}

/**
 * @param {{ gw: import("./db.mjs").Gateway, identify: (token: string | null, apikey: string | null) => { ok: boolean, identity?: object, reason?: string }, log?: Function }} options
 */
export async function createRealtime({ gw, identify, log = () => {} }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1_000_000 });
  const clients = new Set();
  const pkCache = new Map();
  let nextId = Math.floor(Math.random() * 1e9);

  async function primaryKey(schema, table) {
    const key = `${schema}.${table}:${gw.catalogVersion}`;
    if (pkCache.has(key)) return pkCache.get(key);
    const rows = await gw.admin(
      `select a.attname::text as name, format_type(a.atttypid, a.atttypmod) as type
       from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
       cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
       join pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
       where n.nspname = $1 and c.relname = $2 and i.indisprimary order by k.ord`,
      [schema, table],
    );
    pkCache.set(key, rows);
    return rows;
  }

  const columnCache = new Map();
  /** The columns of a table the role may read (column privileges, as the hosted Realtime applies them). */
  async function readableColumns(role, schema, table) {
    const key = `${role}:${schema}.${table}:${gw.catalogVersion}`;
    if (columnCache.has(key)) return columnCache.get(key);
    const rows = await gw.admin(
      `select a.attname::text as name from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and a.attnum > 0 and not a.attisdropped
         and has_column_privilege($3, c.oid, a.attnum, 'select')`,
      [schema, table, role],
    );
    const names = new Set(rows.map((r) => r.name));
    columnCache.set(key, names);
    return names;
  }

  const only = (row, names) => (row ? Object.fromEntries(Object.entries(row).filter(([k]) => names.has(k))) : {});

  const frame = (client, joinRef, ref, topic, event, payload) =>
    client.vsn === "2.0.0" ? JSON.stringify([joinRef, ref, topic, event, payload]) : JSON.stringify({ topic, event, payload, ref, join_ref: joinRef });

  function send(client, joinRef, ref, topic, event, payload) {
    if (client.ws.readyState === 1) client.ws.send(frame(client, joinRef, ref, topic, event, payload));
  }

  async function visible(identity, change) {
    if (change.type === "DELETE") return true;
    const keys = await primaryKey(change.schema, change.table);
    if (keys.length === 0) return false;
    try {
      return await gw.run(identity, async (q) => {
        const where = keys.map((k, i) => `${ident(k.name)} = $${i + 1}::text::${k.type}`).join(" and ");
        const params = keys.map((k) => {
          const value = change.record[k.name];
          return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
        });
        const rows = await q(`select 1 as seen from ${ident(change.schema)}.${ident(change.table)} where ${where} limit 1`, params);
        return rows.length > 0;
      });
    } catch {
      return false;
    }
  }

  async function dispatch(change) {
    const cache = new Map();
    for (const client of clients) {
      for (const [topic, channel] of client.channels) {
        const ids = [];
        for (const sub of channel.subs) {
          if (sub.schema !== "*" && sub.schema !== change.schema) continue;
          if (sub.table && sub.table !== "*" && sub.table !== change.table) continue;
          if (sub.event !== "*" && sub.event !== change.type) continue;
          if (!passes(sub.filter, change.type === "DELETE" ? change.old_record : change.record)) continue;
          ids.push(sub.id);
        }
        if (ids.length === 0) continue;
        const who = `${channel.identity.role}:${channel.identity.claims?.sub ?? ""}`;
        if (!cache.has(who)) cache.set(who, await visible(channel.identity, change));
        if (!cache.get(who)) continue;
        const names = await readableColumns(channel.identity.role, change.schema, change.table);
        send(client, null, null, topic, "postgres_changes", {
          ids,
          data: {
            schema: change.schema,
            table: change.table,
            commit_timestamp: change.commit_timestamp,
            type: change.type,
            record: only(change.record, names),
            old_record: only(change.old_record, names),
            columns: [],
            errors: null,
          },
        });
      }
    }
  }

  let queue = Promise.resolve();
  const unlisten = await gw.db.listen("realtime_change", (id) => {
    queue = queue
      .then(async () => {
        const rows = await gw.admin("delete from realtime.change_queue where id = $1 returning payload", [Number(id)]);
        if (rows[0]) await dispatch(rows[0].payload);
      })
      .catch((error) => log(`realtime: ${error.message}`));
  });

  function onMessage(client, text) {
    let joinRef;
    let ref;
    let topic;
    let event;
    let payload;
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) [joinRef, ref, topic, event, payload] = parsed;
      else ({ join_ref: joinRef, ref, topic, event, payload } = parsed);
    } catch {
      return;
    }
    const reply = (status, response = {}) => send(client, joinRef, ref, topic, "phx_reply", { status, response });

    if (event === "heartbeat") return reply("ok");
    if (event === "phx_join") {
      const token = payload?.access_token ?? null;
      const who = identify(token, client.apikey);
      if (!who.ok) return reply("error", { reason: `InvalidJWTToken: ${who.reason}` });
      const requested = payload?.config?.postgres_changes ?? [];
      const subs = requested.map((entry) => {
        nextId += 1;
        return { id: nextId, event: entry.event ?? "*", schema: entry.schema ?? "public", table: entry.table, filter: parseFilter(entry.filter), raw: entry };
      });
      client.channels.set(topic, { joinRef, identity: who.identity, subs });
      reply("ok", { postgres_changes: subs.map((sub) => ({ id: sub.id, ...sub.raw })) });
      if (subs.length > 0) {
        send(client, joinRef, null, topic, "system", { message: "Subscribed to PostgreSQL", status: "ok", extension: "postgres_changes", channel: topic.replace(/^realtime:/, "") });
      }
      return;
    }
    if (event === "access_token") {
      const channel = client.channels.get(topic);
      const who = identify(payload?.access_token ?? null, client.apikey);
      if (channel && who.ok) channel.identity = who.identity;
      return ref ? reply(who.ok ? "ok" : "error", who.ok ? {} : { reason: who.reason }) : undefined;
    }
    if (event === "phx_leave") {
      client.channels.delete(topic);
      reply("ok");
      return send(client, joinRef, ref, topic, "phx_close", {});
    }
    if (ref) reply("ok");
  }

  return {
    handleUpgrade(request, socket, head, { apikey, vsn }) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        const client = { ws, apikey, vsn: vsn === "1.0.0" ? "1.0.0" : "2.0.0", channels: new Map() };
        clients.add(client);
        ws.on("message", (data) => onMessage(client, data.toString("utf8")));
        ws.on("close", () => clients.delete(client));
        ws.on("error", () => clients.delete(client));
      });
    },
    async close() {
      await unlisten();
      for (const client of clients) client.ws.terminate();
      wss.close();
    },
  };
}
