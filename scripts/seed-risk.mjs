// Demo data for the payment fraud gate (offline stack only: scripts/seed.mjs calls it for the local
// target). Everything it writes is labelled "seed": model_version starts with "seed/" and review notes
// start with "seed:". Scores are never typed in: each seeded assessment is scored by the real /score
// service (FRAUD_URL) from the features written below; without the service, the assessments are skipped
// (nothing is invented) and the next seed run adds them.
//
//   Nadia (pelanggan@example.com)   an established customer: account 240 days old, paid orders at the same
//                                    address, so a normal payment is allowed. Her past payments get seed
//                                    assessments (all allowed).
//   Dimas (dimas.baru@example.com)  a new account with 3 failed sign-ins in 24 h and three recent payment
//                                    attempts, so his next payment is held for review, and the one after
//                                    that is blocked. His state is rebuilt on every seed run (it is a
//                                    fixture for demos): his earlier assessments and sign-in failures go,
//                                    the ones below are written again relative to "now".
//
// The seed never weakens the schema: it only writes rows the tables' checks accept (see
// supabase/migrations/20261130100000_payment_risk.sql).

import { createHash } from "node:crypto";
import { agencyAreas, demoJobAddress, demoJobPhone, seedServices } from "./seed-data.mjs";

export const DIMAS_EMAIL = "dimas.baru@example.com";
export const DIMAS_NAME = "Dimas Baru";
const LABEL = "seed";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NADIA_AGE_DAYS = 240;

const emailHash = (email) => createHash("sha256").update(email.toLowerCase().trim()).digest("hex");
const idOf = (n) => `5eed0000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function must(what, request) {
  const { data, error } = await request;
  if (error) throw new Error(`Could not seed the risk demo (${what}): ${error.message}`);
  return data;
}

/** Scores features with the real service. Returns null when it is not reachable (nothing is invented). */
export async function scoreWithService(fraudUrl, features) {
  if (!fraudUrl) return null;
  try {
    const response = await fetch(`${fraudUrl.replace(/\/+$/, "")}/score`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(features),
      signal: AbortSignal.timeout(4000),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

const jakartaHour = (date) => (date.getUTCHours() + 7) % 24;

/** Dimas' history, as data: how long ago, the features at that time, and what the analyst did later. */
function dimasHistory() {
  const base = { channel: "QRIS", amount: seedServices[0].priceIdr, acct_age_days: 0, new_device: 1, new_beneficiary: 1, geo_distance_km: 0, amount_vs_avg: 1 };
  return [
    // Older than 24 h: they only show in the recent decisions, not in his counters.
    { n: 1, agoH: 52, status: "cancelled", address: "Jl. Seed Contoh No. 1, Jakarta Selatan", f: { ...base, channel: "Kartu", txn_count_1h: 2, txn_count_24h: 4, failed_login_24h: 4 }, review: null },
    { n: 2, agoH: 30, status: "cancelled", address: "Jl. Seed Contoh No. 2, Jakarta Selatan", f: { ...base, txn_count_1h: 0, txn_count_24h: 1, failed_login_24h: 3 }, review: "approved" },
    { n: 3, agoH: 26, status: "cancelled", address: "Jl. Seed Contoh No. 3, Jakarta Selatan", f: { ...base, channel: "E-Wallet", txn_count_1h: 0, txn_count_24h: 1, failed_login_24h: 3 }, review: "rejected" },
    // The last 24 h: three attempts, none in the last hour, two of them waiting for an analyst.
    { n: 4, agoH: 5, status: "failed", address: "Jl. Seed Contoh No. 4, Jakarta Selatan", f: { ...base, txn_count_1h: 0, txn_count_24h: 0, failed_login_24h: 1 }, review: null },
    { n: 5, agoH: 3, status: "pending_payment", address: "Jl. Seed Contoh No. 5, Jakarta Selatan", f: { ...base, txn_count_1h: 0, txn_count_24h: 1, failed_login_24h: 3 }, review: null },
    { n: 6, agoH: 1.25, status: "pending_payment", address: "Jl. Seed Contoh No. 6, Jakarta Selatan", f: { ...base, channel: "Transfer", txn_count_1h: 0, txn_count_24h: 2, failed_login_24h: 3 }, review: null },
  ];
}

async function ensureSlotAndOrder(client, { id, customerId, startsAt, address, status, createdAt }) {
  const agency = await must("agency", client.from("agencies").select("id").eq("key", "kilau-teratai").single());
  const area = agencyAreas["kilau-teratai"][0];
  const service = seedServices[0];
  const endsAt = new Date(startsAt.getTime() + 2 * HOUR);
  // A window of its own (17:30 Jakarta, a day or more ago, full): it never shows in the catalog, and
  // giving its place back (an unpaid order is released after 2 hours) frees nothing anyone can book.
  const slot = await must(
    "slot",
    client
      .from("availability_slots")
      .upsert({ agency_id: agency.id, area_id: area, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), capacity: 1, booked: 1 }, { onConflict: "agency_id,area_id,starts_at" })
      .select("id")
      .single(),
  );
  await must(
    "order",
    client.from("orders").upsert(
      {
        id,
        customer_id: customerId,
        service_id: service.id,
        area_id: area,
        agency_id: agency.id,
        slot_id: slot.id,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        address,
        contact_phone: demoJobPhone,
        price_idr: service.priceIdr,
        stream_consent: true,
        status,
        created_at: createdAt.toISOString(),
      },
      { onConflict: "id", ignoreDuplicates: true },
    ),
  );
}

async function insertAssessment(client, row) {
  const { review, reviewerId, note, ...columns } = row;
  await must("assessment", client.from("payment_risk_assessments").insert({ ...columns, review_status: columns.decision === "review" ? "pending" : null }));
  if (review) {
    await must(
      "review",
      client
        .from("payment_risk_assessments")
        .update({ review_status: review, reviewer_id: reviewerId, reviewed_at: new Date(new Date(columns.created_at).getTime() + 20 * 60_000).toISOString(), note })
        .eq("id", columns.id),
    );
  }
}

function toRow({ id, orderId, customerId, createdAt, features, answer, review = null, reviewerId = null, note = null }) {
  return {
    id,
    order_id: orderId,
    customer_id: customerId,
    attempt: 0,
    channel: features.channel,
    amount_idr: features.amount,
    features,
    score: answer.score,
    decision: answer.decision,
    expected_loss_idr: Math.round(answer.expected_loss_idr),
    reasons: answer.reasons,
    model_version: `${LABEL}/${answer.model_version}`.slice(0, 60),
    thresholds: answer.thresholds,
    latency_ms: 0,
    created_at: createdAt.toISOString(),
    review,
    reviewerId,
    note,
  };
}

/**
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, customer: {id: string, email: string}, dimas: {id: string, email: string}, adminId: string,
 *   fraudUrl?: string, now?: Date, resetOnly?: boolean }} options
 */
export async function seedRiskDemo({ client, customer, dimas, adminId, fraudUrl, now = new Date(), resetOnly = false }) {
  const summary = { nadia: 0, dimas: 0, skipped: 0 };

  // 1. Dimas starts from nothing: the assessments and sign-in failures of earlier runs (his own and the
  // ones his demo logins and payments made) go; his seed orders stay (they are written only once).
  // His unpaid orders from earlier demos are given up (and their places given back), as the 2-hour
  // release would do: a customer may hold 3 unpaid orders, and his seed orders are two of them.
  const leftovers = await must("his unpaid orders", client.from("orders").select("id, slot_id").eq("customer_id", dimas.id).eq("status", "pending_payment").not("id", "like", "5eed%"));
  for (const order of leftovers ?? []) {
    await must("cancel", client.from("orders").update({ status: "cancelled", payment_result_at: now.toISOString() }).eq("id", order.id));
    const { data: slot } = await client.from("availability_slots").select("booked").eq("id", order.slot_id).single();
    if (slot && slot.booked > 0) await must("give the place back", client.from("availability_slots").update({ booked: slot.booked - 1 }).eq("id", order.slot_id));
  }
  await must("clear assessments", client.from("payment_risk_assessments").delete().eq("customer_id", dimas.id));
  await must("clear devices", client.from("payment_devices").delete().eq("customer_id", dimas.id));
  await must("clear failures", client.from("login_failures").delete().eq("email_hash", emailHash(dimas.email)));
  // A new account: created now.
  await must("dimas profile", client.from("profiles").update({ created_at: now.toISOString() }).eq("id", dimas.id));
  // And Nadia's assessments from earlier demo payments, so her velocity counters start at zero as well.
  await must("clear nadia", client.from("payment_risk_assessments").delete().eq("customer_id", customer.id));
  await must("clear nadia devices", client.from("payment_devices").delete().eq("customer_id", customer.id));
  if (resetOnly) return summary;

  // 2. Nadia is established: an account of NADIA_AGE_DAYS days.
  await must("nadia profile", client.from("profiles").update({ created_at: new Date(now.getTime() - NADIA_AGE_DAYS * DAY).toISOString() }).eq("id", customer.id));

  // 3. Dimas' three failed sign-ins in the last 24 h (stored as a hash only, like the app does).
  const failures = [20, 8, 2].map((agoH) => ({ email_hash: emailHash(dimas.email), failed_at: new Date(now.getTime() - agoH * HOUR).toISOString() }));
  await must("failures", client.from("login_failures").insert(failures));

  // 4. Nadia's earlier payments (her paid orders, all at her usual address), scored by the service.
  const past = await must(
    "nadia orders",
    client.from("orders").select("id, price_idr, created_at, area_id").eq("customer_id", customer.id).eq("status", "paid").eq("address", demoJobAddress).lt("created_at", new Date(now.getTime() - 26 * HOUR).toISOString()).order("created_at", { ascending: false }).limit(8),
  );
  const channels = ["QRIS", "Transfer", "E-Wallet", "Kartu"];
  for (const [index, order] of past.entries()) {
    const paidAt = new Date(new Date(order.created_at).getTime() + 5 * 60_000);
    const features = {
      channel: channels[index % channels.length],
      hour: jakartaHour(paidAt),
      amount: order.price_idr,
      acct_age_days: Math.max(0, Math.floor((paidAt.getTime() - (now.getTime() - NADIA_AGE_DAYS * DAY)) / DAY)),
      new_device: 0,
      new_beneficiary: 0,
      txn_count_1h: 0,
      txn_count_24h: 0,
      failed_login_24h: 0,
      geo_distance_km: 0,
      amount_vs_avg: 1,
    };
    const answer = await scoreWithService(fraudUrl, features);
    if (!answer) {
      summary.skipped += 1;
      continue;
    }
    await insertAssessment(client, toRow({ id: idOf(100 + index), orderId: order.id, customerId: customer.id, createdAt: paidAt, features, answer }));
    summary.nadia += 1;
  }

  // 5. Dimas' attempts, scored by the service. The analyst decisions on the older ones are the admin's.
  for (const step of dimasHistory()) {
    const createdAt = new Date(now.getTime() - step.agoH * HOUR);
    const orderId = idOf(step.n);
    const startsAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - step.n, 10, 30)); // 17:30 Jakarta, in the past
    await ensureSlotAndOrder(client, { id: orderId, customerId: dimas.id, startsAt, address: step.address, status: step.status, createdAt: new Date(createdAt.getTime() - 10 * 60_000) });
    const features = { ...step.f, hour: jakartaHour(createdAt) };
    const answer = await scoreWithService(fraudUrl, features);
    if (!answer) {
      summary.skipped += 1;
      continue;
    }
    const note = step.review === "approved" ? "seed: dianalisis, pelanggan dikonfirmasi lewat telepon" : step.review === "rejected" ? "seed: data tidak cocok, ditolak" : null;
    // The analysts' decisions only apply to assessments the service sent to review.
    const review = answer.decision === "review" ? step.review : null;
    await insertAssessment(client, toRow({ id: idOf(200 + step.n), orderId, customerId: dimas.id, createdAt, features, answer, review, reviewerId: review ? adminId : null, note: review ? note : null }));
    summary.dimas += 1;
  }
  return summary;
}
