// A Midtrans Sandbox-compatible payment simulator for running HomeKlin without internet. Plain Node, no
// dependencies. It speaks the part of the Core API the app uses (charge for QRIS, bank transfer virtual
// accounts, Mandiri bill and cards; cancel; status), serves the simulator pages where a customer "pays"
// (Bayar / Tolak / Kedaluwarsa), the QR image, the card script (MidtransNew3ds) and the 3-D Secure page,
// and sends Midtrans-style signed notifications (SHA-512 of order_id + status_code + gross_amount +
// server key) to the shop's notification URL, retrying on failure.
// Run by the launcher: startPaymentSimulator({ port, serverKey, clientKey, notifyUrl, dataDir }).
// Standalone: `node local/payment/server.mjs` with MIDTRANS_SIM_PORT, MIDTRANS_SERVER_KEY,
// MIDTRANS_CLIENT_KEY, MIDTRANS_NOTIFY_URL, MIDTRANS_SIM_DATA, MIDTRANS_APP_ORIGIN.
// Cross-site rules: CORS and framing only for the app's own origin (default http://localhost:3000), every
// page value HTML-escaped, bodies size-limited. A card number is only ever seen by POST /v2/token: it is
// checked (Luhn, expiry) and swapped for a one-time token that remembers only the last four digits.

import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cardScript, indexPage, page, payPage, resultPage, threeDsPage } from "./pages.mjs";
import { qrSvg } from "./qr.mjs";

const JSON_LIMIT = 64 * 1024;
const FORM_LIMIT = 8 * 1024;
const TOKEN_TTL_MS = 15 * 60 * 1000;
const MERCHANT_ID = "G000000000";
export const SUCCESS_CARD = "4811111111111114";
export const DENIED_CARD = "4911111111111113";
const THREE_DS_PASSWORD = "112233";
const BANKS = { bca: "80777", bni: "9881", bri: "26215", permata: "8528", cimb: "7017" };

const sha = (text) => createHash("sha512").update(text).digest("hex");
const digits = (n) => Array.from(randomBytes(n), (b) => b % 10).join("");
const wib = (ms) => new Date(ms + 7 * 3600_000).toISOString().slice(0, 19).replace("T", " ");

export function luhn(number) {
  let sum = 0;
  for (let i = 0; i < number.length; i++) {
    let d = Number(number[number.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return number.length > 0 && sum % 10 === 0;
}

function crc16(text) {
  let crc = 0xffff;
  for (const byte of Buffer.from(text)) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

/** A QRIS-style (EMV merchant-presented) payload for the charge. */
function qrisPayload(charge) {
  const tlv = (tag, value) => `${tag}${String(value.length).padStart(2, "0")}${value}`;
  const body =
    tlv("00", "01") + tlv("01", "12") +
    tlv("26", tlv("00", "ID.CO.QRIS.WWW") + tlv("01", "ID2026113000001") + tlv("02", "HOMEKLIN-SIMULATOR")) +
    tlv("52", "5499") + tlv("53", "360") + tlv("54", String(charge.gross_amount)) + tlv("58", "ID") +
    tlv("59", "HOMEKLIN SIMULATOR") + tlv("60", "JAKARTA") + tlv("62", tlv("01", charge.transaction_id.replace(/-/g, "").slice(0, 25))) + "6304";
  return body + crc16(body);
}

const statusCodes = { pending: "201", settlement: "200", capture: "200", deny: "202", cancel: "200", expire: "407" };

/**
 * @param {{
 *   port?: number, host?: string, serverKey: string, clientKey: string, notifyUrl?: string, dataDir?: string,
 *   appOrigin?: string, publicUrl?: string, retryDelaysMs?: number[], sweepMs?: number, log?: (line: string) => void
 * }} options
 */
export async function startPaymentSimulator({
  port = 54330,
  host = "127.0.0.1",
  serverKey,
  clientKey,
  notifyUrl,
  dataDir,
  appOrigin = "http://localhost:3000",
  publicUrl,
  retryDelaysMs = [1000, 5000, 15_000, 60_000, 300_000],
  sweepMs = 10_000,
  log = () => {},
}) {
  if (!serverKey || !clientKey) throw new Error("startPaymentSimulator needs serverKey and clientKey");
  const file = dataDir ? path.join(dataDir, "charges.json") : null;
  if (dataDir) mkdirSync(dataDir, { recursive: true });

  /** @type {Map<string, any>} by transaction id */
  const charges = new Map();
  if (file && existsSync(file)) {
    try {
      for (const c of JSON.parse(readFileSync(file, "utf8")).charges ?? []) charges.set(c.transaction_id, c);
    } catch {
      log("charges.json could not be read; starting empty");
    }
  }
  const save = () => {
    if (!file) return;
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ charges: [...charges.values()] }, null, 1));
    renameSync(tmp, file);
  };
  /** One-time card tokens: only the last four digits and whether the card is the declined test card. */
  const tokens = new Map();
  const timers = new Set();
  let base = publicUrl?.replace(/\/+$/, "") ?? "";

  const findByOrder = (id) => [...charges.values()].find((c) => c.order_id === id) ?? charges.get(id);

  // ---------- notifications ----------
  function notificationBody(c) {
    const code = statusCodes[c.transaction_status] ?? "200";
    const grossAmount = `${c.gross_amount}.00`;
    return {
      transaction_time: c.transaction_time,
      transaction_status: c.transaction_status,
      transaction_id: c.transaction_id,
      status_message: "midtrans payment notification",
      status_code: code,
      signature_key: sha(c.order_id + code + grossAmount + serverKey),
      payment_type: c.payment_type,
      order_id: c.order_id,
      merchant_id: MERCHANT_ID,
      gross_amount: grossAmount,
      fraud_status: c.fraud_status,
      currency: "IDR",
      ...(c.settlement_time ? { settlement_time: c.settlement_time } : {}),
      expiry_time: c.expiry_time,
      ...(c.va_number ? { va_numbers: [{ bank: c.bank, va_number: c.va_number }] } : {}),
      ...(c.bill_key ? { biller_code: c.biller_code, bill_key: c.bill_key } : {}),
      ...(c.masked_card ? { masked_card: c.masked_card } : {}),
    };
  }

  async function deliver(c, status, attempt = 0) {
    let http_status = 0;
    if (!notifyUrl) return;
    try {
      const res = await fetch(notifyUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "HomeKlin-Midtrans-Simulator" },
        body: JSON.stringify(notificationBody(c)),
        signal: AbortSignal.timeout(8000),
      });
      http_status = res.status;
    } catch {
      http_status = 0;
    }
    c.notifications = [...(c.notifications ?? []).slice(-19), { status, attempt, http: http_status, at: new Date().toISOString() }];
    const ok = http_status >= 200 && http_status < 300;
    if (ok) c.notified_status = status;
    save();
    log(`notification ${c.order_id} ${status} -> ${http_status || "no answer"} (attempt ${attempt + 1})`);
    if (!ok && attempt < retryDelaysMs.length && c.transaction_status === status) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        void deliver(c, status, attempt + 1);
      }, retryDelaysMs[attempt]);
      timer.unref?.();
      timers.add(timer);
    }
  }

  /** Moves a waiting charge to its final status and tells the shop. False when it was no longer waiting. */
  function finish(c, status, extra = {}) {
    if (c.transaction_status !== "pending") return false;
    c.transaction_status = status;
    Object.assign(c, extra);
    if (status === "settlement" || status === "capture") c.settlement_time = wib(Date.now());
    save();
    void deliver(c, status);
    return true;
  }

  function sweep() {
    const now = Date.now();
    for (const c of charges.values()) if (c.transaction_status === "pending" && Date.parse(c.expires_at) <= now) finish(c, "expire");
  }
  const sweeper = setInterval(sweep, sweepMs);
  sweeper.unref?.();

  // ---------- helpers ----------
  const securityHeaders = (res, extra = {}) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    // "same-origin", not "no-referrer": with no-referrer Chrome sends "Origin: null" on the simulator's own form posts.
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-store");
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  };
  const pageHeaders = (nonce) => ({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src ${nonce ? `'nonce-${nonce}'` : "'none'"}; form-action 'self'; base-uri 'none'; frame-ancestors ${appOrigin}`,
  });
  const closeAfter = (res) => {
    res.setHeader("Connection", "close");
    res.once("finish", () => res.req.destroy());
  };
  const sendJson = (res, status, body) => {
    if (status === 413) closeAfter(res);
    securityHeaders(res, { "Content-Type": "application/json; charset=utf-8" });
    res.writeHead(status).end(JSON.stringify(body));
  };
  const sendHtml = (res, status, html, nonce = "") => {
    if (status === 413) closeAfter(res);
    securityHeaders(res, pageHeaders(nonce));
    res.writeHead(status).end(html);
  };
  const jsonError = (res, httpStatus, code, message) => sendJson(res, httpStatus, { status_code: String(code), status_message: message });

  function authorized(req) {
    const header = req.headers.authorization ?? "";
    const expected = `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`;
    const a = createHash("sha256").update(header).digest();
    const b = createHash("sha256").update(expected).digest();
    return timingSafeEqual(a, b);
  }

  function readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (chunk) => {
        size += chunk.length;
        if (size > limit) {
          if (!chunks.length || chunks[0] !== null) {
            chunks.length = 0;
            chunks.push(null);
            // Answer 413, then drop the connection instead of reading on.
            reject(Object.assign(new Error("too large"), { tooLarge: true }));
          }
        } else if (chunks[0] !== null) chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }
  async function readJson(req, res) {
    try {
      const text = await readBody(req, JSON_LIMIT);
      const value = JSON.parse(text || "{}");
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
      return value;
    } catch (error) {
      if (error?.tooLarge) jsonError(res, 413, 413, "Request body too large");
      else jsonError(res, 400, 400, "Request body must be a JSON object");
      return null;
    }
  }
  async function readForm(req, res) {
    try {
      return Object.fromEntries(new URLSearchParams(await readBody(req, FORM_LIMIT)));
    } catch (error) {
      sendHtml(res, error?.tooLarge ? 413 : 400, page("Permintaan salah", "<h1>Permintaan tidak sah</h1>"));
      return null;
    }
  }
  /** A form post must come from this simulator's own pages. */
  const sameOrigin = (req) => {
    // Browsers say where a request came from; trust that first (a forged cross-site post says "cross-site").
    const site = req.headers["sec-fetch-site"];
    if (site) return site === "same-origin" || site === "none";
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  };

  function chargeResponse(c, extra = {}) {
    const code = statusCodes[c.transaction_status] ?? "200";
    return {
      status_code: code,
      status_message: code === "202" ? "Denied by Bank" : "Success, transaction is found",
      transaction_id: c.transaction_id,
      order_id: c.order_id,
      merchant_id: MERCHANT_ID,
      gross_amount: `${c.gross_amount}.00`,
      currency: "IDR",
      payment_type: c.payment_type,
      transaction_time: c.transaction_time,
      transaction_status: c.transaction_status,
      fraud_status: c.fraud_status,
      expiry_time: c.expiry_time,
      ...(c.va_number ? { va_numbers: [{ bank: c.bank, va_number: c.va_number }] } : {}),
      ...(c.bill_key ? { biller_code: c.biller_code, bill_key: c.bill_key } : {}),
      ...(c.masked_card ? { masked_card: c.masked_card } : {}),
      ...extra,
    };
  }

  // ---------- Core API ----------
  async function handleCharge(req, res) {
    const body = await readJson(req, res);
    if (!body) return;
    const orderId = body.transaction_details?.order_id;
    const amount = body.transaction_details?.gross_amount;
    if (typeof orderId !== "string" || !/^[\w\-.~]{1,50}$/.test(orderId) || !Number.isSafeInteger(amount) || amount < 1 || amount > 1e10) {
      return jsonError(res, 400, 400, "transaction_details.order_id and gross_amount are required");
    }
    if (Array.isArray(body.item_details)) {
      const sum = body.item_details.reduce((total, item) => total + Number(item?.price) * Number(item?.quantity), 0);
      if (sum !== amount) return jsonError(res, 400, 400, "transaction_details.gross_amount is not equal to the sum of item_details");
    }
    if ([...charges.values()].some((c) => c.order_id === orderId)) return jsonError(res, 200, 406, "Order ID already used");

    const expiry = body.custom_expiry ?? {};
    const factor = { minute: 60_000, hour: 3_600_000, day: 86_400_000 }[expiry.unit] ?? 60_000;
    const lifetime = Math.min(Math.max(Number(expiry.expiry_duration) || 1440, 1), 7 * 1440) * factor;
    const now = Date.now();
    const charge = {
      transaction_id: randomUUID(),
      order_id: orderId,
      payment_type: body.payment_type,
      gross_amount: amount,
      transaction_status: "pending",
      fraud_status: "accept",
      transaction_time: wib(now),
      expiry_time: wib(now + lifetime),
      expires_at: new Date(now + lifetime).toISOString(),
      customer_email: typeof body.customer_details?.email === "string" ? body.customer_details.email.slice(0, 100) : undefined,
    };

    switch (body.payment_type) {
      case "bank_transfer": {
        const bank = body.bank_transfer?.bank;
        if (typeof bank !== "string" || !Object.hasOwn(BANKS, bank)) return jsonError(res, 200, 400, "Bank is not supported");
        charge.bank = bank;
        charge.va_number = `${BANKS[bank]}${digits(11)}`.slice(0, 15);
        break;
      }
      case "echannel":
        charge.biller_code = "70012";
        charge.bill_key = digits(10);
        break;
      case "qris":
        charge.acquirer = "gopay";
        break;
      case "credit_card": {
        const token = tokens.get(String(body.credit_card?.token_id ?? ""));
        if (!token || token.expires < now) return jsonError(res, 200, 400, "Token id is missing, invalid, or timed out");
        tokens.delete(body.credit_card.token_id); // one time only
        charge.masked_card = `xxxxxx-${token.last4}`;
        charge.card_denied = token.deny;
        break;
      }
      default:
        return jsonError(res, 200, 402, "Payment channel is not activated");
    }
    charges.set(charge.transaction_id, charge);

    if (charge.payment_type === "credit_card") {
      if (charge.card_denied) {
        charge.fraud_status = "deny";
        save();
        finish(charge, "deny", { fraud_status: "deny" });
        return sendJson(res, 200, chargeResponse(charge));
      }
      if (body.credit_card?.authentication === true) {
        save();
        return sendJson(res, 200, chargeResponse(charge, { redirect_url: `${base}/v2/3ds/${charge.transaction_id}` }));
      }
      save();
      finish(charge, "capture");
      return sendJson(res, 200, chargeResponse(charge));
    }

    if (charge.payment_type === "qris") {
      charge.qr_string = qrisPayload(charge);
      save();
      const qrUrl = `${base}/v2/qris/${charge.transaction_id}/qr-code`;
      return sendJson(res, 200, chargeResponse(charge, {
        qr_string: charge.qr_string,
        acquirer: "gopay",
        actions: [
          { name: "generate-qr-code", method: "GET", url: qrUrl },
          { name: "get-status", method: "GET", url: `${base}/v2/${charge.transaction_id}/status` },
          { name: "cancel", method: "POST", url: `${base}/v2/${charge.transaction_id}/cancel` },
        ],
      }));
    }
    save();
    return sendJson(res, 200, chargeResponse(charge));
  }

  function handleToken(req, res, body) {
    if (body.client_key !== clientKey) return jsonError(res, 401, 401, "Access denied: check the client key");
    const number = String(body.card_number ?? "").replace(/\D/g, "");
    const month = Number(body.card_exp_month);
    const year = Number(body.card_exp_year);
    const cvv = String(body.card_cvv ?? "");
    const now = new Date();
    const expired = year < now.getUTCFullYear() || (year === now.getUTCFullYear() && month < now.getUTCMonth() + 1);
    if (number.length < 12 || number.length > 19 || !luhn(number)) return jsonError(res, 200, 400, "Card number is invalid");
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year > 2100 || expired) return jsonError(res, 200, 400, "Card expiry is invalid");
    if (!/^\d{3,4}$/.test(cvv)) return jsonError(res, 200, 400, "Card CVV is invalid");
    const token = `tok-${randomBytes(12).toString("hex")}`;
    if (tokens.size > 1000) for (const [key, value] of tokens) if (value.expires < Date.now()) tokens.delete(key);
    // Only the last four digits and the outcome are kept: the number, expiry and CVV are dropped here.
    tokens.set(token, { last4: number.slice(-4), deny: number === DENIED_CARD, expires: Date.now() + TOKEN_TTL_MS });
    return sendJson(res, 200, { status_code: "200", status_message: "Credit card token is created as Token ID", token_id: token, hash: `xxxxxx-${number.slice(-4)}` });
  }

  function handleCancel(c, res) {
    if (!c) return jsonError(res, 404, 404, "Transaction doesn't exist.");
    if (c.transaction_status === "cancel") return sendJson(res, 200, chargeResponse(c, { status_code: "200", status_message: "Success, transaction is canceled" }));
    if (!finish(c, "cancel")) return jsonError(res, 200, 412, "Transaction status cannot be updated.");
    return sendJson(res, 200, chargeResponse(c, { status_code: "200", status_message: "Success, transaction is canceled" }));
  }

  // ---------- simulator pages ----------
  function lookup(kind, { bank, number, biller }) {
    for (const c of charges.values()) {
      if (kind === "qris" && c.payment_type === "qris" && (c.transaction_id === number || c.transaction_id === number?.trim())) return c;
      if (kind === "mandiri" && c.payment_type === "echannel" && c.bill_key === number && (!biller || c.biller_code === biller)) return c;
      if (kind === "va" && c.payment_type === "bank_transfer" && c.va_number === number && (!bank || c.bank === bank)) return c;
    }
    return null;
  }
  const kindOf = (value) => (["va", "mandiri", "qris"].includes(value) ? value : "va");

  async function handleAction(req, res) {
    if (!sameOrigin(req)) return sendHtml(res, 403, page("Ditolak", "<h1>Permintaan ditolak</h1>"));
    const form = await readForm(req, res);
    if (!form) return;
    const kind = kindOf(form.kind);
    const charge = lookup(kind, { bank: form.bank, number: (form.number ?? "").trim(), biller: form.biller });
    const input = { kind, bank: form.bank, number: form.number, biller: form.biller };
    if (!charge) return sendHtml(res, 200, payPage({ ...input, charge: null }));
    if (charge.transaction_status !== "pending") {
      return sendHtml(res, 200, resultPage({ ok: false, title: "Tagihan sudah selesai", message: `Status tagihan ini: ${charge.transaction_status}.`, charge }));
    }
    if (form.action === "pay") {
      finish(charge, "settlement");
      return sendHtml(res, 200, resultPage({ ok: true, title: "Pembayaran berhasil", message: "Pembayaran diterima.", charge }));
    }
    if (form.action === "deny") {
      finish(charge, "deny");
      return sendHtml(res, 200, resultPage({ ok: false, title: "Pembayaran ditolak", message: "Pembayaran ditolak.", charge }));
    }
    if (form.action === "expire") {
      finish(charge, "expire");
      return sendHtml(res, 200, resultPage({ ok: false, title: "Tagihan kedaluwarsa", message: "Tagihan dinyatakan kedaluwarsa.", charge }));
    }
    return sendHtml(res, 400, page("Permintaan salah", "<h1>Aksi tidak dikenal</h1>"));
  }

  async function handleThreeDs(req, res, id) {
    const charge = charges.get(id);
    const nonce = randomBytes(12).toString("base64url");
    if (!charge || charge.payment_type !== "credit_card") return sendHtml(res, 404, page("Tidak ditemukan", "<h1>Transaksi tidak ditemukan</h1>"));
    if (req.method === "GET") {
      return sendHtml(res, 200, charge.transaction_status === "pending" ? threeDsPage(charge) : threeDsPage(charge, { nonce, appOrigin, result: charge.transaction_status === "capture" ? "success" : "failure" }), nonce);
    }
    if (!sameOrigin(req)) return sendHtml(res, 403, page("Ditolak", "<h1>Permintaan ditolak</h1>"));
    const form = await readForm(req, res);
    if (!form) return;
    if (charge.transaction_status !== "pending") {
      return sendHtml(res, 200, threeDsPage(charge, { nonce, appOrigin, result: charge.transaction_status === "capture" ? "success" : "failure" }), nonce);
    }
    if (form.action === "ok" && form.otp !== THREE_DS_PASSWORD) {
      return sendHtml(res, 200, threeDsPage(charge, { notice: "Kata sandi salah." }));
    }
    const success = form.action === "ok";
    if (success) finish(charge, "capture");
    else finish(charge, "deny", { fraud_status: "deny" });
    return sendHtml(res, 200, threeDsPage(charge, { nonce, appOrigin, result: success ? "success" : "failure" }), nonce);
  }

  // ---------- router ----------
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://simulator");
      const parts = url.pathname.split("/").filter(Boolean);
      const origin = req.headers.origin;
      const allowedOrigin = origin === appOrigin;
      if (allowedOrigin) {
        res.setHeader("Access-Control-Allow-Origin", appOrigin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
        res.setHeader("Access-Control-Max-Age", "600");
      }
      if (req.method === "OPTIONS") {
        res.writeHead(allowedOrigin ? 204 : 403).end();
        return;
      }
      const method = req.method;

      if (url.pathname === "/health") return sendJson(res, 200, { status: "ok", service: "payment-simulator" });
      if (url.pathname === "/simulator" && method === "GET") return sendHtml(res, 200, indexPage([...charges.values()]));

      if (parts[0] === "simulator" && method === "GET" && ["va", "mandiri", "qris"].includes(parts[1] ?? "")) {
        const kind = parts[1];
        const input = { kind, bank: url.searchParams.get("bank") ?? "", number: url.searchParams.get(kind === "qris" ? "id" : kind === "mandiri" ? "key" : "number") ?? "", biller: url.searchParams.get("biller") ?? "" };
        return sendHtml(res, 200, payPage({ ...input, charge: lookup(kind, input) }));
      }
      if (url.pathname === "/simulator/action" && method === "POST") return await handleAction(req, res);

      if (parts[0] !== "v2") return jsonError(res, 404, 404, "Not found");

      // Public resources.
      if (parts[1] === "assets" && url.pathname === "/v2/assets/js/midtrans-new-3ds.min.js" && method === "GET") {
        securityHeaders(res, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
        return void res.writeHead(200).end(cardScript);
      }
      if (parts[1] === "qris" && parts[3] === "qr-code" && method === "GET") {
        const c = charges.get(parts[2]);
        if (!c?.qr_string) return jsonError(res, 404, 404, "Transaction doesn't exist.");
        securityHeaders(res, { "Content-Type": "image/svg+xml", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "Cross-Origin-Resource-Policy": "cross-origin" });
        return void res.writeHead(200).end(qrSvg(c.qr_string));
      }
      if (parts[1] === "3ds" && parts.length === 3 && (method === "GET" || method === "POST")) return await handleThreeDs(req, res, parts[2]);
      if (parts[1] === "token" && parts.length === 2 && method === "POST") {
        if (origin && !allowedOrigin) return jsonError(res, 403, 403, "Origin is not allowed");
        const body = await readJson(req, res);
        return body ? handleToken(req, res, body) : undefined;
      }

      // Core API with the server key.
      if (!authorized(req)) return jsonError(res, 401, 401, "Access denied due to unauthorized transaction, please check client or server key");
      if (parts[1] === "charge" && parts.length === 2 && method === "POST") return await handleCharge(req, res);
      if (parts.length === 3 && parts[2] === "status" && method === "GET") {
        const c = findByOrder(decodeURIComponent(parts[1]));
        return c ? sendJson(res, 200, chargeResponse(c)) : jsonError(res, 404, 404, "Transaction doesn't exist.");
      }
      if (parts.length === 3 && parts[2] === "cancel" && method === "POST") return handleCancel(findByOrder(decodeURIComponent(parts[1])), res);
      return jsonError(res, 404, 404, "Not found");
    } catch (error) {
      log(`error: ${error?.message ?? error}`);
      if (!res.headersSent) jsonError(res, 500, 500, "Internal error");
      else res.end();
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const actual = server.address().port;
  if (!base) base = `http://${host}:${actual}`;

  // Tell the shop about final statuses that were not delivered before a restart.
  for (const c of charges.values()) if (c.transaction_status !== "pending" && c.notified_status !== c.transaction_status) void deliver(c, c.transaction_status);

  return {
    port: actual,
    url: base,
    /** Charges as stored, for tests and the demo. */
    charges: () => [...charges.values()],
    close: () =>
      new Promise((resolve) => {
        clearInterval(sweeper);
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

// Standalone: node local/payment/server.mjs
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const simulator = await startPaymentSimulator({
    port: Number(env.MIDTRANS_SIM_PORT ?? 54330),
    serverKey: env.MIDTRANS_SERVER_KEY,
    clientKey: env.MIDTRANS_CLIENT_KEY ?? "local-client",
    notifyUrl: env.MIDTRANS_NOTIFY_URL ?? "http://localhost:3000/api/payments/midtrans",
    dataDir: env.MIDTRANS_SIM_DATA ?? path.join(process.cwd(), ".local", "payment"),
    appOrigin: env.MIDTRANS_APP_ORIGIN ?? "http://localhost:3000",
    log: (line) => console.log(`[payment-sim] ${line}`),
  });
  console.log(`[payment-sim] listening on ${simulator.url}`);
  const stop = () => void simulator.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
