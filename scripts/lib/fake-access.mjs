// TEST TOOLING ONLY — a stand-in for the Cloudflare Access layer that sits in front of the owner preview.
//
// Real Cloudflare Access authenticates the visitor, then adds a `Cf-Access-Jwt-Assertion` header signed by the Access
// team and publishes its signing keys at https://<team>.cloudflareaccess.com/cdn-cgi/access/certs. This module plays
// both halves of that role locally so a browser can be pointed at the preview Worker: it mints RS256 assertions from a
// throwaway in-memory key and answers the matching JWKS lookup. Nothing here is imported by `worker/`, by a build
// script or by a wrangler config, and no deployment can reach it — the preview Worker keeps demanding a cryptographically
// valid assertion from a canonical team domain, and keeps its owner-email allowlist, exactly as it does in production.
//
// It also refuses every other outbound URL, so a run that leaks a request off the machine fails loudly instead of
// quietly contacting a real service.
import { createSign, generateKeyPairSync } from 'node:crypto';

export const LOCAL_TEAM_DOMAIN = 'zarbang-preview-local.cloudflareaccess.com';
export const LOCAL_AUDIENCE = 'zarbang-preview-local-aud';
export const LOCAL_OWNER_EMAIL = 'owner@preview.local';
export const LOCAL_OUTSIDE_EMAIL = 'visitor@preview.local';
export const LOCAL_KEY_ID = 'zarbang-preview-local-key-1';

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

export function createFakeAccess(options = {}) {
  const teamDomain = options.teamDomain || LOCAL_TEAM_DOMAIN;
  const audience = options.audience || LOCAL_AUDIENCE;
  const keyId = options.keyId || LOCAL_KEY_ID;
  const ownerEmail = options.ownerEmail || LOCAL_OWNER_EMAIL;
  const outsideEmail = options.outsideEmail || LOCAL_OUTSIDE_EMAIL;
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: keyId, alg: 'RS256', use: 'sig' };
  const jwksUrl = 'https://' + teamDomain + '/cdn-cgi/access/certs';
  const jwksRequests = [];
  const refusals = [];

  // Mirrors the shape Access actually issues, inside every limit the Worker enforces.
  function mint(overrides = {}) {
    const now = Math.floor(Date.now() / 1000);
    const skew = overrides.skew || 0;
    const started = now + skew;
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: keyId, ...(overrides.header || {}) }));
    const payload = b64url(JSON.stringify({
      iss: 'https://' + teamDomain,
      aud: [audience],
      exp: started + (overrides.lifetime || 300),
      nbf: started - 10,
      iat: started - 10,
      sub: 'zarbang-preview-local-subject',
      email: ownerEmail,
      identity_nonce: 'local-only',
      type: 'email',
      ...(overrides.payload || {})
    }));
    const signer = createSign('RSA-SHA256');
    signer.update(header + '.' + payload);
    signer.end();
    return header + '.' + payload + '.' + signer.sign(privateKey).toString('base64url');
  }

  // The header value for a named Access posture, or null when there is no assertion at all.
  function assertionFor(mode) {
    if (mode === 'owner') return mint();
    if (mode === 'guest') return mint({ payload: { email: outsideEmail } });
    if (mode === 'expired') return mint({ skew: -7200 });
    if (mode === 'wrong-audience') return mint({ payload: { aud: ['some-other-app'] } });
    if (mode === 'forged') return 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJmb3JnZWQifQ.not-a-signature';
    if (mode === 'none') return null;
    throw new Error('unknown fake Access mode: ' + mode);
  }

  async function fetchImpl(url) {
    const href = String(url);
    if (href === jwksUrl) {
      jwksRequests.push(href);
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    refusals.push(href);
    throw new Error('fake Access refused an outbound request to ' + href);
  }

  return {
    teamDomain,
    audience,
    ownerEmail,
    outsideEmail,
    env: {
      ACCESS_TEAM_DOMAIN: teamDomain,
      ACCESS_AUD: audience,
      ACCESS_ALLOWED_EMAILS: ownerEmail
    },
    mint,
    assertionFor,
    fetchImpl,
    jwksUrl,
    jwksRequests,
    refusals
  };
}

// Swaps the global fetch for the fake one and hands back a restore function, so a harness run cannot leak a request
// and cannot poison the rest of the process.
export function installFakeFetch(fake) {
  const previous = globalThis.fetch;
  globalThis.fetch = (url, options) => fake.fetchImpl(url, options);
  return function restore() {
    globalThis.fetch = previous;
  };
}
