// Seeds the demo users (T6): `npm run db:seed -- <live|test|local>`.
//
//   live   the live project:  NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SECRET_KEY, SEED_DEMO_PASSWORD
//   test   the test project:  TEST_SUPABASE_URL, TEST_SUPABASE_SECRET_KEY, TEST_SEED_DEMO_PASSWORD
//   local  the offline gateway (python run.py): the same variables as live, set by run.py
//
// Creates or updates one customer, one admin, one agency user per partner agency and two cleaners per
// agency (scripts/seed-data.mjs), all with the demo password, and sets each profile's role and name.
// Running it again creates nothing: it updates the same accounts.
//
// Guard (T5 security review): sign-up is open and these e-mails are public in this repo, so anyone
// could register admin@example.com before the seed runs. The seed therefore creates its users only
// through the admin API with a marker in app_metadata, which only the secret key can set ("Only a
// service role can modify", AdminUserAttributes in @supabase/auth-js). If an account with a demo e-mail
// lacks the marker, the seed stops before changing anything. It never promotes an account found by e-mail.
//
// Values come from .env and are never printed. The functions are exported for the tests
// (tests/seed.test.ts, tests/integration/seed.test.ts); the command-line part runs only when this file
// is run directly. API reference: https://supabase.com/docs/reference/javascript/auth-admin-createuser,
// .../auth-admin-listusers and .../auth-admin-updateuserbyid

import { createClient } from "@supabase/supabase-js";
import { DIMAS_EMAIL, DIMAS_NAME, seedRiskDemo } from "./seed-risk.mjs";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { attachRecording, clipFolder, recordingsBucket } from "../src/lib/recordings/attach.ts";
import {
  agencies,
  agencyAreas,
  demoAccounts,
  demoJobAddress,
  demoJobPhone,
  cleanerPhotos,
  demoJobs,
  faqEntries,
  monitorJobs,
  PAYOUT_PERCENT_DEFAULT,
  seedAreas,
  seedServices,
  slotPattern,
  todayJob,
} from "./seed-data.mjs";

/** Where the user keeps the demo clips: git-ignored, because the repository is public and clips are large. */
const clipsDirectory = "clips";

/** The app_metadata key that marks an account as made by this seed. */
export const SEED_MARKER = "homeklin_seed";

const emailDomain = "example.com";

/**
 * @typedef {"customer" | "cleaner" | "agency" | "admin" | "owner"} Role
 * @typedef {{ email: string, role: Role, fullName: string, agency?: string }} DemoUser
 * @typedef {{ id: string, email?: string, app_metadata?: Record<string, unknown>, user_metadata?: Record<string, unknown> }} ExistingUser
 * @typedef {{ action: "create", user: DemoUser } | { action: "update" | "refuse", user: DemoUser, id: string }} SeedStep
 * @typedef {DemoUser & { id: string, status: "created" | "updated" }} SeedResult
 */

/**
 * The demo users with their e-mails. A test run passes its own prefix ("t6-1a2b3c4d-") so it gets its
 * own accounts and never touches the real demo users.
 *
 * @param {string} [emailPrefix]
 * @returns {DemoUser[]}
 */
export function demoUsers(emailPrefix = "") {
  if (!/^[a-z0-9._-]*$/.test(emailPrefix)) {
    throw new Error("The e-mail prefix may only hold lower-case letters, digits, '.', '_' and '-'.");
  }
  return demoAccounts.map(({ localPart, role, fullName, agency }) => {
    const name = role === "agency" ? agencies.find((entry) => entry.key === agency)?.name : fullName;
    if (!name) throw new Error(`Demo user ${localPart} has no name (or an unknown agency).`);
    const user = { email: `${emailPrefix}${localPart}@${emailDomain}`, role, fullName: name };
    return agency === undefined ? user : { ...user, agency };
  });
}

const targets = {
  live: { url: "NEXT_PUBLIC_SUPABASE_URL", secretKey: "SUPABASE_SECRET_KEY", password: "SEED_DEMO_PASSWORD" },
  test: { url: "TEST_SUPABASE_URL", secretKey: "TEST_SUPABASE_SECRET_KEY", password: "TEST_SEED_DEMO_PASSWORD" },
  // [UBAHAN OFFLINE] The local gateway (local/server.mjs), started by run.py with these variables.
  local: { url: "NEXT_PUBLIC_SUPABASE_URL", secretKey: "SUPABASE_SECRET_KEY", password: "SEED_DEMO_PASSWORD" },
};

// Supabase Auth hashes passwords with bcrypt, which reads only the first 72 bytes, and the sign-up form
// asks for at least 8 characters (src/lib/validation/auth.ts). A demo password outside that range could
// not be typed into the sign-in form as it is.
const passwordBytes = (value) => new TextEncoder().encode(value).length;
const normalUrl = (url) => url.trim().replace(/\/+$/, "").toLowerCase();

/**
 * Which project to seed and with what, read from the environment. Errors name variables, never values.
 *
 * @param {string | undefined} target "live", "test" or "local"
 * @param {Record<string, string | undefined>} env
 * @returns {{ name: "live" | "test" | "local", url: string, secretKey: string, password: string, passwordVariable: string }}
 */
export function seedTarget(target, env) {
  if (target !== "live" && target !== "test" && target !== "local") {
    throw new Error("Say which project to seed: npm run db:seed -- live, or npm run db:seed -- test (or -- local for the offline gateway).");
  }
  const names = targets[target];
  const missing = Object.values(names).filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Missing in .env: ${missing.join(", ")} (see .env.example).`);

  const url = String(env[names.url]);
  const password = String(env[names.password]);
  const liveUrl = env.NEXT_PUBLIC_SUPABASE_URL;
  if (target === "test" && liveUrl && normalUrl(url) === normalUrl(liveUrl)) {
    throw new Error("TEST_SUPABASE_URL is the live project's URL. The test target must be the separate test project.");
  }
  if (password.length < 8 || passwordBytes(password) > 72) {
    throw new Error(`${names.password} must be 8 characters to 72 bytes long.`);
  }
  const secretKey = String(env[names.secretKey]);
  return { name: target, url, secretKey, password, passwordVariable: names.password };
}

/**
 * Decides, per demo user, what the seed does, without changing anything: create the account when its
 * e-mail is free, update it when this seed made it (the marker in app_metadata is exactly true), and
 * refuse it otherwise. Supabase Auth keeps e-mails unique, so there is at most one match.
 *
 * @param {readonly DemoUser[]} users
 * @param {readonly ExistingUser[]} existingUsers
 * @returns {SeedStep[]}
 */
export function planSeed(users, existingUsers) {
  const byEmail = new Map();
  for (const account of existingUsers) {
    if (account.email) byEmail.set(account.email.toLowerCase(), account);
  }
  return users.map((user) => {
    const account = byEmail.get(user.email.toLowerCase());
    if (!account) return { action: "create", user };
    const marked = account.app_metadata?.[SEED_MARKER] === true;
    return { action: marked ? "update" : "refuse", user, id: account.id };
  });
}

/**
 * Every account of the project. listUsers returns one page at a time; its nextPage reads only the first
 * digit of the page number, so this counts pages itself and stops at the first empty one.
 *
 * @param {import("@supabase/supabase-js").SupabaseClient} client a client with the secret key
 * @returns {Promise<import("@supabase/supabase-js").User[]>}
 */
/**
 * When a demo order was made: five minutes before the earlier of its payment and its window, so the
 * pages never show "Dibayar" before "Dipesan", or a booking after the job began (QA 2026-11-29, ADM_064).
 */
export function bookedAt(startsAt, paidAt) {
  return new Date(Math.min(startsAt.getTime(), paidAt.getTime()) - 5 * 60_000).toISOString();
}

export async function listAllUsers(client) {
  const perPage = 1000;
  const users = [];
  for (let page = 1; ; page += 1) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage });
    if (error) throw new Error(`Could not list the project's users: ${error.message}`);
    if (data.users.length === 0) return users;
    users.push(...data.users);
  }
}

/**
 * @param {import("@supabase/supabase-js").SupabaseClient} client
 * @param {DemoUser} user
 * @param {string} password
 * @returns {Promise<string>} the new account's id
 */
export async function createAccount(client, user, password) {
  const { data, error } = await client.auth.admin.createUser({
    email: user.email,
    password,
    email_confirm: true,
    app_metadata: { [SEED_MARKER]: true },
    user_metadata: { full_name: user.fullName },
  });
  if (error || !data.user) throw new Error(`Could not create ${user.email}: ${error?.message ?? "no user returned"}`);
  return data.user.id;
}

/**
 * Gives an account this seed made earlier the current demo password and name.
 *
 * @param {import("@supabase/supabase-js").SupabaseClient} client
 * @param {string} id
 * @param {DemoUser} user
 * @param {string} password
 * @returns {Promise<string>} the account's id
 */
export async function updateAccount(client, id, user, password) {
  const { error } = await client.auth.admin.updateUserById(id, {
    password,
    user_metadata: { full_name: user.fullName },
  });
  if (error) throw new Error(`Could not update ${user.email}: ${error.message}`);
  return id;
}

/**
 * Sets the role and name on the profile. The secret key bypasses row-level security; users themselves
 * can never change a profile (supabase/migrations/20261022120000_profiles_and_roles.sql).
 *
 * @param {import("@supabase/supabase-js").SupabaseClient} client
 * @param {string} id
 * @param {DemoUser} user
 */
export async function setProfile(client, id, user) {
  const { data, error } = await client
    .from("profiles")
    .update({ role: user.role, full_name: user.fullName })
    .eq("id", id)
    .select("id");
  if (error) throw new Error(`Could not set the profile of ${user.email}: ${error.message}`);
  if (data.length !== 1) {
    throw new Error(`${user.email} has no profile. Is the profiles migration applied to this project?`);
  }
}

/**
 * Creates or updates every demo user, then sets its profile. Refuses before changing anything when an
 * account with a demo e-mail was not made by this seed.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, password: string, emailPrefix?: string, onResult?: (result: SeedResult) => void }} options
 * @returns {Promise<SeedResult[]>}
 */
export async function seed({ client, password, emailPrefix = "", onResult = () => {} }) {
  const plan = planSeed(demoUsers(emailPrefix), await listAllUsers(client));
  const refused = plan.filter((step) => step.action === "refuse").map((step) => step.user.email);
  if (refused.length > 0) {
    throw new Error(
      `Already registered, but not by this seed: ${refused.join(", ")}. Nothing was changed. ` +
        "The seed never takes over an account it did not create; delete that account (Supabase dashboard > " +
        "Authentication > Users) after checking who made it, then run the seed again.",
    );
  }

  const results = [];
  for (const step of plan) {
    const id =
      step.action === "create"
        ? await createAccount(client, step.user, password)
        : await updateAccount(client, step.id, step.user, password);
    await setProfile(client, id, step.user);
    const result = { ...step.user, id, status: step.action === "create" ? "created" : "updated" };
    results.push(result);
    onResult(result);
  }
  return results;
}

const hourMs = 3_600_000;
const jakartaOffsetHours = 7; // Asia/Jakarta is UTC+7 all year (no daylight saving time)

/** The year, month and day of the Jakarta calendar: shift by the offset and read the UTC fields. */
function jakartaDate(now) {
  const jakartaNow = new Date(now.getTime() + jakartaOffsetHours * hourMs);
  return [jakartaNow.getUTCFullYear(), jakartaNow.getUTCMonth(), jakartaNow.getUTCDate()];
}

/**
 * The arrival windows of slotPattern from tomorrow (Jakarta date) on, as ISO times, without the closed
 * weekday. Pure, so the tests can pin "now".
 *
 * @param {Date} now
 * @param {typeof slotPattern} [pattern]
 * @returns {{ startsAt: string, endsAt: string }[]}
 */
export function slotTimes(now, pattern = slotPattern) {
  const [year, month, day] = jakartaDate(now);
  const at = (dayOffset, hour) => new Date(Date.UTC(year, month, day + dayOffset, hour - jakartaOffsetHours));

  const slots = [];
  for (let offset = 1; offset <= pattern.days; offset += 1) {
    if (at(offset, 12).getUTCDay() === pattern.closedWeekday) continue;
    for (const [start, end] of pattern.windows) {
      slots.push({ startsAt: at(offset, start).toISOString(), endsAt: at(offset, end).toISOString() });
    }
  }
  return slots;
}

/**
 * @template T
 * @param {string} what
 * @param {PromiseLike<{ data: T, error: { message: string } | null }>} request
 * @returns {Promise<T>}
 */
async function must(what, request) {
  const { data, error } = await request;
  if (error) throw new Error(`Could not seed the ${what}: ${error.message}`);
  return data;
}

/**
 * Seeds the catalog (T7): the service areas, HomeKlin's services, the partner agencies linked to their
 * agency users, the areas each agency serves, and each agency's arrival windows for the coming weeks.
 * Safe to run again: areas and agencies are brought up to date; services and windows that exist are
 * left alone, so a price admin changed and a place already booked are never reset.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, agencyUserIds?: Record<string, string>, keyPrefix?: string, now?: Date }} options
 *   agencyUserIds: the agency user's id per agency key; without it each agency keeps the sign-in
 *   account it has (the e2e setup refreshes the windows that way). keyPrefix: put before every agency
 *   key, so a test run gets its own agencies.
 * @returns {Promise<{ areas: number, servicesAdded: number, agencies: number, windowsAdded: number }>}
 */
export async function seedCatalog({ client, agencyUserIds, keyPrefix = "", now = new Date() }) {
  await must(
    "service areas",
    client.from("service_areas").upsert(
      seedAreas.map(({ id, nameId, nameEn }, index) => ({ id, name_id: nameId, name_en: nameEn, sort_order: index })),
      { onConflict: "id" },
    ),
  );

  const addedServices = await must(
    "services",
    client
      .from("services")
      .upsert(
        seedServices.map((service, index) => ({
          id: service.id,
          category: service.category,
          name_id: service.nameId,
          name_en: service.nameEn,
          description_id: service.descriptionId,
          description_en: service.descriptionEn,
          price_idr: service.priceIdr,
          duration_minutes: service.durationMinutes,
          sort_order: index,
        })),
        { onConflict: "id", ignoreDuplicates: true },
      )
      .select("id"),
  );

  const rows = await must(
    "agencies",
    client
      .from("agencies")
      .upsert(
        agencies.map(({ key, name }) => {
          if (!agencyUserIds) return { key: `${keyPrefix}${key}`, name };
          const userId = agencyUserIds[key];
          if (!userId) throw new Error(`No agency user for the agency ${key}.`);
          return { key: `${keyPrefix}${key}`, name, user_id: userId };
        }),
        { onConflict: "key" },
      )
      .select("id, key"),
  );
  const agencyId = (key) => {
    const row = rows.find((entry) => entry.key === `${keyPrefix}${key}`);
    if (!row) throw new Error(`The agency ${key} was not saved.`);
    return row.id;
  };

  await must(
    "agency areas",
    client.from("agency_areas").upsert(
      agencies.flatMap(({ key }) => (agencyAreas[key] ?? []).map((areaId) => ({ agency_id: agencyId(key), area_id: areaId }))),
      { onConflict: "agency_id,area_id", ignoreDuplicates: true },
    ),
  );

  const times = slotTimes(now);
  const addedWindows = await must(
    "arrival windows",
    client
      .from("availability_slots")
      .upsert(
        agencies.flatMap(({ key }) =>
          (agencyAreas[key] ?? []).flatMap((areaId) =>
            times.map(({ startsAt, endsAt }) => ({
              agency_id: agencyId(key),
              area_id: areaId,
              starts_at: startsAt,
              ends_at: endsAt,
              capacity: slotPattern.capacity,
            })),
          ),
        ),
        { onConflict: "agency_id,area_id,starts_at", ignoreDuplicates: true },
      )
      .select("id"),
  );

  return {
    areas: seedAreas.length,
    servicesAdded: addedServices.length,
    agencies: rows.length,
    windowsAdded: addedWindows.length,
  };
}

/** Turns a clip's file name into one storage accepts: lower case, with dashes for anything unusual. */
export function clipFileName(source) {
  const dot = source.lastIndexOf(".");
  const stem = source
    .slice(0, dot)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${stem}${source.slice(dot).toLowerCase()}`;
}

/**
 * The videos among the files of the local clips folder.
 *
 * @param {string[]} names
 * @returns {{ source: string, name: string, contentType: string }[]}
 */
export function clipFiles(names) {
  const types = { ".mp4": "video/mp4", ".webm": "video/webm" };
  return names.flatMap((source) => {
    const type = Object.entries(types).find(([extension]) => source.toLowerCase().endsWith(extension));
    return type ? [{ source, name: clipFileName(source), contentType: type[1] }] : [];
  });
}

/**
 * Adds clips to the bucket's library (T13). A clip that is already there is kept.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, files: { name: string, bytes: Uint8Array, contentType: string }[] }} options
 * @returns {Promise<{ added: number, kept: number }>}
 */
export async function uploadClips({ client, files }) {
  const counts = { added: 0, kept: 0 };
  for (const { name, bytes, contentType } of files) {
    const { error } = await client.storage.from(recordingsBucket).upload(`${clipFolder}/${name}`, bytes, { contentType });
    if (!error) counts.added += 1;
    else if (/already exists/i.test(error.message)) counts.kept += 1;
    else throw new Error(`Could not upload the clip ${name}: ${error.message}`);
  }
  return counts;
}

/**
 * Gives the demo customer finished jobs with replayable recordings (T13). Each run starts them over, so
 * the recordings are fresh for a demo: a job ended days ago and expires 7 days after it ended. Without
 * clips in the library it adds nothing, because a job's recording needs one.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, customerId: string, jobs: { id: string, serviceId: string, areaId: string, agencyId: string, cleanerId?: string, daysAgo: number }[], now?: Date }} options
 * @returns {Promise<{ added: number }>}
 */
export async function seedCompletedJobs({ client, customerId, jobs, now = new Date() }) {
  const library = await must("clip library", client.storage.from(recordingsBucket).list(clipFolder, { limit: 100 }));
  if (!library.some((file) => /\.(mp4|webm)$/.test(file.name))) return { added: 0 };

  const ids = jobs.map((job) => job.id);
  const old = await must("old recordings", client.from("recordings").select("file_path").in("order_id", ids));
  if (old.length > 0) {
    await must("old files", client.storage.from(recordingsBucket).remove(old.map((row) => row.file_path)));
  }
  await must("old jobs", client.from("orders").delete().in("id", ids));

  const [year, month, date] = jakartaDate(now);
  for (const job of jobs) {
    const startsAt = new Date(Date.UTC(year, month, date - job.daysAgo, 8 - jakartaOffsetHours));
    const endsAt = new Date(startsAt.getTime() + 2 * hourMs);
    const slot = await must(
      "past window",
      client
        .from("availability_slots")
        .upsert(
          {
            agency_id: job.agencyId,
            area_id: job.areaId,
            starts_at: startsAt.toISOString(),
            ends_at: endsAt.toISOString(),
            capacity: slotPattern.capacity,
            booked: 1,
          },
          { onConflict: "agency_id,area_id,starts_at" },
        )
        .select("id")
        .single(),
    );
    const service = await must("job's service", client.from("services").select("price_idr").eq("id", job.serviceId).single());
    await must(
      "completed job",
      client.from("orders").insert({
        id: job.id,
        customer_id: customerId,
        service_id: job.serviceId,
        area_id: job.areaId,
        agency_id: job.agencyId,
        slot_id: slot.id,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        address: demoJobAddress,
        contact_phone: demoJobPhone,
        price_idr: service.price_idr,
        stream_consent: true,
        status: "paid",
        created_at: bookedAt(startsAt, endsAt),
        payment_result_at: endsAt.toISOString(),
        cleaner_id: job.cleanerId ?? null,
        checked_in_at: job.cleanerId ? startsAt.toISOString() : null,
        check_in_lat: job.cleanerId ? demoJobLocation.lat : null,
        check_in_lng: job.cleanerId ? demoJobLocation.lng : null,
        completed_at: endsAt.toISOString(),
      }),
    );
    const retentionDays = (endsAt.getTime() + 7 * 24 * hourMs - now.getTime()) / (24 * hourMs);
    await attachRecording(client, job.id, { retentionDays });
  }
  return { added: jobs.length };
}

/** Where the demo jobs' check-in was recorded: a made-up point in South Jakarta. */
const demoJobLocation = { lat: -6.2615, lng: 106.8106 };

/**
 * Links each demo cleaner to their agency, with a name and a photo for the customer (T17, T28).
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, cleaners: { id: string, fullName: string, agencyId: string, photoUrl?: string | null }[] }} options
 */
export async function seedCleaners({ client, cleaners }) {
  await must(
    "cleaners",
    client.from("cleaners").upsert(
      cleaners.map(({ id, fullName, agencyId, photoUrl }) => ({ user_id: id, agency_id: agencyId, full_name: fullName, photo_url: photoUrl ?? null })),
      { onConflict: "user_id" },
    ),
  );
  return { cleaners: cleaners.length };
}

/**
 * Starts the demo's upcoming job over: paid, assigned, not checked in, starting a few minutes from now.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, customerId: string, job: { id: string, serviceId: string, areaId: string, agencyId: string, cleanerId: string, startsInMinutes: number, hours: number }, now?: Date }} options
 */
export async function seedUpcomingJob({ client, customerId, job, now = new Date() }) {
  const old = await must("old recording", client.from("recordings").select("file_path").eq("order_id", job.id));
  if (old.length > 0) await must("old file", client.storage.from(recordingsBucket).remove(old.map((row) => row.file_path)));
  await must("old upcoming job", client.from("orders").delete().eq("id", job.id));

  const startsAt = new Date(Math.ceil((now.getTime() + job.startsInMinutes * 60_000) / 60_000) * 60_000);
  const endsAt = new Date(startsAt.getTime() + job.hours * hourMs);
  const slot = await must(
    "upcoming window",
    client
      .from("availability_slots")
      // [UBAHAN OFFLINE] An upsert, so that seeding twice within the same minute (run.py seeds on every
      // start) reuses the window instead of failing on its unique key.
      .upsert(
        { agency_id: job.agencyId, area_id: job.areaId, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), capacity: 1, booked: 1 },
        { onConflict: "agency_id,area_id,starts_at" },
      )
      .select("id")
      .single(),
  );
  const service = await must("job's service", client.from("services").select("price_idr").eq("id", job.serviceId).single());
  await must(
    "upcoming job",
    client.from("orders").insert({
      id: job.id,
      customer_id: customerId,
      service_id: job.serviceId,
      area_id: job.areaId,
      agency_id: job.agencyId,
      slot_id: slot.id,
      starts_at: startsAt.toISOString(),
      ends_at: endsAt.toISOString(),
      address: demoJobAddress,
      contact_phone: demoJobPhone,
      price_idr: service.price_idr,
      stream_consent: true,
      status: "paid",
      created_at: bookedAt(startsAt, now),
      payment_result_at: now.toISOString(),
      cleaner_id: job.cleanerId,
    }),
  );
  return { startsAt: startsAt.toISOString() };
}

/**
 * Starts the live monitor's demo jobs over (M1): each a paid job of the demo customer that began a
 * little while ago, checked in, with a stream in the given status. Old runs' rows go first: a fee row
 * (if someone checked one out), the order (its stream goes with it) and its window. Each window
 * starts a few seconds past the minute, so it never meets a window of the seeded grid.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, customerId: string, jobs: readonly { id: string, serviceId: string, areaId: string, agencyId: string, cleanerId: string, status: "active" | "weak" | "disconnected", startedMinutesAgo: number, hours: number }[], now?: Date }} options
 */
export async function seedMonitorJobs({ client, customerId, jobs, now = new Date() }) {
  const ids = jobs.map((job) => job.id);
  const old = await must("old monitor jobs", client.from("orders").select("slot_id").in("id", ids));
  await must("old monitor fees", client.from("order_fees").delete().in("order_id", ids));
  await must("old monitor jobs", client.from("orders").delete().in("id", ids));
  if (old.length > 0) await must("old monitor windows", client.from("availability_slots").delete().in("id", old.map((row) => row.slot_id)));

  for (const [index, job] of jobs.entries()) {
    const checkedInAt = new Date(now.getTime() - job.startedMinutesAgo * 60_000);
    const startsAt = new Date(Math.floor((checkedInAt.getTime() - 10 * 60_000) / 60_000) * 60_000 + (index + 1) * 1000);
    const endsAt = new Date(startsAt.getTime() + job.hours * hourMs);
    const slot = await must(
      "monitor window",
      client
        .from("availability_slots")
        .insert({ agency_id: job.agencyId, area_id: job.areaId, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), capacity: 1, booked: 1 })
        .select("id")
        .single(),
    );
    const service = await must("monitor job's service", client.from("services").select("price_idr").eq("id", job.serviceId).single());
    await must(
      "monitor job",
      client.from("orders").insert({
        id: job.id,
        customer_id: customerId,
        service_id: job.serviceId,
        area_id: job.areaId,
        agency_id: job.agencyId,
        slot_id: slot.id,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        address: demoJobAddress,
        contact_phone: demoJobPhone,
        price_idr: service.price_idr,
        stream_consent: true,
        status: "paid",
        created_at: bookedAt(startsAt, startsAt),
        payment_result_at: startsAt.toISOString(),
        cleaner_id: job.cleanerId,
        checked_in_at: checkedInAt.toISOString(),
        check_in_lat: -6.2,
        check_in_lng: 106.82,
      }),
    );
    await must(
      "monitor stream",
      client.from("stream_sessions").insert({
        order_id: job.id,
        cleaner_id: job.cleanerId,
        agency_id: job.agencyId,
        status: job.status,
        started_at: checkedInAt.toISOString(),
        updated_at: now.toISOString(),
      }),
    );
  }
  return { jobs: jobs.length };
}

/**
 * Brings HomeKlin's FAQ entries up to date (T19); entries admin added are left alone.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient }} options
 */
export async function seedFaq({ client }) {
  await must(
    "FAQ",
    client.from("faq_entries").upsert(
      faqEntries.map((entry, index) => ({
        id: entry.id,
        question_id: entry.questionId,
        question_en: entry.questionEn,
        answer_id: entry.answerId,
        answer_en: entry.answerEn,
        keywords: entry.keywords,
        sort_order: index,
        is_published: true,
      })),
      { onConflict: "id" },
    ),
  );
  return { entries: faqEntries.length };
}

/**
 * Seeds 90 days of completed historical orders, their order_fees rows, and 12 weekly payouts
 * (11 paid, 1 pending). Fees from orders completed after the last full Sunday remain unassigned
 * ("Menunggu dibayarkan"). Safe to run again: all inserts are upserts with deterministic keys.
 *
 * @param {{ client: import("@supabase/supabase-js").SupabaseClient, agencyIds: Record<string, string>, cleanerIds: Record<string, string>, customerId: string, now?: Date }} options
 * @returns {Promise<{ ordersAdded: number, feesAdded: number, payoutsCreated: number }>}
 */
export async function seedPayouts({ client, agencyIds, cleanerIds, customerId, now = new Date() }) {
  const dayMs = 24 * 60 * 60 * 1000;
  const jakartaOffsetHours = 7;

  // Set payout_percent = 70 for both demo agencies
  for (const id of Object.values(agencyIds)) {
    await must("agency payout_percent", client.from("agencies").update({ payout_percent: PAYOUT_PERCENT_DEFAULT }).eq("id", id));
  }

  // Find last Sunday (most recent Sunday on or before today in UTC)
  const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const dowToday = new Date(todayUtcMs).getUTCDay(); // 0=Sun, 1=Mon...6=Sat
  const lastSundayMs = todayUtcMs - dowToday * dayMs;

  // 12 weekly periods (Mon-Sun):
  //   Weeks 1-11 (paid)   : lastSunday - 83 days (Mon) to lastSunday - 7 days (Sun)
  //   Week 12 (pending)   : lastSunday - 6 days (Mon) to lastSunday (Sun)
  //   After lastSunday    : unassigned fees (the current, incomplete week)
  const week1StartMs = lastSundayMs - 83 * dayMs;

  // Agency configs: each agency's areas and cleaners
  const agencyConfigs = [
    {
      key: "kilau-teratai",
      id: agencyIds["kilau-teratai"],
      areas: agencyAreas["kilau-teratai"],
      cleanerIds: ["petugas.yuliana", "petugas.teguh"].map((lp) => cleanerIds[lp]),
      agencyIndex: 0,
    },
    {
      key: "cemara-rapi",
      id: agencyIds["cemara-rapi"],
      areas: agencyAreas["cemara-rapi"],
      cleanerIds: ["petugas.ratna", "petugas.dimas"].map((lp) => cleanerIds[lp]),
      agencyIndex: 1,
    },
  ];

  // Track fee totals per (week, agency) in memory to avoid a re-query when creating payouts
  /** @type {Record<string, { totalFeeIdr: number, count: number, orderIds: string[] }>} */
  const weekStats = {};
  for (let w = 1; w <= 12; w++) {
    for (const ag of agencyConfigs) weekStats[`${w}|${ag.key}`] = { totalFeeIdr: 0, count: 0, orderIds: [] };
  }

  let ordersAdded = 0;
  let feesAdded = 0;

  // Generate one order per weekday per agency from week1Start through yesterday
  const endMs = todayUtcMs - dayMs;
  for (const agency of agencyConfigs) {
    let idx = 0;
    for (let dayStartMs = week1StartMs; dayStartMs <= endMs; dayStartMs += dayMs) {
      const dow = new Date(dayStartMs).getUTCDay(); // 0=Sun
      if (dow === 0) continue; // agencies do not work on Sundays

      const service = seedServices[idx % seedServices.length];
      const area = agency.areas[idx % agency.areas.length];
      const cleanerId = agency.cleanerIds[idx % agency.cleanerIds.length];

      // 08:00–10:00 Jakarta window; completed at 11:00 Jakarta
      const startsAt = new Date(dayStartMs + (8 - jakartaOffsetHours) * 3_600_000);
      const endsAt = new Date(dayStartMs + (10 - jakartaOffsetHours) * 3_600_000);
      const completedAt = new Date(dayStartMs + (11 - jakartaOffsetHours) * 3_600_000);

      // Fixed UUID: a1b0c1e2-{NNNN}-4000-8000-000000000000 (agencyIndex*1000 + orderIndex per agency)
      const orderNum = agency.agencyIndex * 1000 + idx;
      const orderId = `a1b0c1e2-${orderNum.toString(16).padStart(4, "0")}-4000-8000-000000000000`;

      const slot = await must(
        `historical slot ${orderId}`,
        client
          .from("availability_slots")
          .upsert(
            { agency_id: agency.id, area_id: area, starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString(), capacity: 2, booked: 1 },
            { onConflict: "agency_id,area_id,starts_at" },
          )
          .select("id")
          .single(),
      );

      await must(
        `historical order ${orderId}`,
        client.from("orders").upsert(
          {
            id: orderId,
            customer_id: customerId,
            service_id: service.id,
            area_id: area,
            agency_id: agency.id,
            slot_id: slot.id,
            starts_at: startsAt.toISOString(),
            ends_at: endsAt.toISOString(),
            address: demoJobAddress,
            contact_phone: demoJobPhone,
            price_idr: service.priceIdr,
            stream_consent: true,
            status: "paid",
            created_at: bookedAt(startsAt, startsAt),
            payment_result_at: startsAt.toISOString(),
            cleaner_id: cleanerId,
            checked_in_at: startsAt.toISOString(),
            check_in_lat: demoJobLocation.lat,
            check_in_lng: demoJobLocation.lng,
            completed_at: completedAt.toISOString(),
          },
          { onConflict: "id" },
        ),
      );

      const feeIdr = Math.round((service.priceIdr * PAYOUT_PERCENT_DEFAULT) / 100);
      await must(
        `historical fee ${orderId}`,
        client.from("order_fees").upsert(
          { order_id: orderId, agency_id: agency.id, price_idr: service.priceIdr, percent: PAYOUT_PERCENT_DEFAULT, fee_idr: feeIdr },
          { onConflict: "order_id" },
        ),
      );

      ordersAdded++;
      feesAdded++;

      // Record which week this order belongs to (days after lastSunday are unassigned)
      if (dayStartMs > lastSundayMs) {
        // Current (incomplete) week: fees remain unassigned
      } else {
        for (let w = 1; w <= 12; w++) {
          const periodEndMs = lastSundayMs - (12 - w) * 7 * dayMs;
          const periodStartMs = periodEndMs - 6 * dayMs;
          if (dayStartMs >= periodStartMs && dayStartMs <= periodEndMs) {
            weekStats[`${w}|${agency.key}`].totalFeeIdr += feeIdr;
            weekStats[`${w}|${agency.key}`].count++;
            weekStats[`${w}|${agency.key}`].orderIds.push(orderId);
            break;
          }
        }
      }

      idx++;
    }
  }

  // Create weekly payouts and link fees
  const toIsoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
  let payoutsCreated = 0;

  for (const agency of agencyConfigs) {
    for (let w = 1; w <= 12; w++) {
      const stats = weekStats[`${w}|${agency.key}`];
      if (stats.count === 0) continue;

      const periodEndMs = lastSundayMs - (12 - w) * 7 * dayMs;
      const periodStartMs = periodEndMs - 6 * dayMs;
      const isLastWeek = w === 12;

      // Upsert the payout; leave existing rows untouched (ignoreDuplicates) to preserve any
      // manual mark_payout_paid calls between seed runs
      await must(
        `payout week ${w} ${agency.key}`,
        client.from("payouts").upsert(
          {
            agency_id: agency.id,
            period_start: toIsoDate(periodStartMs),
            period_end: toIsoDate(periodEndMs),
            amount_idr: stats.totalFeeIdr,
            jobs_count: stats.count,
            status: isLastWeek ? "pending" : "paid",
            payout_date: toIsoDate(periodEndMs + dayMs),
            paid_at: isLastWeek ? null : now.toISOString(),
          },
          { onConflict: "agency_id,period_start,period_end", ignoreDuplicates: true },
        ),
      );
      payoutsCreated++;

      // Get the payout's id (created above or already existing)
      const payoutRow = await must(
        `payout id week ${w} ${agency.key}`,
        client.from("payouts").select("id, paid_reference").eq("agency_id", agency.id).eq("period_start", toIsoDate(periodStartMs)).eq("period_end", toIsoDate(periodEndMs)).single(),
      );

      // Set paid_reference on first run only (is null until set here)
      if (!isLastWeek && !payoutRow.paid_reference) {
        await must(
          `payout reference week ${w} ${agency.key}`,
          client
            .from("payouts")
            .update({ paid_reference: `DEMO-${payoutRow.id.slice(0, 8).toUpperCase()}` })
            .eq("id", payoutRow.id),
        );
      }

      // Link fees to payout (idempotent: .is("payout_id", null) skips already-linked rows)
      if (stats.orderIds.length > 0) {
        await must(
          `link fees week ${w} ${agency.key}`,
          client.from("order_fees").update({ payout_id: payoutRow.id }).in("order_id", stats.orderIds).is("payout_id", null),
        );
      }
    }
  }

  return { ordersAdded, feesAdded, payoutsCreated };
}

/**
 * The clips in the local, git-ignored clips folder, ready for uploadClips. [UBAHAN OFFLINE] Without
 * any, the demo clip that ships with the project (local/assets) is used, so recordings
 * can be replayed on a fresh checkout.
 */
/** The second demo customer (fictional, local target only): created like the other demo users, never taken over. */
async function seedRiskCustomer(client, password) {
  const user = { email: DIMAS_EMAIL, role: "customer", fullName: DIMAS_NAME };
  const existing = (await listAllUsers(client)).find((account) => account.email?.toLowerCase() === DIMAS_EMAIL);
  if (existing && existing.app_metadata?.[SEED_MARKER] !== true) {
    throw new Error(`${DIMAS_EMAIL} is registered, but not by this seed. Nothing was changed for it.`);
  }
  const id = existing ? await updateAccount(client, existing.id, user, password) : await createAccount(client, user, password);
  await setProfile(client, id, user);
  console.log(`  ${(existing ? "updated" : "created").padEnd(8)} customer  ${DIMAS_EMAIL.padEnd(30)} ${DIMAS_NAME}`);
  return { id, email: DIMAS_EMAIL };
}

function localClips() {
  for (const directory of [clipsDirectory, "local/assets"]) {
    if (!existsSync(directory)) continue;
    const found = clipFiles(readdirSync(directory)).map(({ source, name, contentType }) => ({
      name,
      contentType,
      bytes: readFileSync(`${directory}/${source}`),
    }));
    if (found.length > 0) return found;
  }
  return [];
}

async function main() {
  // [UBAHAN OFFLINE] The local target never reads .env (it may hold live keys): run.py sets what it needs.
  if (process.argv[2] !== "local" && existsSync(".env")) process.loadEnvFile(".env");
  const target = seedTarget(process.argv[2], process.env);
  const client = createClient(target.url, target.secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  console.log(`Seeding the demo users into the ${target.name} project ...`);
  const results = await seed({
    client,
    password: target.password,
    onResult: ({ status, role, email, fullName }) =>
      console.log(`  ${status.padEnd(8)} ${role.padEnd(9)} ${email.padEnd(30)} ${fullName}`),
  });
  const created = results.filter((result) => result.status === "created").length;
  console.log(
    `Users: ${created} created, ${results.length - created} updated. ` +
      `Every demo user signs in with ${target.passwordVariable} from .env.`,
  );

  // The agency users seeded above are the sign-in accounts of the partner agencies.
  const agencyUserIds = Object.fromEntries(
    results.filter((result) => result.role === "agency" && result.agency).map((result) => [result.agency, result.id]),
  );
  const catalog = await seedCatalog({ client, agencyUserIds });
  console.log(
    `Catalog: ${catalog.areas} areas, ${catalog.servicesAdded} services added (existing ones kept), ` +
      `${catalog.agencies} agencies, ${catalog.windowsAdded} new arrival windows.`,
  );

  const clips = await uploadClips({ client, files: localClips() });
  const customer = results.find((result) => result.role === "customer");
  if (!customer) throw new Error("The demo customer was not seeded.");
  const rows = await must("agencies", client.from("agencies").select("id, key"));
  const agencyIdOf = (agency) => {
    const row = rows.find((entry) => entry.key === agency);
    if (!row) throw new Error(`The agency ${agency} was not saved.`);
    return row.id;
  };
  const cleanerIdOf = (localPart) => {
    const found = results.find((result) => result.role === "cleaner" && result.email.startsWith(`${localPart}@`));
    if (!found) throw new Error(`The demo cleaner ${localPart} was not seeded.`);
    return found.id;
  };
  const cleaners = results
    .filter((result) => result.role === "cleaner" && result.agency)
    .map((result) => ({
      id: result.id,
      fullName: result.fullName,
      agencyId: agencyIdOf(result.agency),
      photoUrl: cleanerPhotos[result.email.split("@")[0]] ?? null,
    }));
  await seedCleaners({ client, cleaners });
  const faq = await seedFaq({ client });
  console.log(`FAQ: ${faq.entries} entries up to date.`);
  console.log(`Cleaners: ${cleaners.length} linked to their agencies.`);

  const agencyIds = { "kilau-teratai": agencyIdOf("kilau-teratai"), "cemara-rapi": agencyIdOf("cemara-rapi") };
  const cleanerIdMap = {
    "petugas.yuliana": cleanerIdOf("petugas.yuliana"),
    "petugas.teguh": cleanerIdOf("petugas.teguh"),
    "petugas.ratna": cleanerIdOf("petugas.ratna"),
    "petugas.dimas": cleanerIdOf("petugas.dimas"),
  };
  const payoutsResult = await seedPayouts({ client, agencyIds, cleanerIds: cleanerIdMap, customerId: customer.id });
  console.log(`Payouts: ${payoutsResult.ordersAdded} historical orders, ${payoutsResult.feesAdded} fees, ${payoutsResult.payoutsCreated} payouts created or kept.`);

  const jobs = demoJobs.map(({ agency, cleaner, ...job }) => ({ ...job, agencyId: agencyIdOf(agency), cleanerId: cleanerIdOf(cleaner) }));
  const completed = await seedCompletedJobs({ client, customerId: customer.id, jobs });
  const { agency: todayAgency, cleaner: todayCleaner, ...today } = todayJob;
  const upcoming = await seedUpcomingJob({
    client,
    customerId: customer.id,
    job: { ...today, agencyId: agencyIdOf(todayAgency), cleanerId: cleanerIdOf(todayCleaner) },
  });
  console.log(`Upcoming demo job for ${todayCleaner}: starts ${upcoming.startsAt} (check-in opens 15 minutes before).`);
  const monitor = await seedMonitorJobs({
    client,
    customerId: customer.id,
    jobs: monitorJobs.map(({ agency, cleaner, ...job }) => ({ ...job, agencyId: agencyIdOf(agency), cleanerId: cleanerIdOf(cleaner) })),
  });
  console.log(`Live monitor: ${monitor.jobs} jobs in progress with a stream (seed again before a demo to start them over).`);
  if (target.name === "local") {
    const dimas = await seedRiskCustomer(client, target.password);
    const admin = results.find((result) => result.role === "admin");
    const risk = await seedRiskDemo({
      client,
      customer,
      dimas,
      adminId: admin?.id,
      fraudUrl: process.env.FRAUD_URL,
      resetOnly: process.argv.includes("--reset-risk-only"),
    });
    console.log(
      `Risk demo: ${risk.nadia} assessments for the established customer, ${risk.dimas} for ${DIMAS_EMAIL}` +
        (risk.skipped > 0 ? ` (${risk.skipped} skipped: the fraud service was not reachable)` : "") +
        ". All labelled seed.",
    );
  }
  console.log(
    `Clips: ${clips.added} added, ${clips.kept} already there. Completed jobs with a recording: ${completed.added}` +
      (completed.added === 0 ? ` (no clips yet: put .mp4 or .webm files in ${clipsDirectory}/ and seed again).` : "."),
  );
}

// No top-level await: Playwright loads this file with require() (e2e/setup/catalog.setup.ts), which
// cannot load a module that awaits at its top level.
if (import.meta.main) {
  main().catch((error) => {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
