// The local mailbox: everything the system "emails" (sign-in codes from the auth service, order
// confirmations arriving over SMTP) is stored in local_mail.messages and shown at /inbox. Nothing
// leaves the machine. Also a tiny SMTP sink for the app's nodemailer (plain SMTP, no TLS).
import { createServer } from "node:net";

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);

export function createInbox(gw) {
  async function store({ kind = "other", to, from = null, subject = "", text = "", html = null, code = null }, run = (sql, params) => gw.admin(sql, params)) {
    const rows = await run(
      "insert into local_mail.messages (kind, to_addr, from_addr, subject, body_text, body_html, code) values ($1, $2, $3, $4, $5, $6, $7) returning id",
      [kind, String(to).toLowerCase(), from, subject, text, html, code],
    );
    return rows[0].id;
  }

  async function list({ to, limit = 100 } = {}) {
    const capped = Math.min(500, Math.max(1, Number(limit) || 100));
    const rows = to
      ? await gw.admin("select * from local_mail.messages where lower(to_addr) = lower($1) order by id desc limit $2", [to, capped])
      : await gw.admin("select * from local_mail.messages order by id desc limit $1", [capped]);
    return rows.map((row) => ({
      id: Number(row.id),
      created_at: row.created_at,
      kind: row.kind,
      to: row.to_addr,
      from: row.from_addr,
      subject: row.subject,
      code: row.code,
      text: row.body_text,
      html: row.body_html,
    }));
  }

  function page(messages, to) {
    const cards = messages
      .map((m) => {
        const body = m.html
          ? `<iframe sandbox="" referrerpolicy="no-referrer" srcdoc="${escapeHtml(m.html)}" title="${escapeHtml(m.subject)}"></iframe>`
          : `<pre>${escapeHtml(m.text)}</pre>`;
        return `<article>
  <header><strong>${escapeHtml(m.subject) || "(tanpa subjek)"}</strong>
    <span>untuk <a href="/inbox?to=${encodeURIComponent(m.to)}">${escapeHtml(m.to)}</a> &middot; ${escapeHtml(new Date(m.created_at).toLocaleString("id-ID"))} &middot; ${escapeHtml(m.kind)}</span></header>
  ${m.code ? `<p class="code" aria-label="kode">${escapeHtml(m.code)}</p>` : ""}
  ${body}
</article>`;
      })
      .join("\n");
    return `<!doctype html>
<html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kotak surat lokal HomeKlin</title>
<style>
  :root { color-scheme: light dark; --bg:#f6f7f9; --fg:#1b1f24; --card:#fff; --line:#d8dde3; --mute:#5b6570; --accent:#0b6b5c; }
  @media (prefers-color-scheme: dark) { :root { --bg:#14181c; --fg:#e8ecef; --card:#1c2228; --line:#2d353d; --mute:#9aa6b1; --accent:#5fd0bb; } }
  body { margin:0; font:15px/1.5 system-ui, sans-serif; background:var(--bg); color:var(--fg); }
  main { max-width: 760px; margin: 0 auto; padding: 16px; }
  h1 { font-size: 1.25rem; margin: .5rem 0; }
  p.note, header span { color: var(--mute); font-size: .85rem; }
  article { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; margin:12px 0; }
  article header { display:flex; flex-direction:column; gap:2px; margin-bottom:6px; }
  a { color: var(--accent); }
  .code { font: 700 1.6rem/1.2 ui-monospace, Consolas, monospace; letter-spacing:.2em; margin:.4rem 0; color: var(--accent); }
  pre { white-space:pre-wrap; word-break:break-word; margin:0; font: inherit; }
  iframe { width:100%; height:340px; border:1px solid var(--line); border-radius:6px; background:#fff; }
  form { display:flex; gap:8px; margin:8px 0; flex-wrap:wrap; }
  input { flex:1; min-width:200px; padding:8px; border:1px solid var(--line); border-radius:6px; background:var(--card); color:var(--fg); }
  button { padding:8px 14px; border:0; border-radius:6px; background:var(--accent); color:#fff; font-weight:600; }
</style></head><body><main>
<h1>Kotak surat lokal HomeKlin</h1>
<p class="note">Surat dari komputer ini saja: kode masuk dan konfirmasi pesanan. Halaman ini menyegarkan diri tiap 5 detik. JSON: <a href="/inbox.json${to ? `?to=${encodeURIComponent(to)}` : ""}">/inbox.json</a></p>
<form method="get" action="/inbox"><input type="search" name="to" value="${escapeHtml(to ?? "")}" placeholder="Saring menurut alamat penerima" aria-label="Penerima"><button type="submit">Tampilkan</button></form>
${cards || "<p>Belum ada surat.</p>"}
</main><script>setTimeout(function () { location.reload(); }, 5000);</script></body></html>`;
  }

  /** Routes /inbox and /inbox.json; returns null for other paths. */
  async function handle({ path, searchParams }) {
    if (path === "/inbox.json") {
      const messages = await list({ to: searchParams.get("to"), limit: searchParams.get("limit") });
      return { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body: JSON.stringify(messages) };
    }
    if (path === "/inbox" || path === "/inbox/") {
      const to = searchParams.get("to");
      const messages = await list({ to, limit: 100 });
      return {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-src 'self' about:",
        },
        body: page(messages, to),
      };
    }
    return null;
  }

  return { store, list, handle };
}

// ------------------------------------------------------------------ MIME

function decodeWords(value) {
  return String(value ?? "").replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_, charset, enc, data) => {
    try {
      const bytes = enc.toLowerCase() === "b" ? Buffer.from(data, "base64") : Buffer.from(data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (__, h) => String.fromCharCode(parseInt(h, 16))), "latin1");
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return data;
    }
  });
}

function parseHeaders(block) {
  const headers = {};
  for (const line of block.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] ??= line.slice(at + 1).trim();
  }
  return headers;
}

function decodeBody(text, encoding, charset) {
  let bytes;
  const mode = String(encoding ?? "").toLowerCase();
  if (mode === "base64") bytes = Buffer.from(text.replace(/\s+/g, ""), "base64");
  else if (mode === "quoted-printable") {
    const joined = text.replace(/=\r?\n/g, "");
    bytes = Buffer.from(joined.replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), "latin1");
  } else bytes = Buffer.from(text, "latin1");
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

/** Parses a raw (latin1) message into { headers, text, html }. */
export function parseMime(raw) {
  const split = raw.search(/\r?\n\r?\n/);
  const headBlock = split < 0 ? raw : raw.slice(0, split);
  const bodyText = split < 0 ? "" : raw.slice(split).replace(/^\r?\n\r?\n/, "");
  const headers = parseHeaders(headBlock);
  const out = { headers, text: null, html: null };
  const type = headers["content-type"] ?? "text/plain";
  const mime = type.split(";")[0].trim().toLowerCase();
  const charset = /charset="?([^";\s]+)"?/i.exec(type)?.[1];
  if (mime.startsWith("multipart/")) {
    const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
    if (boundary) {
      for (const part of bodyText.split(`--${boundary}`).slice(1)) {
        if (part.startsWith("--")) break;
        const inner = parseMime(part.replace(/^\r?\n/, ""));
        out.text ??= inner.text;
        out.html ??= inner.html;
      }
    }
  } else if (mime === "text/html") out.html = decodeBody(bodyText, headers["content-transfer-encoding"], charset);
  else if (mime === "text/plain") out.text = decodeBody(bodyText, headers["content-transfer-encoding"], charset);
  return out;
}

// ------------------------------------------------------------------ SMTP sink

/** Accepts any login and stores each message in the mailbox. Binds to 127.0.0.1 only. */
export function startSmtpSink({ inbox, host = "127.0.0.1", port = 54325, log = () => {} }) {
  const server = createServer((socket) => {
    socket.setEncoding("latin1");
    let buffer = "";
    let mode = "command"; // command | data | auth-user | auth-pass | auth-plain
    let from = null;
    let recipients = [];
    let data = "";
    const send = (line) => socket.write(`${line}\r\n`);
    send("220 homeklin-local ESMTP ready");

    async function finish() {
      const message = parseMime(data);
      const to = recipients.length ? recipients : [String(message.headers.to ?? "")];
      const subject = decodeWords(message.headers.subject ?? "");
      for (const address of to) {
        const clean = (/<([^>]+)>/.exec(address)?.[1] ?? address).trim();
        if (!clean) continue;
        await inbox.store({ kind: "smtp", to: clean, from: decodeWords(message.headers.from ?? from ?? ""), subject, text: message.text ?? "", html: message.html });
      }
      log(`mail stored for ${to.join(", ")}`);
    }

    async function line(text) {
      if (mode === "data") {
        if (text === ".") {
          mode = "command";
          try {
            await finish();
            send("250 2.0.0 Stored in the local inbox");
          } catch (error) {
            send(`451 4.3.0 ${String(error.message).slice(0, 80)}`);
          }
          data = "";
          recipients = [];
          return;
        }
        if (data.length < 10_000_000) data += `${text.startsWith("..") ? text.slice(1) : text}\r\n`;
        return;
      }
      if (mode === "auth-user") {
        mode = "auth-pass";
        return send("334 UGFzc3dvcmQ6");
      }
      if (mode === "auth-pass" || mode === "auth-plain") {
        mode = "command";
        return send("235 2.7.0 Authentication successful");
      }
      const [command, ...rest] = text.split(" ");
      const verb = command.toUpperCase();
      const argument = rest.join(" ");
      if (verb === "EHLO") {
        socket.write("250-homeklin-local\r\n250-AUTH PLAIN LOGIN\r\n250-8BITMIME\r\n250 SIZE 10000000\r\n");
      } else if (verb === "HELO") send("250 homeklin-local");
      else if (verb === "AUTH") {
        const [method, initial] = argument.split(" ");
        if (method?.toUpperCase() === "PLAIN") {
          if (initial) send("235 2.7.0 Authentication successful");
          else {
            mode = "auth-plain";
            send("334 ");
          }
        } else if (method?.toUpperCase() === "LOGIN") {
          if (initial) {
            mode = "auth-pass";
            send("334 UGFzc3dvcmQ6");
          } else {
            mode = "auth-user";
            send("334 VXNlcm5hbWU6");
          }
        } else send("504 5.5.4 Unrecognized authentication type");
      } else if (verb === "MAIL") {
        from = argument;
        recipients = [];
        send("250 2.1.0 OK");
      } else if (verb === "RCPT") {
        recipients.push(argument.replace(/^TO:/i, "").trim());
        send("250 2.1.5 OK");
      } else if (verb === "DATA") {
        mode = "data";
        send("354 End data with <CR><LF>.<CR><LF>");
      } else if (verb === "RSET") {
        recipients = [];
        data = "";
        send("250 2.0.0 OK");
      } else if (verb === "NOOP") send("250 2.0.0 OK");
      else if (verb === "QUIT") {
        send("221 2.0.0 Bye");
        socket.end();
      } else send("502 5.5.2 Command not implemented");
    }

    let chain = Promise.resolve();
    socket.on("data", (chunk) => {
      buffer += chunk;
      let at;
      while ((at = buffer.indexOf("\r\n")) >= 0) {
        const text = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        chain = chain.then(() => line(text)).catch(() => socket.destroy());
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}
