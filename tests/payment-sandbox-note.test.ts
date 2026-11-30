import { describe, expect, it } from "vitest";
import { sandboxBodyKey } from "@/components/customer/payment-method";
import en from "@/messages/en.json";
import id from "@/messages/id.json";

// QA run 2026-11-29 (E2E_005): the live site had no Midtrans public key, so no card option, while the
// note beside it still sent the customer to a test card.
describe("the payment step's simulation note", () => {
  it("mentions the test card only where paying by card is offered", () => {
    expect(sandboxBodyKey("SB-Mid-client-example")).toBe("sandboxBody");
    expect(sandboxBodyKey(null)).toBe("sandboxBodyNoCard");
    expect(id.PaymentStep.sandboxBodyNoCard).not.toMatch(/kartu/i);
    expect(en.PaymentStep.sandboxBodyNoCard).not.toMatch(/card/i);
  });
});
