// Cryptographic verification of Cloudflare Access assertions for the owner-only preview Worker.
//
// Access sits in front of preview.zarbang.ir, but the Worker still verifies the signed assertion on every request:
// trusting a header of unverified text, or a forwarded email header, would turn any origin-reachable request into an
// authenticated one. The verifier is deliberately strict and fail-closed: it requires RS256, a canonical single-label
// team-domain issuer, the configured audience, a bounded time window, a JWKS key matching the token's `kid`, and an
// `email` claim that appears verbatim in ACCESS_ALLOWED_EMAILS. Any missing configuration, network error, malformed
// payload, unknown key, bad signature or unlisted identity rejects the request, so a permissive Access policy on its
// own cannot widen the preview audience.
//
// Authorisation is folded into verification on purpose: no caller can check the signature and forget the allowlist.

export class AccessAuthError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const JWKS_TTL_MS = 5 * 60 * 1000;
const JWKS_REFRESH_GUARD_MS = 30 * 1000;
const JWKS_TIMEOUT_MS = 3000;
const CLOCK_SKEW_SECONDS = 30;
// Access mints a short-lived assertion per request, so a token that promises validity far beyond that window is
// either a misconfiguration or a long-lived credential worth replaying. Both are rejected.
const MAX_ASSERTION_LIFETIME_SECONDS = 60 * 60;
const MAX_ALLOWLIST_ENTRIES = 10;
const TEAM_DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/;
const EMAIL_PATTERN = /^[A-Za-z0-9._~%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.)+[A-Za-z]{2,}$/;
const defaultJwksCache = new Map();

function base64UrlBytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) return null;
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((value.length + 3) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch (_) {
    return null;
  }
}

function decodeJsonPart(part) {
  const bytes = base64UrlBytes(part);
  if (!bytes) return null;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch (_) {
    return null;
  }
}

function normalizeTeamDomain(raw) {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value) return null;
  // A pasted issuer is tolerated, but only as scheme plus host: a path, port, userinfo or query would silently
  // change which document is fetched and which issuer is accepted.
  value = value.replace(/^https?:\/\//i, '');
  if (/[/\\?#@:]/.test(value)) return null;
  value = value.toLowerCase();
  if (value.length > 253) return null;
  // Access team issuers are one label under cloudflareaccess.com. Pinning that exact shape prevents an env mistake
  // from turning the verifier into an arbitrary outbound fetcher or a trust anchor for another team's keys.
  if (!TEAM_DOMAIN_PATTERN.test(value)) return null;
  return value;
}

function allowedIdentities(env) {
  const raw = env && typeof env.ACCESS_ALLOWED_EMAILS === 'string' ? env.ACCESS_ALLOWED_EMAILS.trim() : '';
  if (!raw) return null;
  const entries = raw.split(',').map((entry) => entry.trim()).filter((entry) => entry);
  if (!entries.length || entries.length > MAX_ALLOWLIST_ENTRIES) return null;
  // One malformed entry fails the whole list rather than being ignored: a typo must not quietly widen or narrow
  // who can reach the preview.
  for (const entry of entries) {
    if (!EMAIL_PATTERN.test(entry)) return null;
  }
  return new Set(entries.map((entry) => entry.toLowerCase()));
}

function expectedAudience(env) {
  const value = env && typeof env.ACCESS_AUD === 'string' ? env.ACCESS_AUD.trim() : '';
  return value || null;
}

function audienceMatches(claim, expected) {
  if (typeof claim === 'string') return claim === expected;
  if (Array.isArray(claim)) return claim.some((item) => typeof item === 'string' && item === expected);
  return false;
}

async function fetchJwks(jwksUrl, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(jwksUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(JWKS_TIMEOUT_MS)
    });
  } catch (_) {
    throw new AccessAuthError(503, 'Access signing keys are unavailable');
  }
  if (!response || !response.ok) throw new AccessAuthError(503, 'Access signing keys are unavailable');
  let payload;
  try {
    payload = await response.json();
  } catch (_) {
    throw new AccessAuthError(503, 'Access signing keys are unavailable');
  }
  if (!payload || !Array.isArray(payload.keys)) throw new AccessAuthError(503, 'Access signing keys are unavailable');
  const keys = new Map();
  for (const jwk of payload.keys.slice(0, 64)) {
    if (!jwk || typeof jwk !== 'object' || jwk.kty !== 'RSA') continue;
    if (typeof jwk.kid !== 'string' || !jwk.kid || jwk.kid.length > 256) continue;
    if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') continue;
    if (jwk.use && jwk.use !== 'sig') continue;
    if (jwk.alg && jwk.alg !== 'RS256') continue;
    keys.set(jwk.kid, { kty: 'RSA', kid: jwk.kid, n: jwk.n, e: jwk.e });
  }
  if (!keys.size) throw new AccessAuthError(503, 'Access signing keys are unavailable');
  return keys;
}

async function resolveSigningKey(jwksUrl, kid, now, options) {
  const cache = options.cache || defaultJwksCache;
  const fetchImpl = options.fetchImpl || fetch;
  const entry = cache.get(jwksUrl);
  if (entry && entry.expiresAt > now) {
    const cached = entry.keys.get(kid);
    if (cached) return cached;
    if (now < entry.refreshNotBefore) throw new AccessAuthError(401, 'Access token signing key is not recognized');
  }
  const keys = await fetchJwks(jwksUrl, fetchImpl);
  const key = keys.get(kid);
  cache.set(jwksUrl, {
    keys,
    expiresAt: now + JWKS_TTL_MS,
    // A successful lookup allows an immediate refresh for an unknown kid (key rotation); an unknown kid that
    // survives a refresh is throttled so a forged kid cannot turn every request into an outbound JWKS call.
    refreshNotBefore: key ? 0 : now + JWKS_REFRESH_GUARD_MS
  });
  if (!key) throw new AccessAuthError(401, 'Access token signing key is not recognized');
  return key;
}

export async function verifyAccessJwt(token, env, options = {}) {
  const teamDomain = normalizeTeamDomain(env && env.ACCESS_TEAM_DOMAIN);
  const audience = expectedAudience(env);
  const identities = allowedIdentities(env);
  if (!teamDomain || !audience || !identities) throw new AccessAuthError(503, 'Preview access configuration is unavailable');

  if (typeof token !== 'string' || !token) throw new AccessAuthError(401, 'Access token is missing');
  if (token.length > 16 * 1024) throw new AccessAuthError(401, 'Access token is invalid');
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new AccessAuthError(401, 'Access token is invalid');
  const header = decodeJsonPart(parts[0]);
  const payload = decodeJsonPart(parts[1]);
  const signature = base64UrlBytes(parts[2]);
  if (!header || !payload || !signature) throw new AccessAuthError(401, 'Access token is invalid');
  if (header.alg !== 'RS256') throw new AccessAuthError(401, 'Access token algorithm is not accepted');
  if (header.typ !== undefined && header.typ !== 'JWT') throw new AccessAuthError(401, 'Access token type is not accepted');
  // No critical header extension is understood, so any `crit` list is unhandled and must reject (RFC 7515 §4.1.13).
  if (header.crit !== undefined) throw new AccessAuthError(401, 'Access token critical extensions are not accepted');
  if (typeof header.kid !== 'string' || !header.kid) throw new AccessAuthError(401, 'Access token is missing a key identifier');

  const nowMs = typeof options.now === 'function' ? options.now() : Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const issuer = 'https://' + teamDomain;
  if (payload.iss !== issuer) throw new AccessAuthError(401, 'Access token issuer is not accepted');
  if (!audienceMatches(payload.aud, audience)) throw new AccessAuthError(401, 'Access token audience is not accepted');
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) throw new AccessAuthError(401, 'Access token expiry is invalid');
  if (nowSeconds >= payload.exp + CLOCK_SKEW_SECONDS) throw new AccessAuthError(401, 'Access token has expired');
  if (payload.exp - nowSeconds > MAX_ASSERTION_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS) {
    throw new AccessAuthError(401, 'Access token lifetime is too long');
  }
  if (payload.nbf !== undefined) {
    if (typeof payload.nbf !== 'number' || !Number.isFinite(payload.nbf)) throw new AccessAuthError(401, 'Access token not-before claim is invalid');
    if (nowSeconds + CLOCK_SKEW_SECONDS < payload.nbf) throw new AccessAuthError(401, 'Access token is not active yet');
  }
  if (payload.iat !== undefined) {
    if (typeof payload.iat !== 'number' || !Number.isFinite(payload.iat)) throw new AccessAuthError(401, 'Access token issued-at claim is invalid');
    if (payload.iat > nowSeconds + CLOCK_SKEW_SECONDS) throw new AccessAuthError(401, 'Access token was issued in the future');
    if (payload.exp - payload.iat > MAX_ASSERTION_LIFETIME_SECONDS) throw new AccessAuthError(401, 'Access token lifetime is too long');
  }

  const jwksUrl = issuer + '/cdn-cgi/access/certs';
  const jwk = await resolveSigningKey(jwksUrl, header.kid, nowMs, options);
  let valid = false;
  try {
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      signature,
      new TextEncoder().encode(parts[0] + '.' + parts[1])
    );
  } catch (_) {
    valid = false;
  }
  if (!valid) throw new AccessAuthError(401, 'Access token signature is invalid');
  // Only a signature-verified claim may name an identity: an allowlist consulted before verification would let an
  // attacker choose which address to impersonate.
  const identity = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!identity || !identities.has(identity)) throw new AccessAuthError(403, 'Preview access is not granted to this identity');
  return payload;
}

export function accessTokenFromRequest(request) {
  const value = request && request.headers ? request.headers.get('Cf-Access-Jwt-Assertion') : null;
  return typeof value === 'string' ? value : '';
}
