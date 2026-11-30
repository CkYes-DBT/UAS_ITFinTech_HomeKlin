import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelCharge, createCharge, PaymentError } from "@/lib/payment/midtrans";
import { isMidtransAddress, readPaymentDetails, simulatorAddress } from "@/lib/payment/methods";

// With the local payment simulator (NEXT_PUBLIC_MIDTRANS_URL, MIDTRANS_API_URL) the address rule accepts
// exactly that origin as well as Midtrans' own hosts, and the Core API calls go to it.

const local = "http://127.0.0.1:54330";
afterEach(() => vi.unstubAllEnvs());

describe("isMidtransAddress with the local simulator", () => {
  it("accepts only the configured origin besides Midtrans' own hosts", () => {
    vi.stubEnv("NEXT_PUBLIC_MIDTRANS_URL", local);
    vi.stubEnv("MIDTRANS_API_URL", local);
    expect(isMidtransAddress(`${local}/v2/qris/abc/qr-code`)).toBe(true);
    expect(isMidtransAddress("https://api.sandbox.midtrans.com/v2/qris/a/qr-code")).toBe(true);
    for (const bad of [
      "http://127.0.0.1:54331/v2/x",
      "http://localhost:54330/v2/x",
      "https://127.0.0.1:54330/v2/x",
      "http://127.0.0.1:54330",
      `${local}.evil.example/v2/x`,
      "http://127.0.0.1:54330@evil.example/v2/x",
      "http://evil.example/http://127.0.0.1:54330/",
      "javascript:alert(1)",
      "",
    ]) {
      expect(isMidtransAddress(bad), bad).toBe(false);
    }
  });

  it("accepts no local address when none is configured", () => {
    vi.stubEnv("NEXT_PUBLIC_MIDTRANS_URL", "");
    vi.stubEnv("MIDTRANS_API_URL", "");
    expect(isMidtransAddress(`${local}/v2/x`)).toBe(false);
  });

  it("keeps the QR address of a stored order only when it is the configured simulator's", () => {
    vi.stubEnv("NEXT_PUBLIC_MIDTRANS_URL", local);
    expect(readPaymentDetails({ method: "qris", qrUrl: `${local}/v2/qris/a/qr-code`, expiresAt: null })).toMatchObject({ method: "qris" });
    expect(readPaymentDetails({ method: "qris", qrUrl: "http://127.0.0.1:9999/v2/qris/a/qr-code", expiresAt: null })).toBeNull();
  });
});

describe("simulatorAddress with the local simulator", () => {
  it("opens the simulator's own page with the number filled in", () => {
    vi.stubEnv("NEXT_PUBLIC_MIDTRANS_URL", `${local}/`);
    expect(simulatorAddress({ method: "qris", qrUrl: `${local}/v2/qris/tx-1/qr-code`, expiresAt: null })).toBe(`${local}/simulator/qris?id=tx-1`);
    expect(simulatorAddress({ method: "bank", bank: "bca", vaNumber: "807771234567890", expiresAt: null })).toBe(`${local}/simulator/va?bank=bca&number=807771234567890`);
    expect(simulatorAddress({ method: "bank", bank: "mandiri", billerCode: "70012", billKey: "123456789", expiresAt: null })).toBe(`${local}/simulator/mandiri?biller=70012&key=123456789`);
  });
});

describe("the Core API address", () => {
  it("is the local simulator when MIDTRANS_API_URL is set", async () => {
    vi.stubEnv("MIDTRANS_API_URL", `${local}/`);
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ status_code: "200" }), { status: 200 }));
    expect(await cancelCharge("abc_1", { serverKey: "k", fetchFn })).toBe(true);
    expect((fetchFn.mock.calls[0] as unknown as [string])[0]).toBe(`${local}/v2/abc_1/cancel`);
    await expect(createCharge({} as never, { serverKey: undefined })).rejects.toBeInstanceOf(PaymentError);
  });
});
