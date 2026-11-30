// A GoTrue subset (Supabase Auth): sign-up, password and refresh-token sign-in, emailed 6-digit codes
// and link tokens, user and admin endpoints. Same JSON shapes and error codes as the hosted service,
// so supabase-js and @supabase/ssr work unchanged. Emails go to the local mailbox (inbox.mjs).
import { createHash, createHmac, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { signJwt } from "./jwt.mjs";

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

export class AuthError extends Error {
  constructor(status, errorCode, message, extra = {}) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
    this.extra = extra;
  }
}

const ok = (body, status = 200, headers = {}) => ({ status, headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });

// ------------------------------------------------------------------ passwords (scrypt)

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const scryptAsync = (password, salt, options) =>
  new Promise((resolve, reject) => scrypt(password, salt, options.keylen, { N: options.N, r: options.r, p: options.p }, (e, key) => (e ? reject(e) : resolve(key))));

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password.normalize("NFKC"), salt, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function checkPassword(password, stored) {
  const parts = String(stored ?? "").split("$");
  if (parts[0] !== "scrypt" || parts.length !== 4) return false;
  const salt = Buffer.from(parts[2], "base64url");
  const expected = Buffer.from(parts[3], "base64url");
  const key = await scryptAsync(password.normalize("NFKC"), salt, { ...SCRYPT, N: Number(parts[1]) });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

const DUMMY_HASH = hashPassword("not-a-real-password");

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

// ------------------------------------------------------------------ the service

/**
 * @param {{ gw: import("./db.mjs").Gateway, signing: object, jwtSecret: string, issuer: string, siteUrl: string,
 *   sendMail: (mail: object) => Promise<void>, autoconfirm?: boolean, emailCooldownSeconds?: number,
 *   rateLimit?: { max: number, windowMs: number }, jwtExpirySeconds?: number }} options
 */
export function createAuth(options) {
  const { gw, signing, jwtSecret, issuer, siteUrl, sendMail } = options;
  const autoconfirm = options.autoconfirm ?? false;
  const cooldown = options.emailCooldownSeconds ?? 60;
  const rate = options.rateLimit ?? { max: 150, windowMs: 300_000 };
  const jwtExpiry = options.jwtExpirySeconds ?? 3600;
  const codeLifetimeMs = 3_600_000;
  const hits = new Map();

  const codeHash = (code, email) => createHmac("sha256", jwtSecret).update(`${email}:${code}`).digest("hex");

  function limit(ip, bucket) {
    if (!rate.max) return;
    const now = Date.now();
    const key = `${bucket}:${ip}`;
    const recent = (hits.get(key) ?? []).filter((t) => now - t < rate.windowMs);
    if (recent.length >= rate.max) throw new AuthError(429, "over_request_rate_limit", "Request rate limit reached");
    recent.push(now);
    hits.set(key, recent);
  }

  // ---------------------------------------------------------------- shapes

  async function identitiesOf(q, userId) {
    const rows = await q("select * from auth.identities where user_id = $1 order by created_at", [userId]);
    return rows.map((row) => ({
      identity_id: row.id,
      id: row.provider_id,
      user_id: row.user_id,
      identity_data: row.identity_data,
      provider: row.provider,
      last_sign_in_at: row.last_sign_in_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      email: row.email,
    }));
  }

  function userShape(row, identities) {
    return {
      id: row.id,
      aud: row.aud,
      role: row.role,
      email: row.email,
      email_confirmed_at: row.email_confirmed_at,
      phone: row.phone ?? "",
      confirmation_sent_at: row.confirmation_sent_at ?? undefined,
      confirmed_at: row.confirmed_at ?? row.email_confirmed_at,
      last_sign_in_at: row.last_sign_in_at,
      app_metadata: row.raw_app_meta_data ?? {},
      user_metadata: row.raw_user_meta_data ?? {},
      identities,
      created_at: row.created_at,
      updated_at: row.updated_at,
      is_anonymous: row.is_anonymous,
    };
  }

  async function userById(q, id) {
    const rows = await q("select * from auth.users where id = $1", [id]);
    return rows[0] ?? null;
  }
  async function userByEmail(q, email) {
    const rows = await q("select * from auth.users where lower(email) = lower($1)", [email]);
    return rows[0] ?? null;
  }
  async function fullUser(q, row) {
    return userShape(row, await identitiesOf(q, row.id));
  }

  // ---------------------------------------------------------------- sessions and tokens

  function accessToken(row, sessionId, method) {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuer,
      aud: row.aud ?? "authenticated",
      exp: now + jwtExpiry,
      iat: now,
      sub: row.id,
      role: row.role ?? "authenticated",
      aal: "aal1",
      session_id: sessionId,
      email: row.email ?? "",
      phone: row.phone ?? "",
      app_metadata: row.raw_app_meta_data ?? {},
      user_metadata: row.raw_user_meta_data ?? {},
      amr: [{ method, timestamp: now }],
      is_anonymous: row.is_anonymous,
    };
    return { token: signJwt(claims, { key: signing }), expiresAt: claims.exp };
  }

  async function sessionResponse(q, row, { method, sessionId, refreshToken }) {
    if (!sessionId) {
      sessionId = randomUUID();
      await q("insert into auth.sessions (id, user_id) values ($1, $2)", [sessionId, row.id]);
    }
    if (!refreshToken) {
      refreshToken = randomBytes(9).toString("base64url");
      await q("insert into auth.refresh_tokens (token, user_id, session_id) values ($1, $2, $3)", [refreshToken, row.id, sessionId]);
    }
    const { token, expiresAt } = accessToken(row, sessionId, method);
    return {
      access_token: token,
      token_type: "bearer",
      expires_in: jwtExpiry,
      expires_at: expiresAt,
      refresh_token: refreshToken,
      user: await fullUser(q, row),
    };
  }

  async function startSession(q, row, method) {
    await q("update auth.users set last_sign_in_at = now() where id = $1", [row.id]);
    const fresh = await userById(q, row.id);
    return sessionResponse(q, fresh, { method });
  }

  // ---------------------------------------------------------------- codes and emails

  function mailFor(kind, email, code, link) {
    const subjects = {
      signup: "Kode konfirmasi HomeKlin / Your HomeKlin confirmation code",
      magiclink: "Kode masuk HomeKlin / Your HomeKlin sign-in code",
      recovery: "Kode atur ulang kata sandi HomeKlin / Your HomeKlin reset code",
      invite: "Undangan HomeKlin / Your HomeKlin invitation",
    };
    const lead = {
      signup: "Masukkan kode ini untuk mengonfirmasi email Anda. / Enter this code to confirm your email.",
      magiclink: "Masukkan kode ini untuk masuk. / Enter this code to sign in.",
      recovery: "Masukkan kode ini untuk mengatur ulang kata sandi. / Enter this code to reset your password.",
      invite: "Masukkan kode ini untuk menerima undangan. / Enter this code to accept the invitation.",
    };
    const text = `${lead[kind] ?? lead.magiclink}\n\n${code}\n\nBerlaku 1 jam. / Valid for 1 hour.\n${link}\n`;
    return { kind, to: email, subject: subjects[kind] ?? subjects.magiclink, text, code };
  }

  /** Issues a fresh code (older unused ones of the user stop working, as in GoTrue). Returns the secrets. */
  async function issueCode(q, userRow, kind, redirectTo) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const email = userRow.email;
    const hashedToken = sha256(`${randomBytes(16).toString("hex")}:${email}:${code}`);
    await q("update auth.one_time_tokens set consumed_at = now() where user_id = $1 and consumed_at is null", [userRow.id]);
    await q(
      "insert into auth.one_time_tokens (user_id, kind, email, code_hash, token_hash, expires_at) values ($1, $2, $3, $4, $5, now() + ($6 || ' milliseconds')::interval)",
      [userRow.id, kind, email.toLowerCase(), codeHash(code, email.toLowerCase()), hashedToken, String(codeLifetimeMs)],
    );
    const actionLink = `${issuer}/verify?token=${hashedToken}&type=${kind}&redirect_to=${encodeURIComponent(redirectTo ?? siteUrl)}`;
    return { code, hashedToken, actionLink };
  }

  async function assertCooldown(q, userRow) {
    if (!cooldown) return;
    const rows = await q(
      "select extract(epoch from (now() - max(created_at)))::float as age from auth.one_time_tokens where user_id = $1",
      [userRow.id],
    );
    const age = rows[0]?.age;
    if (age != null && age < cooldown) {
      throw new AuthError(429, "over_email_send_rate_limit", `For security purposes, you can only request this after ${Math.ceil(cooldown - age)} seconds.`);
    }
  }

  async function emailCode(q, userRow, kind, redirectTo) {
    const issued = await issueCode(q, userRow, kind, redirectTo);
    await sendMail(q, mailFor(kind, userRow.email, issued.code, issued.actionLink));
    if (kind === "signup") await q("update auth.users set confirmation_sent_at = now() where id = $1", [userRow.id]);
    return issued;
  }

  // ---------------------------------------------------------------- creating users

  function validEmail(email) {
    return typeof email === "string" && email.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email);
  }
  function checkPasswordRules(password) {
    if (typeof password !== "string" || password.length < 6) {
      throw new AuthError(422, "weak_password", "Password should be at least 6 characters.", { weak_password: { reasons: ["length"] } });
    }
    if (Buffer.byteLength(password) > 72) throw new AuthError(422, "weak_password", "Password cannot be longer than 72 bytes.", { weak_password: { reasons: ["length"] } });
  }

  async function createUserRow(q, { email, password, confirmed, userMeta = {}, appMeta = {}, phone = null, role = "authenticated" }) {
    const hash = password ? await hashPassword(password) : null;
    const id = randomUUID();
    const meta = { provider: "email", providers: ["email"], ...appMeta };
    await q(
      `insert into auth.users (id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, phone)
       values ($1, 'authenticated', $2, $3, $4, $5, $6::text::jsonb, $7::text::jsonb, $8)`,
      [id, role, email.toLowerCase(), hash, confirmed ? new Date().toISOString() : null, JSON.stringify(meta), JSON.stringify(userMeta), phone],
    );
    await q(
      `insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at)
       values ($1, $2, $3::text::jsonb, 'email', now())`,
      [id, id, JSON.stringify({ sub: id, email: email.toLowerCase(), email_verified: Boolean(confirmed), phone_verified: false })],
    );
    return userById(q, id);
  }

  // ---------------------------------------------------------------- endpoints

  const body = (request) => {
    if (!request.body || request.body.length === 0) return {};
    try {
      const parsed = JSON.parse(request.body.toString("utf8"));
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      throw new AuthError(400, "bad_json", "Could not parse request body as JSON");
    }
  };

  const routes = {};

  routes["POST /signup"] = async (request) => {
    limit(request.ip, "signup");
    const input = body(request);
    const email = String(input.email ?? "").trim().toLowerCase();
    if (!validEmail(email)) throw new AuthError(400, "email_address_invalid", `Email address "${email}" is invalid`);
    checkPasswordRules(input.password);
    const redirectTo = request.searchParams.get("redirect_to") ?? undefined;
    const result = await gw.run(null, async (q) => {
      const existing = await userByEmail(q, email);
      if (existing) {
        if (existing.email_confirmed_at) {
          // Hosted Supabase hides that the address is taken: a user without identities, no email.
          const fake = userShape({ ...existing, id: randomUUID(), raw_user_meta_data: input.data ?? {}, email_confirmed_at: null, last_sign_in_at: null }, []);
          return { kind: "user", value: fake };
        }
        await assertCooldown(q, existing);
        await emailCode(q, existing, "signup", redirectTo);
        return { kind: "user", value: await fullUser(q, await userById(q, existing.id)) };
      }
      const row = await createUserRow(q, { email, password: input.password, confirmed: autoconfirm, userMeta: input.data ?? {} });
      if (autoconfirm) return { kind: "session", value: await startSession(q, row, "password") };
      await emailCode(q, row, "signup", redirectTo);
      return { kind: "user", value: await fullUser(q, await userById(q, row.id)) };
    });
    return ok(result.value);
  };

  routes["POST /token"] = async (request) => {
    limit(request.ip, "token");
    const grant = request.searchParams.get("grant_type");
    const input = body(request);
    if (grant === "password") {
      const email = String(input.email ?? "").trim().toLowerCase();
      const password = typeof input.password === "string" ? input.password : "";
      if (!email || !password) throw new AuthError(400, "validation_failed", "Missing email or password");
      const row = await gw.run(null, async (q) => userByEmail(q, email));
      const good = row ? await checkPassword(password, row.encrypted_password) : (await checkPassword(password, await DUMMY_HASH), false);
      if (!row || !good) throw new AuthError(400, "invalid_credentials", "Invalid login credentials");
      if (!row.email_confirmed_at) throw new AuthError(400, "email_not_confirmed", "Email not confirmed");
      if (row.banned_until && new Date(row.banned_until) > new Date()) throw new AuthError(400, "user_banned", "User is banned");
      return ok(await gw.run(null, (q) => startSession(q, row, "password")));
    }
    if (grant === "refresh_token") {
      const token = String(input.refresh_token ?? "");
      return ok(await gw.run(null, async (q) => {
        const rows = await q("select * from auth.refresh_tokens where token = $1", [token]);
        const found = rows[0];
        if (!found) throw new AuthError(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
        const session = (await q("select id from auth.sessions where id = $1", [found.session_id]))[0];
        if (!session) throw new AuthError(400, "session_not_found", "Invalid Refresh Token: Session Not Found");
        const user = await userById(q, found.user_id);
        if (!user) throw new AuthError(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
        if (found.revoked) {
          // A token used again within 10 seconds of its rotation (two requests racing with the same
          // cookie) gets the token that replaced it; anything later is a replay.
          const child = (await q("select * from auth.refresh_tokens where parent = $1 and created_at > now() - interval '10 seconds' limit 1", [token]))[0];
          if (!child) throw new AuthError(400, "refresh_token_already_used", "Invalid Refresh Token: Already Used");
          return sessionResponse(q, user, { method: "token", sessionId: found.session_id, refreshToken: child.token });
        }
        await q("update auth.refresh_tokens set revoked = true, updated_at = now() where id = $1", [found.id]);
        const next = randomBytes(9).toString("base64url");
        await q("insert into auth.refresh_tokens (token, user_id, session_id, parent) values ($1, $2, $3, $4)", [next, user.id, found.session_id, token]);
        await q("update auth.sessions set updated_at = now() where id = $1", [found.session_id]);
        return sessionResponse(q, user, { method: "token", sessionId: found.session_id, refreshToken: next });
      }));
    }
    throw new AuthError(400, "unsupported_grant_type", "unsupported_grant_type");
  };

  routes["POST /otp"] = async (request) => {
    limit(request.ip, "otp");
    const input = body(request);
    const email = String(input.email ?? "").trim().toLowerCase();
    if (!validEmail(email)) throw new AuthError(400, "email_address_invalid", `Email address "${email}" is invalid`);
    const createUser = input.create_user !== false;
    const redirectTo = request.searchParams.get("redirect_to") ?? undefined;
    await gw.run(null, async (q) => {
      let row = await userByEmail(q, email);
      if (!row) {
        if (!createUser) throw new AuthError(422, "otp_disabled", "Signups not allowed for otp");
        row = await createUserRow(q, { email, password: null, confirmed: false, userMeta: input.data ?? {} });
        await emailCode(q, row, "signup", redirectTo);
        return;
      }
      await assertCooldown(q, row);
      await emailCode(q, row, row.email_confirmed_at ? "magiclink" : "signup", redirectTo);
    });
    return ok({});
  };

  routes["POST /resend"] = async (request) => {
    limit(request.ip, "otp");
    const input = body(request);
    const email = String(input.email ?? "").trim().toLowerCase();
    if (!validEmail(email)) throw new AuthError(400, "email_address_invalid", `Email address "${email}" is invalid`);
    await gw.run(null, async (q) => {
      const row = await userByEmail(q, email);
      // Like the hosted service: say nothing about unknown or already confirmed addresses.
      if (!row || row.email_confirmed_at) return;
      await assertCooldown(q, row);
      await emailCode(q, row, "signup", request.searchParams.get("redirect_to") ?? undefined);
    });
    return ok({ message_id: randomUUID() });
  };

  routes["POST /recover"] = async (request) => {
    limit(request.ip, "otp");
    const email = String(body(request).email ?? "").trim().toLowerCase();
    await gw.run(null, async (q) => {
      const row = email ? await userByEmail(q, email) : null;
      if (!row) return;
      await assertCooldown(q, row);
      await emailCode(q, row, "recovery");
    });
    return ok({});
  };

  async function consumeCode(q, { email, token, tokenHash }) {
    let row;
    if (tokenHash) {
      row = (await q("select * from auth.one_time_tokens where token_hash = $1 and consumed_at is null and expires_at > now() and attempts < 5", [String(tokenHash)]))[0];
    } else {
      const lower = String(email ?? "").trim().toLowerCase();
      const user = lower ? await userByEmail(q, lower) : null;
      if (user) {
        row = (await q("select * from auth.one_time_tokens where user_id = $1 and consumed_at is null and expires_at > now() and attempts < 5 order by created_at desc limit 1", [user.id]))[0];
        if (row && row.code_hash !== codeHash(String(token ?? ""), lower)) {
          await q("update auth.one_time_tokens set attempts = attempts + 1 where id = $1", [row.id]);
          row = null;
        }
      }
    }
    if (!row) throw new AuthError(403, "otp_expired", "Token has expired or is invalid");
    await q("update auth.one_time_tokens set consumed_at = now() where id = $1", [row.id]);
    const user = await userById(q, row.user_id);
    if (!user) throw new AuthError(403, "otp_expired", "Token has expired or is invalid");
    await q("update auth.users set email_confirmed_at = coalesce(email_confirmed_at, now()), updated_at = now() where id = $1", [user.id]);
    await q("update auth.identities set identity_data = jsonb_set(identity_data, '{email_verified}', 'true') where user_id = $1", [user.id]);
    return user;
  }

  routes["POST /verify"] = async (request) => {
    limit(request.ip, "verify");
    const input = body(request);
    return ok(await gw.run(null, async (q) => {
      const user = await consumeCode(q, { email: input.email, token: input.token, tokenHash: input.token_hash });
      return startSession(q, user, "otp");
    }));
  };

  routes["GET /verify"] = async (request) => {
    limit(request.ip, "verify");
    const target = request.searchParams.get("redirect_to") || siteUrl;
    const redirect = (fragment) => ({ status: 303, headers: { location: `${target}#${fragment}` }, body: null });
    try {
      const session = await gw.run(null, async (q) => {
        const user = await consumeCode(q, { tokenHash: request.searchParams.get("token") });
        return startSession(q, user, "otp");
      });
      const type = request.searchParams.get("type") ?? "magiclink";
      return redirect(new URLSearchParams({ access_token: session.access_token, expires_at: String(session.expires_at), expires_in: String(session.expires_in), refresh_token: session.refresh_token, token_type: "bearer", type }).toString());
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      return redirect(new URLSearchParams({ error: "access_denied", error_code: error.errorCode, error_description: error.message }).toString());
    }
  };

  async function userFromToken(request) {
    const identity = request.identity;
    if (identity.kind !== "user") throw new AuthError(401, "no_authorization", "This endpoint requires a Bearer token");
    const row = await gw.run(null, async (q) => {
      const user = await userById(q, identity.claims.sub);
      if (!user) throw new AuthError(403, "user_not_found", "User from sub claim in JWT does not exist");
      if (identity.claims.session_id) {
        const session = (await q("select id from auth.sessions where id = $1", [identity.claims.session_id]))[0];
        if (!session) throw new AuthError(403, "session_not_found", "Session from session_id claim in JWT does not exist");
      }
      return user;
    });
    return row;
  }

  routes["GET /user"] = async (request) => {
    const row = await userFromToken(request);
    return ok(await gw.run(null, (q) => fullUser(q, row)));
  };

  routes["PUT /user"] = async (request) => {
    const row = await userFromToken(request);
    const input = body(request);
    return ok(await gw.run(null, async (q) => {
      await applyUserUpdate(q, row, { password: input.password, user_metadata: input.data, email: input.email });
      return fullUser(q, await userById(q, row.id));
    }));
  };

  routes["POST /logout"] = async (request) => {
    const identity = request.identity;
    if (identity.kind !== "user") throw new AuthError(401, "no_authorization", "This endpoint requires a Bearer token");
    const scope = request.searchParams.get("scope") ?? "global";
    await gw.run(null, async (q) => {
      const { sub, session_id: sessionId } = identity.claims;
      if (scope === "global") await q("delete from auth.sessions where user_id = $1", [sub]);
      else if (scope === "others") await q("delete from auth.sessions where user_id = $1 and id <> $2", [sub, sessionId]);
      else await q("delete from auth.sessions where id = $1", [sessionId]);
    });
    return { status: 204, headers: {}, body: null };
  };

  routes["GET /settings"] = async () =>
    ok({
      external: { email: true, phone: false, anonymous_users: false, github: false, google: false },
      disable_signup: false,
      mailer_autoconfirm: autoconfirm,
      phone_autoconfirm: false,
      sms_provider: "",
      saml_enabled: false,
    });

  routes["GET /health"] = async () => ok({ version: "local", name: "HomeKlin local auth", description: "GoTrue-compatible local auth" });
  routes["GET /.well-known/jwks.json"] = async () => ok(signing.jwks, 200, { "cache-control": "public, max-age=600" });

  // ---------------------------------------------------------------- admin

  function requireAdmin(request) {
    if (request.identity.role !== "service_role") throw new AuthError(403, "not_admin", "User not allowed");
  }

  async function applyUserUpdate(q, row, input) {
    const sets = [];
    const params = [];
    const set = (sql, ...values) => {
      let text = sql;
      for (const value of values) {
        params.push(value);
        text = text.replace("?", `$${params.length}`);
      }
      sets.push(text);
    };
    let endSessions = false;
    if (input.password !== undefined && input.password !== null) {
      checkPasswordRules(input.password);
      set("encrypted_password = ?", await hashPassword(input.password));
      endSessions = true;
    }
    if (input.email !== undefined && input.email !== null && String(input.email).toLowerCase() !== row.email) {
      const email = String(input.email).trim().toLowerCase();
      if (!validEmail(email)) throw new AuthError(400, "email_address_invalid", `Email address "${email}" is invalid`);
      if (await userByEmail(q, email)) throw new AuthError(422, "email_exists", "A user with this email address has already been registered");
      set("email = ?", email);
      await q("update auth.identities set identity_data = jsonb_set(identity_data, '{email}', to_jsonb($2::text)) where user_id = $1", [row.id, email]);
    }
    if (input.email_confirm === true) set("email_confirmed_at = coalesce(email_confirmed_at, now())");
    if (input.email_confirm === false) set("email_confirmed_at = null");
    if (input.user_metadata && typeof input.user_metadata === "object") set("raw_user_meta_data = coalesce(raw_user_meta_data, '{}'::jsonb) || ?::text::jsonb", JSON.stringify(input.user_metadata));
    if (input.app_metadata && typeof input.app_metadata === "object") set("raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || ?::text::jsonb", JSON.stringify(input.app_metadata));
    if (input.phone !== undefined) set("phone = ?", input.phone || null);
    if (input.ban_duration !== undefined) {
      if (input.ban_duration === "none") set("banned_until = null");
      else {
        const match = /^(\d+)(h|m|s)$/.exec(String(input.ban_duration));
        if (!match) throw new AuthError(400, "validation_failed", "ban_duration is not valid");
        const seconds = Number(match[1]) * { h: 3600, m: 60, s: 1 }[match[2]];
        set("banned_until = ?", new Date(Date.now() + seconds * 1000).toISOString());
      }
    }
    if (sets.length === 0) return;
    params.push(row.id);
    await q(`update auth.users set ${sets.join(", ")}, updated_at = now() where id = $${params.length}`, params);
    if (endSessions) await q("delete from auth.sessions where user_id = $1", [row.id]);
  }

  routes["POST /admin/users"] = async (request) => {
    requireAdmin(request);
    const input = body(request);
    const email = String(input.email ?? "").trim().toLowerCase();
    if (!validEmail(email)) throw new AuthError(400, "email_address_invalid", `Email address "${email}" is invalid`);
    if (input.password) checkPasswordRules(input.password);
    return ok(await gw.run(null, async (q) => {
      if (await userByEmail(q, email)) throw new AuthError(422, "email_exists", "A user with this email address has already been registered");
      const row = await createUserRow(q, { email, password: input.password, confirmed: input.email_confirm === true, userMeta: input.user_metadata ?? {}, appMeta: input.app_metadata ?? {}, phone: input.phone ?? null });
      if (input.ban_duration) await applyUserUpdate(q, row, { ban_duration: input.ban_duration });
      return fullUser(q, await userById(q, row.id));
    }));
  };

  routes["GET /admin/users"] = async (request) => {
    requireAdmin(request);
    const page = Math.max(1, Number(request.searchParams.get("page") ?? 1) || 1);
    const perPage = Math.min(1000, Math.max(1, Number(request.searchParams.get("per_page") ?? 50) || 50));
    return gw.run(null, async (q) => {
      const total = Number((await q("select count(*)::int as n from auth.users"))[0].n);
      const rows = await q("select * from auth.users order by created_at desc, id limit $1 offset $2", [perPage, (page - 1) * perPage]);
      const users = [];
      for (const row of rows) users.push(await fullUser(q, row));
      const lastPage = Math.max(1, Math.ceil(total / perPage));
      const link = (n, rel) => `<${issuer}/admin/users?page=${n}&per_page=${perPage}>; rel="${rel}"`;
      const links = [];
      if (page < lastPage) links.push(link(page + 1, "next"));
      links.push(link(lastPage, "last"));
      return ok({ users, aud: "authenticated" }, 200, { "x-total-count": String(total), link: links.join(",") });
    });
  };

  const byId = (path) => /^\/admin\/users\/([0-9a-f-]{36})$/.exec(path)?.[1];

  routes["GET /admin/users/:id"] = async (request, id) => {
    requireAdmin(request);
    return ok(await gw.run(null, async (q) => {
      const row = await userById(q, id);
      if (!row) throw new AuthError(404, "user_not_found", "User not found");
      return fullUser(q, row);
    }));
  };
  routes["PUT /admin/users/:id"] = async (request, id) => {
    requireAdmin(request);
    const input = body(request);
    return ok(await gw.run(null, async (q) => {
      const row = await userById(q, id);
      if (!row) throw new AuthError(404, "user_not_found", "User not found");
      await applyUserUpdate(q, row, input);
      return fullUser(q, await userById(q, id));
    }));
  };
  routes["DELETE /admin/users/:id"] = async (request, id) => {
    requireAdmin(request);
    await gw.run(null, async (q) => {
      const row = await userById(q, id);
      if (!row) throw new AuthError(404, "user_not_found", "User not found");
      await q("delete from auth.users where id = $1", [id]);
    });
    return ok({});
  };

  routes["POST /admin/generate_link"] = async (request) => {
    requireAdmin(request);
    const input = body(request);
    const email = String(input.email ?? "").trim().toLowerCase();
    if (!validEmail(email)) throw new AuthError(400, "email_address_invalid", `Email address "${email}" is invalid`);
    const type = String(input.type ?? "magiclink");
    if (!["magiclink", "signup", "recovery", "invite"].includes(type)) throw new AuthError(400, "validation_failed", `Invalid type: ${type}`);
    const redirectTo = input.redirect_to ?? input.options?.redirect_to ?? siteUrl;
    return ok(await gw.run(null, async (q) => {
      let row = await userByEmail(q, email);
      if (type === "signup") {
        if (row) throw new AuthError(422, "email_exists", "A user with this email address has already been registered");
        checkPasswordRules(input.password);
        row = await createUserRow(q, { email, password: input.password, confirmed: false, userMeta: input.data ?? {} });
      } else if (!row) {
        if (type === "recovery") throw new AuthError(404, "user_not_found", "User not found");
        row = await createUserRow(q, { email, password: null, confirmed: false, userMeta: input.data ?? {} });
      }
      const kind = type === "magiclink" && !row.email_confirmed_at ? "signup" : type;
      const issued = await issueCode(q, row, kind, redirectTo);
      return {
        ...(await fullUser(q, await userById(q, row.id))),
        action_link: issued.actionLink,
        email_otp: issued.code,
        hashed_token: issued.hashedToken,
        verification_type: type,
        redirect_to: redirectTo,
      };
    }));
  };

  // ---------------------------------------------------------------- dispatch

  return {
    /** @param {{ method: string, path: string, searchParams: URLSearchParams, headers: object, body: Buffer, identity: object, ip: string }} request */
    async handle(request) {
      try {
        let route = routes[`${request.method} ${request.path}`];
        let id;
        if (!route) {
          id = byId(request.path);
          if (id) route = routes[`${request.method} /admin/users/:id`];
        }
        if (!route && request.method === "HEAD") route = routes[`GET ${request.path}`];
        if (!route) throw new AuthError(404, "not_found", "Path not found");
        return await route(request, id);
      } catch (error) {
        if (error instanceof AuthError) {
          return ok({ code: error.status, error_code: error.errorCode, msg: error.message, ...error.extra }, error.status);
        }
        return ok({ code: 500, error_code: "unexpected_failure", msg: error?.message ?? "Unexpected failure" }, 500);
      }
    },
  };
}
