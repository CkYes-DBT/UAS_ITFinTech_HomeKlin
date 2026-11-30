// The ways to pay on the payment step, as plain data that both the server and the browser read (no
// server code in here, so a client component can import it). The charge itself is in ./midtrans.ts.

/** The banks the payment step offers. Mandiri is a bill (biller code and bill key), the others a virtual account. */
export const banks = ["bca", "mandiri", "bni", "bri"] as const;
export type Bank = (typeof banks)[number];

/** What the customer chose on the payment step. A card is a one-time token from Midtrans, never its number. */
export type PaymentChoice =
  | { method: "qris" }
  | { method: "bank"; bank: Bank }
  | { method: "card"; tokenId: string };

/** What the customer needs to pay with the current attempt; kept on the order (orders.payment_details). */
export type PaymentDetails =
  | { method: "qris"; qrUrl: string; expiresAt: string | null }
  | { method: "bank"; bank: Bank; vaNumber?: string; billerCode?: string; billKey?: string; expiresAt: string | null }
  | { method: "card" };

const addresses = /^https:\/\/([a-z0-9-]+\.)+(midtrans\.com|veritrans\.co\.id)\//;

/**
 * The payment details of an order as the database kept them, or null when they are missing or not in the
 * shape this code makes (a column is JSON, so it is checked again before the page shows it).
 */
export function readPaymentDetails(value: unknown): PaymentDetails | null {
  if (typeof value !== "object" || value === null) return null;
  const details = value as Record<string, unknown>;
  const expiresAt = typeof details.expiresAt === "string" && !Number.isNaN(Date.parse(details.expiresAt)) ? details.expiresAt : null;
  if (details.method === "card") return { method: "card" };
  if (details.method === "qris") {
    return typeof details.qrUrl === "string" && isMidtransAddress(details.qrUrl) ? { method: "qris", qrUrl: details.qrUrl, expiresAt } : null;
  }
  if (details.method === "bank" && banks.includes(details.bank as Bank)) {
    const text = (key: string) => (typeof details[key] === "string" && /^\d{3,30}$/.test(details[key]) ? (details[key] as string) : undefined);
    const bank = details.bank as Bank;
    if (bank === "mandiri") {
      const billerCode = text("billerCode");
      const billKey = text("billKey");
      return billerCode && billKey ? { method: "bank", bank, billerCode, billKey, expiresAt } : null;
    }
    const vaNumber = text("vaNumber");
    return vaNumber ? { method: "bank", bank, vaNumber, expiresAt } : null;
  }
  return null;
}

/**
 * The local payment simulator's address (local/payment, a stand-in for the Midtrans Sandbox that runs on
 * this machine), when one is configured: NEXT_PUBLIC_MIDTRANS_URL in the browser and on the server,
 * MIDTRANS_API_URL on the server only. Read on every call so tests and the build see the current env.
 * The literal `process.env.NEXT_PUBLIC_...` is what Next.js puts into the browser bundle.
 */
export function localMidtransBase(): string | null {
  const value = process.env.NEXT_PUBLIC_MIDTRANS_URL?.trim();
  return value ? value.replace(/\/+$/, "") : null;
}

function localOrigins(): string[] {
  const origins: string[] = [];
  for (const value of [process.env.NEXT_PUBLIC_MIDTRANS_URL, process.env.MIDTRANS_API_URL]) {
    try {
      const url = new URL(value?.trim() ?? "");
      if (url.protocol === "http:" || url.protocol === "https:") origins.push(url.origin);
    } catch {
      // Not set, or not an address: no local simulator from this variable.
    }
  }
  return origins;
}

const simulator = "https://simulator.sandbox.midtrans.com";
const bankSimulatorPages: Record<Bank, string> = {
  bca: "/bca/va/index",
  mandiri: "/openapi/va/index?bank=mandiri",
  bni: "/bni/va/index",
  bri: "/openapi/va/index",
};

/**
 * The simulator page for the way the customer is paying, so the link opens the right form at once (the
 * local simulator's pages come with the number filled in). A card has none: it is checked on the 3DS page.
 * Source: https://docs.midtrans.com/docs/testing-payment-on-sandbox
 */
export function simulatorAddress(details: Exclude<PaymentDetails, { method: "card" }>): string {
  const local = localMidtransBase();
  if (local) {
    if (details.method === "qris") {
      const id = /\/v2\/qris\/([^/]+)\/qr-code/.exec(details.qrUrl)?.[1] ?? "";
      return `${local}/simulator/qris?id=${encodeURIComponent(id)}`;
    }
    if (details.bank === "mandiri") {
      return `${local}/simulator/mandiri?biller=${encodeURIComponent(details.billerCode ?? "")}&key=${encodeURIComponent(details.billKey ?? "")}`;
    }
    return `${local}/simulator/va?bank=${details.bank}&number=${encodeURIComponent(details.vaNumber ?? "")}`;
  }
  return `${simulator}${details.method === "qris" ? "/v2/qris/index" : bankSimulatorPages[details.bank]}`;
}

/**
 * Midtrans' address rule, shared with the charge: only Midtrans' own pages, or exactly the configured
 * local simulator's origin, are ever shown or opened.
 */
export function isMidtransAddress(value: string): boolean {
  if (addresses.test(value)) return true;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && localOrigins().includes(url.origin) && value.startsWith(`${url.origin}/`);
  } catch {
    return false;
  }
}
