import test from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { AccessAuthError, verifyAccessJwt } from '../worker/src/access-jwt.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = publicKey.export({ format: 'jwk' });
const TEAM = 'owner-preview.cloudflareaccess.com';
const AUD = 'aud-preview-app';
const OWNER = 'owner@example.test';
const ENV = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_ALLOWED_EMAILS: OWNER };
const NOW_MS = 1767225600000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function signToken({ header = {}, payload = {}, key = privateKey } = {}) {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'key-1', ...header }));
  const body = b64url(JSON.stringify({
    iss: 'https://' + TEAM,
    aud: [AUD],
    exp: NOW_SECONDS + 300,
    nbf: NOW_SECONDS - 10,
    iat: NOW_SECONDS - 10,
    sub: 'owner-subject',
    email: 'owner@example.test',
    ...payload
  }));
  const signer = createSign('RSA-SHA256');
  signer.update(head + '.' + body);
  signer.end();
  return head + '.' + body + '.' + signer.sign(key).toString('base64url');
}

function jwksResponse(keys = [{ ...publicJwk, kid: 'key-1', alg: 'RS256', use: 'sig' }]) {
  return async () => new Response(JSON.stringify({ keys }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

async function verify(token, options = {}) {
  return verifyAccessJwt(token, options.env || ENV, {
    now: () => NOW_MS,
    fetchImpl: options.fetchImpl || jwksResponse(),
    cache: options.cache || new Map()
  });
}

test('a correctly signed Access assertion is accepted and its signing key is cached', async () => {
  const calls = [];
  const cache = new Map();
  const fetchImpl = async (url) => {
    calls.push(url);
    return jwksResponse()(url);
  };
  const token = signToken();
  const first = await verify(token, { fetchImpl, cache });
  assert.equal(first.sub, 'owner-subject');
  assert.equal(first.iss, 'https://' + TEAM);
  await verify(token, { fetchImpl, cache });
  assert.deepEqual(calls, ['https://' + TEAM + '/cdn-cgi/access/certs'], 'the JWKS is fetched once per cache window');
});

test('missing configuration, malformed tokens and unverified headers fail closed', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jwksResponse()('https://' + TEAM); };
  const cases = [
    ['empty-team', signToken(), { env: { ...ENV, ACCESS_TEAM_DOMAIN: '' } }],
    ['empty-aud', signToken(), { env: { ...ENV, ACCESS_AUD: '' } }],
    ['unset-aud', signToken(), { env: { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_ALLOWED_EMAILS: OWNER } }],
    ['non-access-team', signToken(), { env: { ...ENV, ACCESS_TEAM_DOMAIN: 'evil.example.com' } }],
    ['missing-token', '', {}],
    ['two-parts', 'a.b', {}],
    ['four-parts', 'a.b.c.d', {}],
    ['non-json', b64url('not json') + '.' + b64url('{}') + '.abc', {}],
    ['bad-base64', '@@@.@@@.@@@', {}],
    ['oversized', 'a'.repeat(17 * 1024), {}]
  ];
  for (const [label, token, options] of cases) {
    await assert.rejects(
      () => verify(token, { ...options, fetchImpl }),
      (error) => error instanceof AccessAuthError && (error.status === 401 || error.status === 503),
      label
    );
  }
  assert.equal(fetched, 0, 'bad configuration or malformed tokens must not trigger a JWKS request');
});

test('algorithm confusion and missing key identifiers are rejected before any key lookup', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jwksResponse()('https://' + TEAM); };
  const unsigned = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' })) + '.' + b64url(JSON.stringify({ iss: 'https://' + TEAM, aud: [AUD], exp: NOW_SECONDS + 300 })) + '.';
  const hmac = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'key-1' })) + '.' + b64url(JSON.stringify({ iss: 'https://' + TEAM, aud: [AUD], exp: NOW_SECONDS + 300 })) + '.' + b64url('signature');
  const noKid = signToken({ header: { kid: undefined } });
  const badType = signToken({ header: { typ: 'JOSE' } });
  for (const token of [unsigned, hmac, noKid, badType]) {
    await assert.rejects(() => verify(token, { fetchImpl }), /Access token/);
  }
  assert.equal(fetched, 0);
});

test('issuer, audience and time-window checks are enforced independently', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jwksResponse()('https://' + TEAM); };
  const bad = [
    ['wrong-issuer', signToken({ payload: { iss: 'https://other.cloudflareaccess.com' } })],
    ['wrong-aud', signToken({ payload: { aud: ['other-aud'] } })],
    ['missing-aud', signToken({ payload: { aud: undefined } })],
    ['object-aud', signToken({ payload: { aud: { value: AUD } } })],
    ['expired', signToken({ payload: { exp: NOW_SECONDS - 120 } })],
    ['missing-exp', signToken({ payload: { exp: undefined } })],
    ['string-exp', signToken({ payload: { exp: String(NOW_SECONDS + 300) } })],
    ['not-active', signToken({ payload: { nbf: NOW_SECONDS + 120 } })],
    ['bad-nbf', signToken({ payload: { nbf: 'soon' } })],
    ['bad-iat', signToken({ payload: { iat: 'earlier' } })]
  ];
  for (const [label, token] of bad) {
    await assert.rejects(
      () => verify(token, { fetchImpl }),
      (error) => error instanceof AccessAuthError && error.status === 401,
      label
    );
  }
  assert.equal(fetched, 0, 'claim failures must be decided before fetching signing keys');
  const accepted = await verify(signToken({ payload: { aud: AUD } }), { fetchImpl });
  assert.equal(accepted.aud, AUD, 'a string audience is accepted when it matches');
});

test('a tampered payload, wrong key signature, unknown kid and JWKS outage all reject', async () => {
  const good = signToken();
  const [head, body, signature] = good.split('.');
  const tamperedPayload = b64url(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), sub: 'attacker' }));
  await assert.rejects(() => verify(head + '.' + tamperedPayload + '.' + signature), /signature is invalid/);

  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(() => verify(signToken({ key: otherKey })), /signature is invalid/);

  const unknownKid = signToken({ header: { kid: 'missing-key' } });
  await assert.rejects(
    () => verify(unknownKid),
    (error) => error instanceof AccessAuthError && error.status === 401 && /not recognized/.test(error.message)
  );

  const outage = async () => { throw new Error('network down'); };
  await assert.rejects(
    () => verify(signToken(), { fetchImpl: outage }),
    (error) => error instanceof AccessAuthError && error.status === 503
  );
  const badStatus = async () => new Response('nope', { status: 503 });
  await assert.rejects(
    () => verify(signToken(), { fetchImpl: badStatus }),
    (error) => error instanceof AccessAuthError && error.status === 503
  );
  const noKeys = async () => new Response(JSON.stringify({ keys: [] }), { status: 200 });
  await assert.rejects(
    () => verify(signToken(), { fetchImpl: noKeys }),
    (error) => error instanceof AccessAuthError && error.status === 503
  );
});

test('key rotation is picked up after the cached key set does not contain the presented kid', async () => {
  const cache = new Map();
  const second = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const secondJwk = second.publicKey.export({ format: 'jwk' });
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    const keys = calls === 1
      ? [{ ...publicJwk, kid: 'key-1', alg: 'RS256', use: 'sig' }]
      : [{ ...publicJwk, kid: 'key-1', alg: 'RS256', use: 'sig' }, { ...secondJwk, kid: 'key-2', alg: 'RS256', use: 'sig' }];
    return new Response(JSON.stringify({ keys }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  await verify(signToken(), { fetchImpl, cache });
  const rotated = signToken({ header: { kid: 'key-2' }, key: second.privateKey });
  assert.equal((await verify(rotated, { fetchImpl, cache })).sub, 'owner-subject');
  assert.equal(calls, 2, 'the key set is refreshed once for a new kid');
});

test('an unhandled critical header extension rejects before any key lookup', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jwksResponse()('https://' + TEAM); };
  const cases = [
    ['crit-array', signToken({ header: { crit: ['bz'] } })],
    ['crit-string', signToken({ header: { crit: 'bz' } })],
    ['crit-empty', signToken({ header: { crit: [] } })]
  ];
  for (const [label, token] of cases) {
    await assert.rejects(
      () => verify(token, { fetchImpl }),
      (error) => error instanceof AccessAuthError && error.status === 401 && /critical extensions/.test(error.message),
      label
    );
  }
  assert.equal(fetched, 0, 'a token that demands unhandled extensions must not reach the network');
});

test('unreasonable lifetimes and future issue times reject while a normal assertion still passes', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jwksResponse()('https://' + TEAM); };
  const cases = [
    ['lifetime-beyond-an-hour', signToken({ payload: { exp: NOW_SECONDS + 7200 } })],
    ['lifetime-beyond-a-year', signToken({ payload: { exp: NOW_SECONDS + 400 * 24 * 3600 } })],
    ['issued-in-the-future', signToken({ payload: { iat: NOW_SECONDS + 600, exp: NOW_SECONDS + 900 } })],
    ['wide-issue-to-expiry-gap', signToken({ payload: { iat: NOW_SECONDS - 7200, exp: NOW_SECONDS + 300 } })],
    ['non-numeric-iat', signToken({ payload: { iat: null } })]
  ];
  for (const [label, token] of cases) {
    await assert.rejects(
      () => verify(token, { fetchImpl }),
      (error) => error instanceof AccessAuthError && error.status === 401,
      label
    );
  }
  assert.equal(fetched, 0);
  // The cap must reject absurd lifetimes without excluding a real Access assertion: a one-hour window is the limit and
  // must still verify, and the small clock skew a distributed system expects must be tolerated.
  const exactlyOneHour = signToken({ payload: { iat: NOW_SECONDS - 1800, exp: NOW_SECONDS + 1800 } });
  assert.equal((await verify(exactlyOneHour, { fetchImpl })).sub, 'owner-subject');
  const justOverAnHour = signToken({ payload: { iat: NOW_SECONDS - 1800, exp: NOW_SECONDS + 1801 } });
  await assert.rejects(() => verify(justOverAnHour, { fetchImpl }), /lifetime is too long/);
  const skewedIssue = signToken({ payload: { iat: NOW_SECONDS + 20, exp: NOW_SECONDS + 320 } });
  assert.equal((await verify(skewedIssue, { fetchImpl })).sub, 'owner-subject', 'issue times within the clock skew are accepted');
});

test('only a canonical single-label Access team domain is accepted as configuration', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jwksResponse()('https://' + TEAM); };
  const rejected = [
    'cloudflareaccess.com',
    'a.b.cloudflareaccess.com',
    'myteam.cloudflareaccess.com.evil.test',
    'myteam.cloudflareaccess.com.',
    'myteam.cloudflareaccess.com:8443',
    'myteam.cloudflareaccess.com/',
    'https://myteam.cloudflareaccess.com/cdn-cgi',
    'https://evil.test/https://myteam.cloudflareaccess.com',
    'user:pass@myteam.cloudflareaccess.com',
    'myteam.cloudflareaccess.com?next=1',
    'my_team.cloudflareaccess.com',
    'my team.cloudflareaccess.com',
    'not.cloudflareaccess.us',
    'myteam.cloudflareaccess.co',
    'x'.repeat(64) + '.cloudflareaccess.com',
    'evil.test'
  ];
  for (const domain of rejected) {
    await assert.rejects(
      () => verify(signToken(), { env: { ...ENV, ACCESS_TEAM_DOMAIN: domain }, fetchImpl }),
      (error) => error instanceof AccessAuthError && error.status === 503,
      domain
    );
  }
  assert.equal(fetched, 0, 'a non-canonical team domain must never be used as a key source');

  const accepted = ['myteam.cloudflareaccess.com', 'https://myteam.cloudflareaccess.com', '  MyTeam.CloudflareAccess.com  '];
  for (const domain of accepted) {
    const env = { ...ENV, ACCESS_TEAM_DOMAIN: domain };
    const token = signToken({ payload: { iss: 'https://myteam.cloudflareaccess.com' } });
    assert.equal((await verify(token, { env, fetchImpl })).sub, 'owner-subject', domain + ' normalizes to the canonical host');
  }
});

test('the owner email allowlist admits only the listed identity after verification', async () => {
  // The allowlist is consulted only once the signature checks out. Presenting the listed address under an invalid
  // signature must fail as a signature error (401), never as an allowlist decision, so the response cannot be used to
  // learn which addresses are permitted nor let an attacker choose the identity to impersonate.
  const unlistedKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  await assert.rejects(
    () => verify(signToken({ payload: { email: OWNER }, key: unlistedKey })),
    (error) => error instanceof AccessAuthError && error.status === 401 && /signature is invalid/.test(error.message)
  );
  const forgedUnlisted = signToken({ payload: { email: 'intruder@example.test' } });
  const [head, body, signature] = forgedUnlisted.split('.');
  const forgedBody = b64url(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString('utf8')), sub: 'attacker' }));
  await assert.rejects(
    () => verify(head + '.' + forgedBody + '.' + signature),
    (error) => error instanceof AccessAuthError && error.status === 401 && /signature is invalid/.test(error.message)
  );

  const intruder = signToken({ payload: { email: 'intruder@example.test' } });
  await assert.rejects(
    () => verify(intruder),
    (error) => error instanceof AccessAuthError && error.status === 403 && /not granted/.test(error.message)
  );
  for (const email of ['', '   ', 'owner@example.test.evil', 'OWNER@OTHER.test', 'sub@owner.example.test']) {
    await assert.rejects(
      () => verify(signToken({ payload: { email } })),
      (error) => error instanceof AccessAuthError && error.status === 403,
      JSON.stringify(email) + ' must not be listed'
    );
  }

  assert.equal((await verify(signToken({ payload: { email: ' Owner@Example.test ' } }))).sub, 'owner-subject',
    'listed addresses match after trimming and case folding');

  const multi = { ...ENV, ACCESS_ALLOWED_EMAILS: 'owner@example.test, backup@other.example' };
  assert.equal((await verify(signToken({ payload: { email: 'backup@other.example' } }), { env: multi })).sub, 'owner-subject');
  await assert.rejects(
    () => verify(signToken({ payload: { email: 'third@other.example' } }), { env: multi }),
    (error) => error instanceof AccessAuthError && error.status === 403
  );
});

test('a missing, blank, malformed or oversized allowlist fails the whole preview closed', async () => {
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; return jwksResponse()('https://' + TEAM); };
  const broken = [
    ['unset', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['commas-only', ',,'],
    ['not-an-email', 'owner at example.test'],
    ['no-domain', 'owner@'],
    ['no-tld', 'owner@example'],
    ['wildcard', '*@example.test'],
    ['sql-style', "'owner'@example.test"],
    ['injection', 'owner@example.test); DROP TABLE'],
    ['oversized-local', 'a'.repeat(65) + '@example.test'],
    ['space-inside', 'ow ner@example.test'],
    ['second-entry-broken', 'owner@example.test,broken'],
    ['too-many', Array.from({ length: 11 }, (_, index) => `owner${index}@example.test`).join(',')]
  ];
  for (const [label, value] of broken) {
    await assert.rejects(
      () => verify(signToken(), { env: { ...ENV, ACCESS_ALLOWED_EMAILS: value }, fetchImpl }),
      (error) => error instanceof AccessAuthError && error.status === 503,
      label
    );
  }
  assert.equal(fetched, 0, 'an unusable allowlist must not reach the network');
  const ten = Array.from({ length: 10 }, (_, index) => `owner${index}@example.test`).join(',');
  assert.equal((await verify(signToken({ payload: { email: 'owner9@example.test' } }), { env: { ...ENV, ACCESS_ALLOWED_EMAILS: ten }, fetchImpl })).sub, 'owner-subject',
    'ten listed addresses is the maximum and must still work');
  await assert.rejects(
    () => verify(signToken(), { env: { ...ENV, ACCESS_ALLOWED_EMAILS: ten }, fetchImpl }),
    (error) => error instanceof AccessAuthError && error.status === 403,
    'an address outside the ten is still refused'
  );
});
