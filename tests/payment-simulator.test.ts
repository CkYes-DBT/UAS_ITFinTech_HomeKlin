import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { hasValidSignature, parseNotification } from "@/lib/payment/notification";
import { DENIED_CARD, SUCCESS_CARD, luhn, startPaymentSimulator } from "../local/payment/server.mjs";
import { encodeQr } from "../local/payment/qr.mjs";

// The local Midtrans Sandbox stand-in (local/payment): the Core API calls the app makes, the pages where a
// customer pays, the card token (one time, number never kept) and the signed notification.

const serverKey = "local-server-key-for-tests";
const clientKey = "local-client";
const auth = { authorization: `Basic ${Buffer.from(`${serverKey}:`).toString("base64")}`, "content-type": "application/json" };
const appOrigin = "http://localhost:3000";

type Hook = { status: number; bodies: Record<string, string>[] };
let hook: Hook;
let hookServer: http.Server;
let dataDir: string;
let sim: Awaited<ReturnType<typeof startPaymentSimulator>>;
let n = 0;

beforeAll(async () => {
  hook = { status: 200, bodies: [] };
  hookServer = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      hook.bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(hook.status).end("{}");
    });
  });
  await new Promise<void>((resolve) => hookServer.listen(0, "127.0.0.1", resolve));
  dataDir = mkdtempSync(path.join(tmpdir(), "payment-sim-"));
  sim = await startPaymentSimulator({
    port: 0,
    serverKey,
    clientKey,
    notifyUrl: `http://127.0.0.1:${(hookServer.address() as AddressInfo).port}/hook`,
    dataDir,
    retryDelaysMs: [30, 30],
  });
});

afterAll(async () => {
  await sim.close();
  await new Promise((resolve) => hookServer.close(resolve));
  rmSync(dataDir, { recursive: true, force: true });
});

afterEach(() => {
  hook.status = 200;
});

const orderId = () => `0b8f3c1e-1111-4222-8333-${String(++n).padStart(12, "0")}`;
const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(check()).toBe(true);
};
/** The parts of Midtrans' charge answer the tests read. */
type ChargeBody = {
  status_code: string;
  transaction_id: string;
  transaction_status: string;
  gross_amount: string;
  va_numbers: { bank: string; va_number: string }[];
  biller_code: string;
  bill_key: string;
  qr_string: string;
  actions: { name: string; url: string }[];
  redirect_url: string;
  masked_card: string;
};
async function charge(body: Record<string, unknown>, id = orderId(), amount = 85000) {
  const response = await fetch(`${sim.url}/v2/charge`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      transaction_details: { order_id: id, gross_amount: amount },
      item_details: [{ id: "s", price: amount, quantity: 1, name: "Cuci" }],
      ...body,
    }),
  });
  return { id, status: response.status, body: (await response.json()) as ChargeBody };
}
const post = (url: string, form: Record<string, string>) =>
  fetch(`${sim.url}${url}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
async function token(card: string, key = clientKey, extra: Record<string, unknown> = {}) {
  const response = await fetch(`${sim.url}/v2/token`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: appOrigin },
    body: JSON.stringify({ client_key: key, card_number: card, card_exp_month: "12", card_exp_year: "2030", card_cvv: "123", ...extra }),
  });
  return { response, body: (await response.json()) as Record<string, string> };
}
const notificationsFor = (id: string) => hook.bodies.filter((b) => b.order_id === id);

describe("Core API access", () => {
  it("refuses a charge without the server key, or with a wrong one", async () => {
    for (const authorization of [undefined, `Basic ${Buffer.from("other-key:").toString("base64")}`]) {
      const response = await fetch(`${sim.url}/v2/charge`, { method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) }, body: "{}" });
      expect(response.status).toBe(401);
    }
  });

  it("refuses a body that is too large", async () => {
    const response = await fetch(`${sim.url}/v2/charge`, { method: "POST", headers: auth, body: JSON.stringify({ pad: "x".repeat(70_000) }) });
    expect(response.status).toBe(413);
  });

  it("refuses an amount that does not match the items, and a reused order id", async () => {
    const wrong = await charge({ item_details: [{ id: "s", price: 1, quantity: 1, name: "x" }], payment_type: "qris" });
    expect(wrong.body.status_code).toBe("400");
    const first = await charge({ payment_type: "qris" });
    const again = await charge({ payment_type: "qris" }, first.id);
    expect(again.body.status_code).toBe("406");
  });
});

describe("virtual account and signed notification", () => {
  it("charges a BCA virtual account and pays it on the simulator page, with a valid signature", async () => {
    const { id, body } = await charge({ payment_type: "bank_transfer", bank_transfer: { bank: "bca" } });
    expect(body.status_code).toBe("201");
    expect(body.va_numbers[0]).toMatchObject({ bank: "bca" });
    expect(body.va_numbers[0].va_number).toMatch(/^\d{15}$/);
    expect(body.gross_amount).toBe("85000.00");

    const page = await (await fetch(`${sim.url}/simulator/va?bank=bca&number=${body.va_numbers[0].va_number}`)).text();
    expect(page).toContain("Bayar");
    expect(page).toContain("Tolak");
    expect(page).toContain("Kedaluwarsa");
    expect(page).toContain(body.va_numbers[0].va_number);

    const paid = await post("/simulator/action", { kind: "va", bank: "bca", number: body.va_numbers[0].va_number, action: "pay" });
    expect(await paid.text()).toContain("Pembayaran berhasil");
    await waitFor(() => notificationsFor(id).length > 0);
    const received = parseNotification(notificationsFor(id)[0]);
    expect(received).toMatchObject({ orderId: id, statusCode: "200", grossAmount: "85000.00", transactionStatus: "settlement" });
    expect(hasValidSignature(received!, serverKey)).toBe(true);
    expect(hasValidSignature(received!, "another-key")).toBe(false);

    const status = await fetch(`${sim.url}/v2/${id}/status`, { headers: auth });
    expect(((await status.json()) as Record<string, string>).transaction_status).toBe("settlement");
    // A finished bill cannot be paid or denied again.
    const second = await post("/simulator/action", { kind: "va", bank: "bca", number: body.va_numbers[0].va_number, action: "deny" });
    expect(await second.text()).toContain("sudah selesai");
  });

  it("denies and expires from the page, and a Mandiri bill is found by its key", async () => {
    const mandiri = await charge({ payment_type: "echannel", echannel: { bill_info1: "HomeKlin", bill_info2: "Pesanan" } });
    expect(mandiri.body.biller_code).toMatch(/^\d{3,12}$/);
    const denied = await post("/simulator/action", { kind: "mandiri", biller: mandiri.body.biller_code, number: mandiri.body.bill_key, action: "deny" });
    expect(await denied.text()).toContain("ditolak");
    await waitFor(() => notificationsFor(mandiri.id).some((b) => b.transaction_status === "deny"));

    const va = await charge({ payment_type: "bank_transfer", bank_transfer: { bank: "bni" } });
    await post("/simulator/action", { kind: "va", bank: "bni", number: va.body.va_numbers[0].va_number, action: "expire" });
    await waitFor(() => notificationsFor(va.id).some((b) => b.transaction_status === "expire" && b.status_code === "407"));
  });

  it("retries a notification the shop did not accept", async () => {
    hook.status = 500;
    const { id, body } = await charge({ payment_type: "bank_transfer", bank_transfer: { bank: "bri" } });
    await post("/simulator/action", { kind: "va", bank: "bri", number: body.va_numbers[0].va_number, action: "pay" });
    await waitFor(() => notificationsFor(id).length >= 2);
    hook.status = 200;
    const seen = notificationsFor(id).length;
    await waitFor(() => notificationsFor(id).length > seen);
    // Same signed body each time.
    const [a, b] = notificationsFor(id);
    expect(a.signature_key).toBe(b.signature_key);
  });

  it("cancels a waiting charge, but not a paid one", async () => {
    const open = await charge({ payment_type: "qris", qris: { acquirer: "gopay" } });
    const cancel = await fetch(`${sim.url}/v2/${open.id}/cancel`, { method: "POST", headers: auth });
    expect(((await cancel.json()) as Record<string, string>).status_code).toBe("200");
    await waitFor(() => notificationsFor(open.id).some((b) => b.transaction_status === "cancel"));

    const paid = await charge({ payment_type: "bank_transfer", bank_transfer: { bank: "bca" } });
    await post("/simulator/action", { kind: "va", bank: "bca", number: paid.body.va_numbers[0].va_number, action: "pay" });
    const late = await fetch(`${sim.url}/v2/${paid.id}/cancel`, { method: "POST", headers: auth });
    expect(((await late.json()) as Record<string, string>).status_code).toBe("412");
    expect((await fetch(`${sim.url}/v2/${paid.id}/cancel`, { method: "POST" })).status).toBe(401);
  });
});

describe("QRIS", () => {
  it("answers with a QR code address that serves a real QR symbol as SVG", async () => {
    const { id, body } = await charge({ payment_type: "qris", qris: { acquirer: "gopay" } });
    const action = body.actions.find((a) => a.name === "generate-qr-code")!;
    expect(action.url).toBe(`${sim.url}/v2/qris/${body.transaction_id}/qr-code`);
    const image = await fetch(action.url);
    expect(image.headers.get("content-type")).toBe("image/svg+xml");
    const svg = await image.text();
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("<path");
    // The payload is an EMV-style QRIS text ending in its CRC.
    expect(body.qr_string).toMatch(/^000201010212.*5303360.*540585000.*6304[0-9A-F]{4}$/);
    const page = await (await fetch(`${sim.url}/simulator/qris?id=${body.transaction_id}`)).text();
    expect(page).toContain("QRIS");
    expect(id).toBeTruthy();
  });

  it("encodes a QR symbol of the right size with the three finder patterns", () => {
    const { size, modules } = encodeQr("00020101021226abc".repeat(6));
    expect((size - 17) % 4).toBe(0);
    for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
      expect(modules[y][x] && modules[y][x + 6] && modules[y + 6][x] && modules[y + 6][x + 6] && modules[y + 3][x + 3]).toBe(true);
      expect(modules[y + 1][x + 1] || modules[y + 1][x + 5]).toBe(false);
    }
  });
});

describe("card token and 3-D Secure", () => {
  it("uses valid test card numbers", () => {
    expect(luhn(SUCCESS_CARD)).toBe(true);
    expect(luhn(DENIED_CARD)).toBe(true);
    expect(luhn("4811111111111115")).toBe(false);
  });

  it("serves the card script that exposes MidtransNew3ds", async () => {
    const script = await (await fetch(`${sim.url}/v2/assets/js/midtrans-new-3ds.min.js`)).text();
    expect(script).toContain("MidtransNew3ds");
    expect(script).toContain("getCardToken");
    expect(script).toContain("authenticate");
  });

  it("refuses a wrong client key, a bad number and a foreign origin", async () => {
    expect((await token(SUCCESS_CARD, "other")).response.status).toBe(401);
    expect((await token("4811111111111115")).body.status_code).toBe("400");
    expect((await token(SUCCESS_CARD, clientKey, { card_exp_year: "2020" })).body.status_code).toBe("400");
    const foreign = await fetch(`${sim.url}/v2/token`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.example" }, body: "{}" });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("allows CORS only for the app origin", async () => {
    const allowed = await fetch(`${sim.url}/v2/token`, { method: "OPTIONS", headers: { origin: appOrigin, "access-control-request-method": "POST" } });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(appOrigin);
    const other = await fetch(`${sim.url}/v2/token`, { method: "OPTIONS", headers: { origin: "https://evil.example" } });
    expect(other.status).toBe(403);
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("makes a one-time token, charges with 3-D Secure, and never keeps the number", async () => {
    const made = await token(SUCCESS_CARD);
    expect(made.body.status_code).toBe("200");
    expect(made.response.headers.get("access-control-allow-origin")).toBe(appOrigin);
    const tokenId = made.body.token_id;

    const first = await charge({ payment_type: "credit_card", credit_card: { token_id: tokenId, authentication: true } });
    expect(first.body.status_code).toBe("201");
    expect(first.body.redirect_url).toBe(`${sim.url}/v2/3ds/${first.body.transaction_id}`);
    expect(first.body.masked_card).toBe("xxxxxx-1114");

    // The same token cannot be used again.
    const reuse = await charge({ payment_type: "credit_card", credit_card: { token_id: tokenId, authentication: true } });
    expect(reuse.body.status_code).toBe("400");

    // The 3-D Secure page may be framed only by the app, and reports through postMessage to it.
    const challenge = await fetch(first.body.redirect_url);
    expect(challenge.headers.get("content-security-policy")).toContain(`frame-ancestors ${appOrigin}`);
    const wrong = await post(`/v2/3ds/${first.body.transaction_id}`, { action: "ok", otp: "000000" });
    expect(await wrong.text()).toContain("salah");
    const done = await post(`/v2/3ds/${first.body.transaction_id}`, { action: "ok", otp: "112233" });
    const html = await done.text();
    expect(html).toContain("midtrans-sim-3ds");
    expect(html).toContain(`"success"`);
    await waitFor(() => notificationsFor(first.id).some((b) => b.transaction_status === "capture"));
    expect(hasValidSignature(parseNotification(notificationsFor(first.id)[0])!, serverKey)).toBe(true);

    // Neither the number nor the CVV is on disk.
    for (const name of readdirSync(dataDir)) {
      const text = readFileSync(path.join(dataDir, name), "utf8");
      expect(text).not.toContain(SUCCESS_CARD);
      expect(text).not.toContain("\"123\"");
    }
  });

  it("declines the decline test card at the charge and tells the shop", async () => {
    const { body: made } = await token(DENIED_CARD);
    const denied = await charge({ payment_type: "credit_card", credit_card: { token_id: made.token_id, authentication: true } });
    expect(denied.body.status_code).toBe("202");
    expect(denied.body.transaction_status).toBe("deny");
    await waitFor(() => notificationsFor(denied.id).some((b) => b.transaction_status === "deny" && b.status_code === "202"));
  });

  it("fails the card when the customer cancels on the 3-D Secure page", async () => {
    const { body: made } = await token(SUCCESS_CARD);
    const pending = await charge({ payment_type: "credit_card", credit_card: { token_id: made.token_id, authentication: true } });
    const html = await (await post(`/v2/3ds/${pending.body.transaction_id}`, { action: "fail" })).text();
    expect(html).toContain(`"failure"`);
    await waitFor(() => notificationsFor(pending.id).some((b) => b.transaction_status === "deny"));
  });
});

describe("pages", () => {
  it("escapes what is put into a page", async () => {
    const html = await (await fetch(`${sim.url}/simulator/va?bank=bca&number=${encodeURIComponent('"><script>alert(1)</script>')}`)).text();
    expect(html).not.toContain("<script>alert(1)");
    expect(html).toContain("&lt;script&gt;");
  });

  it("refuses a form post from another origin", async () => {
    const response = await fetch(`${sim.url}/simulator/action`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: "kind=va&number=1&action=pay",
    });
    expect(response.status).toBe(403);
  });
});
