import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminClient, createTestUser, deleteTestUsers, visitorClient, type TestUser } from "./test-project";

// The payment fraud gate's tables and functions (supabase/migrations/20261130100000_payment_risk.sql),
// against the real test project: nobody reads the assessments through the API, only an admin reads and
// decides through the admin_risk_* functions, only the service role records, and a review is decided once.

const prefix = `risk-${randomUUID().slice(0, 8)}`;
const area = `${prefix}-area`;
const serviceId = `${prefix}-svc`;
const users: Partial<Record<"admin" | "customer" | "agency", TestUser>> = {};
let startsAt = "";
let slotId = "";
const deviceHash = "b".repeat(64);

function user(role: keyof typeof users): TestUser {
  const found = users[role];
  if (!found) throw new Error(`The ${role} test user was not created (see beforeAll).`);
  return found;
}

async function book(): Promise<string> {
  await adminClient().from("orders").update({ status: "cancelled" }).eq("customer_id", user("customer").id).eq("status", "pending_payment");
  const { data, error } = await user("customer").client.rpc("book_slot", {
    p_service: serviceId, p_area: area, p_starts_at: startsAt,
    p_address: "Jl. Uji Risiko No. 9, Jakarta", p_phone: "+6281234567890", p_consent: true,
  });
  if (error) throw new Error(`Could not book the test order: ${error.message}`);
  return (data as { order_id: string }[])[0].order_id;
}

/** Records a held payment for a new order and returns both ids. */
async function held(): Promise<{ orderId: string; assessmentId: string }> {
  const orderId = await book();
  const features = await adminClient().rpc("payment_risk_features", { p_order: orderId, p_channel: "QRIS", p_device_hash: deviceHash });
  if (features.error) throw new Error(features.error.message);
  const recorded = await adminClient().rpc("record_payment_risk", {
    p_order: orderId, p_channel: "QRIS", p_device_hash: deviceHash, p_features: features.data, p_score: 0.7,
    p_decision: "review", p_expected_loss: 50000,
    p_reasons: [{ feature: "amount_vs_avg", value: 9, impact: 0.3 }], p_model_version: "test-model",
    p_thresholds: { review: 0.5, block: 0.9 }, p_latency_ms: 120,
  });
  if (recorded.error) throw new Error(recorded.error.message);
  return { orderId, assessmentId: recorded.data as string };
}

beforeAll(async () => {
  const admin = adminClient();
  await admin.from("service_areas").insert({ id: area, name_id: "Uji Risiko", name_en: "Test Risk" });
  const { data: agency } = await admin.from("agencies").insert({ key: `${prefix}-a`, name: "Uji Agensi" }).select("id").single();
  await admin.from("agency_areas").insert({ agency_id: agency?.id, area_id: area });
  await admin.from("services").insert({
    id: serviceId, category: "rooms", name_id: "Uji Risiko", name_en: "Test Risk",
    description_id: "Layanan uji.", description_en: "A test service.", price_idr: 99000, duration_minutes: 60,
  });
  const start = new Date(Date.UTC(2031, 1, 3, 1));
  startsAt = start.toISOString();
  const slot = await admin.from("availability_slots").insert({
    agency_id: agency?.id, area_id: area, capacity: 30,
    starts_at: startsAt, ends_at: new Date(start.getTime() + 7_200_000).toISOString(),
  }).select("id").single();
  slotId = slot.data?.id;

  for (const role of ["admin", "customer", "agency"] as const) {
    const created = await createTestUser(`risk-${role}`);
    if (role !== "customer") {
      const { error } = await admin.from("profiles").update({ role }).eq("id", created.id);
      if (error) throw new Error(`Could not make the test user ${role}: ${error.message}`);
    }
    users[role] = created;
  }
}, 120_000);

afterAll(async () => {
  const admin = adminClient();
  await admin.from("orders").delete().eq("service_id", serviceId);
  await admin.from("availability_slots").delete().eq("id", slotId);
  await admin.from("services").delete().eq("id", serviceId);
  await admin.from("agency_areas").delete().eq("area_id", area);
  await admin.from("agencies").delete().like("key", `${prefix}-%`);
  await admin.from("service_areas").delete().eq("id", area);
  await deleteTestUsers(Object.values(users));
}, 60_000);

describe("who can read and write the risk data", () => {
  it("lets no customer, agency or visitor read the assessments through the API", async () => {
    await held();
    for (const client of [user("customer").client, user("agency").client, visitorClient()]) {
      const { data, error } = await client.from("payment_risk_assessments").select("id");
      expect(error !== null || (data ?? []).length === 0).toBe(true);
    }
    for (const table of ["login_failures", "payment_devices", "payment_risk_audit"]) {
      const { data, error } = await user("customer").client.from(table).select("*");
      expect(error !== null || (data ?? []).length === 0).toBe(true);
    }
  });

  it("refuses the admin functions to a customer, an agency and a visitor", async () => {
    const { assessmentId } = await held();
    for (const client of [user("customer").client, user("agency").client]) {
      expect((await client.rpc("admin_risk_kpis")).error?.message).toBe("not_admin");
      expect((await client.rpc("admin_risk_queue")).error?.message).toBe("not_admin");
      expect((await client.rpc("admin_risk_recent", { p_filter: null, p_limit: 5 })).error?.message).toBe("not_admin");
      expect((await client.rpc("decide_payment_risk", { p_assessment: assessmentId, p_approve: true, p_note: null })).error?.message).toBe("not_admin");
    }
    expect((await visitorClient().rpc("decide_payment_risk", { p_assessment: assessmentId, p_approve: true, p_note: null })).error).not.toBeNull();
  });

  it("keeps recording, features and login failures to the service role", async () => {
    const orderId = await book();
    const args = { p_order: orderId, p_channel: "QRIS", p_device_hash: null };
    for (const client of [user("customer").client, user("admin").client, visitorClient()]) {
      expect((await client.rpc("payment_risk_features", args)).error).not.toBeNull();
      expect((await client.rpc("record_login_failure", { p_email_hash: "c".repeat(64) })).error).not.toBeNull();
      expect((await client.rpc("payment_risk_order_state", { p_order: orderId })).error).not.toBeNull();
    }
    expect((await adminClient().rpc("record_login_failure", { p_email_hash: "not a hash" })).error?.message).toBe("email_hash_invalid");
  });
});

describe("features computed from real data", () => {
  it("makes the agreed features for an order, with a new device and address the first time", async () => {
    const orderId = await book();
    const { data, error } = await adminClient().rpc("payment_risk_features", { p_order: orderId, p_channel: "Transfer", p_device_hash: "d".repeat(64) });
    expect(error).toBeNull();
    expect(data).toMatchObject({
      channel: "Transfer", amount: 99000, new_device: 1, failed_login_24h: 0, txn_count_1h: expect.any(Number),
      geo_distance_km: expect.any(Number), amount_vs_avg: expect.any(Number), acct_age_days: expect.any(Number),
    });
    expect((data as { hour: number }).hour).toBeGreaterThanOrEqual(0);
    expect((data as { hour: number }).hour).toBeLessThanOrEqual(23);
  });

  it("counts earlier assessments, knows a device after it was recorded, and counts failed sign-ins by hash", async () => {
    const { orderId } = await held();
    const after = await adminClient().rpc("payment_risk_features", { p_order: orderId, p_channel: "QRIS", p_device_hash: deviceHash });
    const f = after.data as { new_device: number; txn_count_1h: number; txn_count_24h: number };
    expect(f.new_device).toBe(0);
    expect(f.txn_count_1h).toBeGreaterThanOrEqual(1);
    expect(f.txn_count_24h).toBeGreaterThanOrEqual(f.txn_count_1h);

    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update(user("customer").email.toLowerCase()).digest("hex");
    for (let i = 0; i < 3; i++) await adminClient().rpc("record_login_failure", { p_email_hash: hash });
    const failed = await adminClient().rpc("payment_risk_features", { p_order: orderId, p_channel: "QRIS", p_device_hash: deviceHash });
    expect((failed.data as { failed_login_24h: number }).failed_login_24h).toBeGreaterThanOrEqual(3);
  });
});

describe("a review", () => {
  it("waits in the admin queue with its reasons, and an admin approves it once", async () => {
    const { orderId, assessmentId } = await held();
    expect((await adminClient().rpc("payment_risk_order_state", { p_order: orderId })).data).toBe("pending");

    const queue = await user("admin").client.rpc("admin_risk_queue");
    expect(queue.error).toBeNull();
    const item = (queue.data as { assessment_id: string; reasons: unknown; amount_idr: number; order_code: string }[]).find((row) => row.assessment_id === assessmentId);
    expect(item).toMatchObject({ amount_idr: 99000, reasons: [{ feature: "amount_vs_avg", value: 9, impact: 0.3 }] });
    expect(item?.order_code).toMatch(/^HK-/);

    const decided = await user("admin").client.rpc("decide_payment_risk", { p_assessment: assessmentId, p_approve: true, p_note: "Pelanggan dikenal" });
    expect(decided.error).toBeNull();
    expect(decided.data).toBe("approved");
    expect((await adminClient().rpc("payment_risk_order_state", { p_order: orderId })).data).toBe("approved");

    const again = await user("admin").client.rpc("decide_payment_risk", { p_assessment: assessmentId, p_approve: false, p_note: null });
    expect(again.error?.message).toBe("not_pending");

    const recent = await user("admin").client.rpc("admin_risk_recent", { p_filter: "approved", p_limit: 50 });
    expect((recent.data as { assessment_id: string; note: string | null }[]).find((row) => row.assessment_id === assessmentId)?.note).toBe("Pelanggan dikenal");
    const kpis = await user("admin").client.rpc("admin_risk_kpis");
    expect(kpis.error).toBeNull();
    expect(Number((kpis.data as { assessed: number }[])[0].assessed)).toBeGreaterThanOrEqual(1);
  });

  it("cancels the order when an admin rejects it", async () => {
    const { orderId, assessmentId } = await held();
    const decided = await user("admin").client.rpc("decide_payment_risk", { p_assessment: assessmentId, p_approve: false, p_note: null });
    expect(decided.data).toBe("rejected");
    const { data } = await adminClient().from("orders").select("status").eq("id", orderId).single();
    expect(data?.status).toBe("cancelled");
    expect((await adminClient().rpc("payment_risk_order_state", { p_order: orderId })).data).toBe("rejected");
  });

  it("refuses a decision on an assessment that does not exist, and a filter that is not one", async () => {
    const missing = await user("admin").client.rpc("decide_payment_risk", { p_assessment: randomUUID(), p_approve: true, p_note: null });
    expect(missing.error?.message).toBe("assessment_not_found");
    const bad = await user("admin").client.rpc("admin_risk_recent", { p_filter: "everything", p_limit: 5 });
    expect(bad.error?.message).toBe("filter_invalid");
  });
});
