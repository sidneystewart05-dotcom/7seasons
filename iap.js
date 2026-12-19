// Apple In-App Purchase verification (StoreKit 2 / App Store Server Notifications V2).
//
// StoreKit 2 transactions and server notifications arrive as JWS strings signed
// by Apple. The header carries the certificate chain (leaf → Apple WWDR
// intermediate → Apple Root CA - G3). We check that the chain ends at Apple's
// root (pinned by fingerprint), that each certificate is signed by the next and
// currently valid, and that the leaf signed the payload. No API key is needed.
const crypto = require("crypto");

const APPLE_ROOT_G3_SHA256 =
  "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

const BUNDLE_ID  = process.env.IOS_BUNDLE_ID || "com.sidneystewart.sevenseasons";
const PRODUCT_ID = process.env.IAP_PRODUCT_ID || "com.sidneystewart.sevenseasons.monthly";

function b64urlJSON(part) {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

function verifyAppleJWS(jws) {
  if (typeof jws !== "string") throw new Error("Missing signed data");
  const parts = jws.split(".");
  if (parts.length !== 3) throw new Error("Malformed JWS");
  const header = b64urlJSON(parts[0]);
  if (header.alg !== "ES256" || !Array.isArray(header.x5c) || header.x5c.length < 3)
    throw new Error("Unexpected JWS header");

  const certs = header.x5c.map(c => new crypto.X509Certificate(Buffer.from(c, "base64")));
  const root = certs[certs.length - 1];
  if (root.fingerprint256 !== APPLE_ROOT_G3_SHA256) throw new Error("Not signed by Apple");

  const now = Date.now();
  for (let i = 0; i < certs.length; i++) {
    const c = certs[i];
    if (now < Date.parse(c.validFrom) || now > Date.parse(c.validTo)) throw new Error("Certificate expired");
    const issuer = certs[Math.min(i + 1, certs.length - 1)];
    if (!c.verify(issuer.publicKey)) throw new Error("Broken certificate chain");
  }

  const ok = crypto.verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    { key: certs[0].publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(parts[2], "base64url")
  );
  if (!ok) throw new Error("Bad signature");
  return b64urlJSON(parts[1]);
}

// A verified StoreKit 2 transaction for our subscription → what we store.
function parseTransaction(jws) {
  const t = verifyAppleJWS(jws);
  if (t.bundleId !== BUNDLE_ID) throw new Error("Wrong app");
  if (t.productId !== PRODUCT_ID) throw new Error("Unknown product");
  return {
    originalTransactionId: String(t.originalTransactionId),
    expiresAt: t.expiresDate ? new Date(Number(t.expiresDate)) : null,
    revoked: !!t.revocationDate,
    environment: t.environment || "",
    appAccountToken: t.appAccountToken || null
  };
}

module.exports = { verifyAppleJWS, parseTransaction, BUNDLE_ID, PRODUCT_ID };
