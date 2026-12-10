import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import {
  PASSWORD_HASH_ALGORITHM, PASSWORD_HASH_ITERATIONS, hashPassword, verifyPassword
} from '../worker/src/security.js';

const HASH_KEY = 'focused-test-password-pepper-key-0123456789';
const env = { HASH_KEY };
const password = 'a-strong-admin-password-value';

async function newPasswordHash() {
  return hashPassword(env, password);
}

function storedWith(parts, overrides = {}) {
  const [algorithm, iterations, salt, hash] = parts;
  return [
    overrides.algorithm ?? algorithm,
    overrides.iterations ?? iterations,
    overrides.salt ?? salt,
    overrides.hash ?? hash
  ].join('$');
}

test('peppered password hashes use the Workers PBKDF2 ceiling and verify the same password', async () => {
  const stored = await newPasswordHash();
  assert.equal(PASSWORD_HASH_ITERATIONS, 100000);
  assert.ok(stored.startsWith(PASSWORD_HASH_ALGORITHM + '$100000$'));
  assert.equal(await verifyPassword(env, password, stored), true);
  assert.equal(await verifyPassword(env, password + 'x', stored), false);
});

test('separate password hashes use unique random salts', async () => {
  const first = await newPasswordHash();
  const second = await newPasswordHash();
  const firstSalt = first.split('$')[2];
  const secondSalt = second.split('$')[2];
  assert.notEqual(firstSalt, secondSalt);
  assert.notEqual(first, second);
  assert.equal(Buffer.from(firstSalt, 'base64url').length, 16);
});

test('changing the pepper makes an existing hash unverifiable', async () => {
  const stored = await newPasswordHash();
  const changedPepper = { HASH_KEY: 'different-focused-test-pepper-key-0123456789' };
  assert.equal(await verifyPassword(changedPepper, password, stored), false);
});

test('missing and invalid pepper configuration fails closed for hashing and verification', async () => {
  const stored = await newPasswordHash();
  const invalidEnvironments = [{}, { HASH_KEY: '' }, { HASH_KEY: 'short' }, { HASH_KEY: 12345 }];
  for (const invalid of invalidEnvironments) {
    await assert.rejects(hashPassword(invalid, password), /HASH_KEY is not configured/);
    await assert.rejects(verifyPassword(invalid, password, stored), /HASH_KEY is not configured/);
  }
});

test('the stored hash matches the documented HMAC-pepper plus PBKDF2 construction', async () => {
  const stored = await newPasswordHash();
  const [, iterations, saltPart, hashPart] = stored.split('$');
  const derivedPepper = createHmac('sha256', HASH_KEY).update('zarbang:admin-password-pepper:v1').digest();
  const pepperedPassword = createHmac('sha256', derivedPepper).update(password).digest();
  const bits = pbkdf2Sync(pepperedPassword, Buffer.from(saltPart, 'base64url'), Number(iterations), 32, 'sha256');
  assert.equal(bits.toString('base64url'), hashPart);
});

test('only the exact peppered algorithm identifier is accepted', async () => {
  const stored = await newPasswordHash();
  const parts = stored.split('$');
  for (const algorithm of ['pbkdf2-sha256', 'PBKDF2-SHA256-PEPPER-V1', 'pbkdf2-sha256-pepper-v2', '']) {
    assert.equal(await verifyPassword(env, password, storedWith(parts, { algorithm })), false);
  }
});

test('only exactly 100000 iterations in canonical form are accepted', async () => {
  const stored = await newPasswordHash();
  const parts = stored.split('$');
  for (const iterations of ['99999', '100001', '1000000', '1e5', '0100000', '100000 ']) {
    assert.equal(await verifyPassword(env, password, storedWith(parts, { iterations })), false);
  }
});

test('invalid base64url and non-canonical salt or hash encodings are rejected', async () => {
  const stored = await newPasswordHash();
  const parts = stored.split('$');
  const [, , salt, hash] = parts;
  for (const saltValue of ['!'.repeat(22), salt.slice(0, -1) + '+', salt + '=', 'A'.repeat(21) + 'B']) {
    assert.equal(await verifyPassword(env, password, storedWith(parts, { salt: saltValue })), false);
  }
  for (const hashValue of ['!'.repeat(43), hash.slice(0, -1) + '=', 'A'.repeat(42) + 'B']) {
    assert.equal(await verifyPassword(env, password, storedWith(parts, { hash: hashValue })), false);
  }
});

test('salt and derived-hash fields must decode to exactly 16 and 32 bytes', async () => {
  const stored = await newPasswordHash();
  const parts = stored.split('$');
  const [, , salt, hash] = parts;
  for (const saltValue of ['', salt.slice(0, -1), salt + 'A']) {
    assert.equal(await verifyPassword(env, password, storedWith(parts, { salt: saltValue })), false);
  }
  for (const hashValue of ['', hash.slice(0, -1), hash + 'A']) {
    assert.equal(await verifyPassword(env, password, storedWith(parts, { hash: hashValue })), false);
  }
});

test('oversized and malformed stored values return false without throwing', async () => {
  const stored = await newPasswordHash();
  const parts = stored.split('$');
  const malformed = [
    null, undefined, 123, {}, '', '$', '$$$',
    parts.slice(0, 3).join('$'),
    stored + '$extra',
    PASSWORD_HASH_ALGORITHM + '$100000$' + 'A'.repeat(5000) + '$' + 'A'.repeat(5000),
    'x'.repeat(10000)
  ];
  for (const value of malformed) {
    assert.equal(await verifyPassword(env, password, value), false);
  }
});

test('legacy unpeppered hashes are rejected even with the correct password', async () => {
  const salt = randomBytes(16);
  const bits = pbkdf2Sync(password, salt, 100000, 32, 'sha256');
  const legacy = 'pbkdf2-sha256$100000$' + salt.toString('base64url') + '$' + bits.toString('base64url');
  assert.equal(await verifyPassword(env, password, legacy), false);
});
