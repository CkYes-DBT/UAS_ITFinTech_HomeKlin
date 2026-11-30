// JWTs for the local gateway: ES256 (own persisted key, public key at /auth/v1/.well-known/jwks.json so
// supabase-js getClaims() verifies tokens locally, as with the hosted service) and HS256 with LOCAL_JWT_SECRET.
import { createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const b64u = (input) => Buffer.from(input).toString("base64url");
const fromB64u = (text) => Buffer.from(text, "base64url");

/** Loads (or creates and persists) the ES256 key pair. `file` null keeps it in memory only. */
export function loadSigningKey(file) {
  if (file && existsSync(file)) {
    const jwk = JSON.parse(readFileSync(file, "utf8"));
    return fromPrivateJwk(jwk);
  }
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  jwk.kid = b64u(Buffer.from(jwk.x + jwk.y)).slice(0, 16);
  if (file) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(jwk), { mode: 0o600 });
  }
  return fromPrivateJwk(jwk);
}

function fromPrivateJwk(jwk) {
  const privateKey = createPrivateKey({ key: jwk, format: "jwk" });
  const publicKey = createPublicKey(privateKey);
  const { d: _d, ...pub } = jwk;
  return {
    kid: jwk.kid,
    privateKey,
    publicKey,
    jwks: { keys: [{ ...pub, alg: "ES256", use: "sig", key_ops: ["verify"], ext: true }] },
  };
}

export function signJwt(payload, { key, secret, alg = "ES256" }) {
  const header = alg === "ES256" ? { alg, typ: "JWT", kid: key.kid } : { alg: "HS256", typ: "JWT" };
  const data = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
  const signature =
    alg === "ES256"
      ? sign("sha256", Buffer.from(data), { key: key.privateKey, dsaEncoding: "ieee-p1363" })
      : createHmac("sha256", secret).update(data).digest();
  return `${data}.${b64u(signature)}`;
}

/** Verifies a token's signature and expiry. Returns the payload, or null for anything wrong. */
export function verifyJwt(token, { key, secret }) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(fromB64u(parts[0]).toString("utf8"));
    const data = Buffer.from(`${parts[0]}.${parts[1]}`);
    const signature = fromB64u(parts[2]);
    let ok = false;
    if (header.alg === "ES256" && key) {
      ok = verify("sha256", data, { key: key.publicKey, dsaEncoding: "ieee-p1363" }, signature);
    } else if (header.alg === "HS256" && secret) {
      const expected = createHmac("sha256", secret).update(data).digest();
      ok = expected.length === signature.length && timingSafeEqual(expected, signature);
    }
    if (!ok) return null;
    const payload = JSON.parse(fromB64u(parts[1]).toString("utf8"));
    if (typeof payload.exp === "number" && payload.exp * 1000 < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}
