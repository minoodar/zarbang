import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base32Decode, decryptSecret, encryptSecret, hashPassword, hashRecoveryCode, recoveryCodes,
  totpCode, verifyPassword, verifyTotp
} from '../worker/src/security.js';
import { parseCsvCell, validateContactSettings, validateEnamadSettings, validateMarkdown, validateProduct, validateSettings } from '../worker/src/validation.js';
import { toPublicProduct } from '../worker/src/public-catalog.js';
import { zibalAdapter, ZIBAL_DOCS_VERIFIED } from '../worker/src/gateways/zibal.js';
import { createFirstAdmin, finishLogin, startLogin, validateSetupToken } from '../worker/src/auth.js';
import worker from '../worker/src/index.js';
import { sha256 } from '../worker/src/security.js';

const keyV1 = Buffer.alloc(32, 7).toString('base64');
const keyV2 = Buffer.alloc(32, 8).toString('base64');
const cryptoEnv = {
  ENCRYPTION_KEY_VERSION: 'v1',
  CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: keyV1, v2: keyV2 }),
  HASH_KEY: 'mock-password-pepper-key-0123456789abcdef'
};

function setupDatabase({ synchronizeAdminReads = false, failOnceAfterTokenInsert = false } = {}) {
  const state = {
    adminExists: false, consumedHashes: new Set(), recoveryCodeRows: 0,
    recoveryCodeHashes: [], auditRows: 0, batches: 0, batchBindings: [],
    batchStatementOrders: [], rollbackCount: 0
  };
  let shouldFailAfterTokenInsert = failOnceAfterTokenInsert;
  let adminReads = 0;
  let releaseAdminReads;
  const bothAdminReads = new Promise((resolve) => { releaseAdminReads = resolve; });
  let batchQueue = Promise.resolve();
  const DB = {
    prepare(sql) {
      const statement = {
        sql,
        bindings: [],
        bind(...bindings) { this.bindings = bindings; return this; },
        async first() {
          if (sql.includes('SELECT id FROM admins WHERE id = 1')) {
            const adminExistedAtRead = state.adminExists;
            if (synchronizeAdminReads) {
              adminReads += 1;
              if (adminReads === 2) releaseAdminReads();
              if (adminReads <= 2) await bothAdminReads;
            }
            return adminExistedAtRead ? { id: 1 } : null;
          }
          if (sql.includes('FROM setup_token_consumptions WHERE token_hash = ?')) {
            return state.consumedHashes.has(this.bindings[0]) ? { used: 1 } : null;
          }
          throw new Error(`Unexpected setup DB first() query: ${sql}`);
        }
      };
      return statement;
    },
    batch(statements) {
      state.batches += 1;
      const operation = batchQueue.then(() => {
        // This mock deliberately models D1.batch as a transaction: statements run in order
        // against a private snapshot, and the snapshot is committed only when all succeed.
        const transaction = {
          adminExists: state.adminExists,
          consumedHashes: new Set(state.consumedHashes),
          recoveryCodeHashes: [...state.recoveryCodeHashes],
          auditRows: state.auditRows,
          bindings: []
        };
        const order = [];
        state.batchStatementOrders.push(order);
        try {
          const results = [];
          for (const statement of statements) {
            let kind;
            if (statement.sql.startsWith('INSERT INTO setup_token_consumptions')) {
              kind = 'setup_token_consumptions';
              const tokenHash = statement.bindings[0];
              if (transaction.adminExists || transaction.consumedHashes.has(tokenHash)) throw new Error('UNIQUE constraint failed');
              transaction.consumedHashes.add(tokenHash);
            } else if (statement.sql.startsWith('INSERT INTO admins')) {
              kind = 'admins';
              if (transaction.adminExists) throw new Error('UNIQUE constraint failed');
              transaction.adminExists = true;
            } else if (statement.sql.startsWith('INSERT INTO recovery_codes')) {
              kind = 'recovery_codes';
              if (!transaction.adminExists) throw new Error('Admin must precede recovery codes');
              transaction.recoveryCodeHashes.push(statement.bindings[0]);
            } else if (statement.sql.startsWith('INSERT INTO audit_log')) {
              kind = 'audit_log';
              if (!transaction.adminExists) throw new Error('Admin must precede audit record');
              transaction.auditRows += 1;
            } else {
              throw new Error(`Unexpected setup batch statement: ${statement.sql}`);
            }
            order.push(kind);
            transaction.bindings.push(...statement.bindings);
            results.push({ meta: { changes: 1 } });

            if (kind === 'setup_token_consumptions' && shouldFailAfterTokenInsert) {
              shouldFailAfterTokenInsert = false;
              throw new Error('Injected mock failure after token-hash insert');
            }
          }

          state.adminExists = transaction.adminExists;
          state.consumedHashes = transaction.consumedHashes;
          state.recoveryCodeHashes = transaction.recoveryCodeHashes;
          state.recoveryCodeRows = transaction.recoveryCodeHashes.length;
          state.auditRows = transaction.auditRows;
          state.batchBindings.push(...transaction.bindings);
          return results;
        } catch (error) {
          state.rollbackCount += 1;
          throw error;
        }
      });
      batchQueue = operation.catch(() => {});
      return operation;
    }
  };
  return { DB, state };
}

test('password hashes are peppered salted PBKDF2 and verify without storing plaintext', async () => {
  const one = await hashPassword(cryptoEnv, 'correct horse battery staple');
  const two = await hashPassword(cryptoEnv, 'correct horse battery staple');
  assert.notEqual(one, two);
  assert.match(one, /^pbkdf2-sha256-pepper-v1\$100000\$/);
  assert.equal(await verifyPassword(cryptoEnv, 'correct horse battery staple', one), true);
  assert.equal(await verifyPassword(cryptoEnv, 'wrong password', one), false);
  assert.equal(await verifyPassword({ ...cryptoEnv, HASH_KEY: 'different-password-pepper-key-0123456789' }, 'correct horse battery staple', one), false);
  await assert.rejects(hashPassword({ ...cryptoEnv, HASH_KEY: '' }, 'correct horse battery staple'), /HASH_KEY is not configured/);
  await assert.rejects(verifyPassword({ ...cryptoEnv, HASH_KEY: 'short' }, 'correct horse battery staple', one), /HASH_KEY is not configured/);
});

test('encrypted gateway credentials round-trip and carry a rotatable key version', async () => {
  const value = 'local-test-merchant-value';
  const sealed = await encryptSecret(cryptoEnv, value);
  assert.equal(sealed.keyVersion, 'v1');
  assert.notEqual(sealed.ciphertext, value);
  assert.equal(await decryptSecret(cryptoEnv, sealed.keyVersion, sealed.ciphertext), value);
  cryptoEnv.ENCRYPTION_KEY_VERSION = 'v2';
  const rotated = await encryptSecret(cryptoEnv, value);
  assert.equal(rotated.keyVersion, 'v2');
  assert.equal(await decryptSecret(cryptoEnv, sealed.keyVersion, sealed.ciphertext), value);
  cryptoEnv.ENCRYPTION_KEY_VERSION = 'v1';
});

test('TOTP follows RFC 6238 SHA-1 test vector and accepts only nearby time steps', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(base32Decode(secret).length, 20);
  assert.equal(await totpCode(secret, 59000), '287082');
  assert.equal(await verifyTotp(secret, '287082', 59000), true);
  assert.equal(await verifyTotp(secret, '287083', 59000), false);
  assert.equal(await verifyTotp(secret, '287082', 600000), false);
});

test('recovery codes are unique, random-looking and can be normalized', async () => {
  const codes = recoveryCodes(10);
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  assert.ok(codes.every((code) => /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{5}$/.test(code)));
});

test('login-failure counter resets only after successful MFA', async () => {
  const testHashKey = 'mock-auth-hash-key-0123456789abcdef';
  const passwordHash = await hashPassword({ HASH_KEY: testHashKey }, 'mock-password-for-auth-test');
  const totpSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const encryptedTotp = await encryptSecret(cryptoEnv, totpSecret);
  const queries = [];
  let failureCount = 0;
  let challengeHash = null;
  let challengeExpiresAt = 0;
  const env = {
    ...cryptoEnv,
    HASH_KEY: testHashKey,
    DB: {
      prepare(sql) {
        const statement = {
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            queries.push({ sql, bindings: this.bindings, method: 'first' });
            if (sql.includes('SELECT locked_until FROM login_limits')) return { locked_until: null };
            if (sql.includes('FROM admins WHERE id = 1') && sql.includes('password_hash')) return { password_hash: passwordHash };
            if (sql.includes('FROM admins WHERE id = 1') && sql.includes('totp_ciphertext')) {
              return { totp_ciphertext: encryptedTotp.ciphertext, totp_key_version: encryptedTotp.keyVersion };
            }
            if (sql.includes('FROM login_challenges WHERE token_hash = ?')) {
              return this.bindings[0] === challengeHash ? { token_hash: challengeHash, expires_at: challengeExpiresAt } : null;
            }
            throw new Error(`Unexpected mock first() query: ${sql}`);
          },
          async run() {
            queries.push({ sql, bindings: this.bindings, method: 'run' });
            if (sql.includes('INSERT INTO login_limits')) failureCount += 1;
            if (sql.includes('DELETE FROM login_limits')) failureCount = 0;
            if (sql.includes('INSERT INTO login_challenges')) {
              challengeHash = this.bindings[0];
              challengeExpiresAt = this.bindings[2];
            }
            if (sql.includes('UPDATE recovery_codes SET used_at')) return { meta: { changes: 0 } };
            return { meta: { changes: 1 } };
          }
        };
        return statement;
      }
    }
  };

  const loginRequest = new Request('https://zarbang.test/api/auth/login', {
    headers: { 'CF-Connecting-IP': '198.51.100.27' }
  });
  await assert.rejects(startLogin(loginRequest, env, { password: 'wrong-password' }), /Credentials are invalid/);
  assert.equal(failureCount, 1);

  const challenge = await startLogin(loginRequest, env, { password: 'mock-password-for-auth-test' });
  assert.equal(failureCount, 1, 'password verification alone must retain previous failures');
  assert.equal(queries.filter((query) => query.sql.includes('DELETE FROM login_limits')).length, 0);

  const verifyRequest = new Request('https://zarbang.test/api/auth/login/verify', {
    headers: { Cookie: `__Host-zarbang_challenge=${challenge.challenge}` }
  });
  await assert.rejects(finishLogin(verifyRequest, env, { code: 'invalid' }, 'mock-csrf-token'), /Authenticator code is invalid/);
  assert.equal(failureCount, 2, 'a failed TOTP attempt must retain and increment failures');
  assert.equal(queries.filter((query) => query.sql.includes('DELETE FROM login_limits')).length, 0);

  await assert.rejects(finishLogin(verifyRequest, env, { recoveryCode: 'NOT-A-VALID-CODE' }, 'mock-csrf-token'), /Authenticator code is invalid/);
  assert.equal(failureCount, 3, 'a failed recovery-code attempt must retain and increment failures');
  assert.equal(queries.filter((query) => query.sql.includes('DELETE FROM login_limits')).length, 0);

  const retryChallenge = await startLogin(loginRequest, env, { password: 'mock-password-for-auth-test' });
  const retryRequest = new Request('https://zarbang.test/api/auth/login/verify', {
    headers: { Cookie: `__Host-zarbang_challenge=${retryChallenge.challenge}` }
  });
  const validCode = await totpCode(totpSecret);
  const session = await finishLogin(retryRequest, env, { code: validCode }, 'mock-csrf-token');
  assert.ok(session.token);
  assert.equal(failureCount, 0, 'successful MFA must clear the accumulated failures');
  assert.equal(queries.filter((query) => query.sql.includes('DELETE FROM login_limits')).length, 1);
});

test('concurrent recovery MFA consumes the challenge before one recovery code and creates one session', async () => {
  const challenge = 'mock-concurrent-login-challenge';
  const challengeHash = await sha256(challenge);
  const totpSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const recoveryCode = 'ABCD-EFGH-JKLMN';
  const recoveryHash = await hashRecoveryCode(recoveryCode);
  const encryptedTotp = await encryptSecret(cryptoEnv, totpSecret);
  const challengeExpiresAt = Date.now() + 60_000;
  const calls = [];
  let challengeReads = 0;
  let challengeConsumed = false;
  let recoveryAttempts = 0;
  let sessionInserts = 0;
  let releaseChallengeReads;
  const bothChallengeReads = new Promise((resolve) => { releaseChallengeReads = resolve; });
  const env = {
    ...cryptoEnv,
    HASH_KEY: 'mock-concurrent-auth-hash-key',
    DB: {
      prepare(sql) {
        const statement = {
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            calls.push({ sql, bindings: this.bindings, method: 'first' });
            if (sql.includes('SELECT locked_until FROM login_limits')) return { locked_until: null };
            if (sql.includes('FROM admins WHERE id = 1') && sql.includes('totp_ciphertext')) {
              return { totp_ciphertext: encryptedTotp.ciphertext, totp_key_version: encryptedTotp.keyVersion };
            }
            if (sql.includes('FROM login_challenges WHERE token_hash = ?')) {
              challengeReads += 1;
              if (challengeReads === 2) releaseChallengeReads();
              if (challengeReads <= 2) await bothChallengeReads;
              if (this.bindings[0] === challengeHash && !challengeConsumed) {
                return { token_hash: challengeHash, expires_at: challengeExpiresAt };
              }
              return null;
            }
            throw new Error(`Unexpected mock first() query: ${sql}`);
          },
          async run() {
            calls.push({ sql, bindings: this.bindings, method: 'run' });
            if (sql.includes('DELETE FROM login_challenges WHERE token_hash = ? AND expires_at > ?')) {
              if (challengeConsumed) return { meta: { changes: 0 } };
              challengeConsumed = true;
              return { meta: { changes: 1 } };
            }
            if (sql.includes('UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')) {
              assert.equal(challengeConsumed, true, 'recovery code must not be attempted before challenge consumption');
              assert.equal(this.bindings[1], recoveryHash);
              recoveryAttempts += 1;
              return { meta: { changes: 1 } };
            }
            if (sql.includes('INSERT INTO sessions')) sessionInserts += 1;
            return { meta: { changes: 1 } };
          }
        };
        return statement;
      }
    }
  };
  const request = new Request('https://zarbang.test/api/auth/login/verify', {
    headers: { Cookie: `__Host-zarbang_challenge=${challenge}`, 'CF-Connecting-IP': '198.51.100.28' }
  });
  const concurrent = await Promise.allSettled([
    finishLogin(request, env, { recoveryCode }, 'mock-csrf-token'),
    finishLogin(request, env, { recoveryCode }, 'mock-csrf-token')
  ]);
  assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.filter((result) => result.status === 'rejected').length, 1);
  assert.equal(sessionInserts, 1);
  assert.equal(recoveryAttempts, 1, 'the losing challenge request must not attempt recovery-code consumption');
  assert.deepEqual(calls.filter((call) => call.sql.includes('DELETE FROM login_challenges WHERE token_hash = ? AND expires_at > ?')).map((call) => call.bindings[0]), [challengeHash, challengeHash]);

  await assert.rejects(finishLogin(request, env, { recoveryCode }, 'mock-csrf-token'), /Login challenge expired/);
  assert.equal(sessionInserts, 1, 'a consumed challenge cannot create another session');
  assert.equal(recoveryAttempts, 1, 'a consumed challenge cannot consume another recovery code');
});

// Pins the clock so the second-granular token windows can be asserted exactly at their boundaries instead of
// racing the wall clock between capturing the issue time and validateSetupToken() re-reading Date.now().
async function withFixedNow(nowMs, run) {
  const original = Date.now;
  Date.now = () => nowMs;
  try { return await run(); } finally { Date.now = original; }
}

test('setup tokens expire and invalid tokens are rejected', async () => {
  const nowSeconds = 1_700_000_000;
  const nowMs = nowSeconds * 1000;
  const { DB } = setupDatabase();
  const validate = (token) => withFixedNow(nowMs, () => validateSetupToken({ ADMIN_SETUP_TOKEN: token, DB }, token));

  assert.equal(await validate(`${nowSeconds}.mock-setup-token-value`), true, 'a token issued now is valid');
  assert.equal(await withFixedNow(nowMs, () => validateSetupToken(
    { ADMIN_SETUP_TOKEN: `${nowSeconds}.mock-setup-token-value`, DB }, `${nowSeconds}.different-token`
  )), false, 'a mismatched token is rejected');

  // Both windows are inclusive at the boundary and close one second later.
  assert.equal(await validate(`${nowSeconds + 60}.at-future-boundary-token`), true, 'issued exactly 60 seconds ahead is valid');
  assert.equal(await validate(`${nowSeconds + 61}.past-future-boundary-token`), false, 'issued 61 seconds ahead is rejected');
  assert.equal(await validate(`${nowSeconds - 1800}.at-expiry-boundary-token`), true, 'exactly 30 minutes old is valid');
  assert.equal(await validate(`${nowSeconds - 1801}.expired-mock-token`), false, 'older than 30 minutes is rejected');
});

test('failed first-admin password or TOTP validation leaves the setup token unconsumed', async () => {
  const setupToken = `${Math.floor(Date.now() / 1000)}.retryable-mock-setup-token`;
  const { DB, state } = setupDatabase();
  const env = { ...cryptoEnv, ADMIN_SETUP_TOKEN: setupToken, DB };
  const base = { totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', totpCode: 'invalid' };

  await assert.rejects(createFirstAdmin(env, { ...base, password: 'short' }, setupToken), /Password must be 14 to 128 characters/);
  await assert.rejects(createFirstAdmin(env, { ...base, password: 'mock-long-first-admin-password' }, setupToken), /Authenticator code is invalid/);
  assert.equal(state.batches, 0);
  assert.equal(state.adminExists, false);
  assert.equal(state.consumedHashes.size, 0);
});

test('first-admin setup consumes only the token hash and closes setup after success', async () => {
  const setupToken = `${Math.floor(Date.now() / 1000)}.single-use-mock-setup-token`;
  const { DB, state } = setupDatabase();
  const env = { ...cryptoEnv, ADMIN_SETUP_TOKEN: setupToken, DB };
  const totpSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const body = {
    password: 'mock-long-first-admin-password',
    totpSecret,
    totpCode: await totpCode(totpSecret)
  };

  const codes = await createFirstAdmin(env, body, setupToken);
  const tokenHash = await sha256(setupToken);
  assert.equal(codes.length, 10);
  assert.deepEqual([...state.consumedHashes], [tokenHash]);
  assert.equal(state.recoveryCodeRows, 10);
  assert.equal(state.auditRows, 1);
  assert.deepEqual(state.batchStatementOrders[0], [
    'setup_token_consumptions', 'admins',
    ...Array(10).fill('recovery_codes'), 'audit_log'
  ]);
  assert.equal(state.recoveryCodeHashes.length, 10);
  assert.ok(state.recoveryCodeHashes.every((hash) => typeof hash === 'string' && hash !== ''));
  assert.equal(state.batchBindings.includes(setupToken), false, 'plaintext setup token must not be bound to D1');
  assert.equal(state.batchBindings.includes(tokenHash), true, 'only the SHA-256 setup token hash is stored');
  assert.equal(await validateSetupToken(env, setupToken), false, 'the consumed token must not validate again');
  await assert.rejects(createFirstAdmin(env, body, setupToken), /Initial setup is already complete/);
  assert.equal(state.batches, 1);

  const status = await worker.fetch(new Request('https://zarbang.test/api/auth/status'), env);
  assert.deepEqual(await status.json(), { hasAdmin: true, setupOpen: false });
  const headers = {
    Origin: 'https://zarbang.test',
    Cookie: '__Host-zarbang_csrf=mock-csrf-token',
    'X-CSRF-Token': 'mock-csrf-token',
    'Content-Type': 'application/json'
  };
  const setupResponse = await worker.fetch(new Request('https://zarbang.test/api/auth/setup', {
    method: 'POST', headers, body: JSON.stringify({ ...body, setupToken })
  }), env);
  assert.equal(setupResponse.status, 409);
  assert.deepEqual(await setupResponse.json(), { error: 'Initial setup is already complete' });
  const totpResponse = await worker.fetch(new Request('https://zarbang.test/api/auth/setup/totp', {
    method: 'POST', headers, body: JSON.stringify({ setupToken })
  }), env);
  assert.equal(totpResponse.status, 403);
});

test('setup batch mock rolls back token hash on a later failure and permits a valid retry', async () => {
  const setupToken = `${Math.floor(Date.now() / 1000)}.rollback-mock-setup-token`;
  const { DB, state } = setupDatabase({ failOnceAfterTokenInsert: true });
  const env = { ...cryptoEnv, ADMIN_SETUP_TOKEN: setupToken, DB };
  const totpSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const body = {
    password: 'mock-long-first-admin-password',
    totpSecret,
    totpCode: await totpCode(totpSecret)
  };

  await assert.rejects(
    createFirstAdmin(env, body, setupToken),
    (error) => error.status === 409 && !error.message.includes('Injected mock failure')
  );
  assert.equal(state.rollbackCount, 1);
  assert.deepEqual(state.batchStatementOrders[0], ['setup_token_consumptions']);
  assert.equal(state.adminExists, false);
  assert.equal(state.consumedHashes.size, 0, 'the attempted token-hash insert was rolled back');
  assert.equal(state.recoveryCodeRows, 0);
  assert.deepEqual(state.recoveryCodeHashes, []);
  assert.equal(state.auditRows, 0);
  assert.deepEqual(state.batchBindings, [], 'failed transaction bindings were not committed');

  const codes = await createFirstAdmin(env, body, setupToken);
  assert.equal(codes.length, 10);
  assert.equal(state.adminExists, true);
  assert.deepEqual([...state.consumedHashes], [await sha256(setupToken)]);
  assert.equal(state.recoveryCodeRows, 10);
  assert.equal(state.auditRows, 1);
  assert.equal(state.rollbackCount, 1);
  assert.deepEqual(state.batchStatementOrders[1], [
    'setup_token_consumptions', 'admins',
    ...Array(10).fill('recovery_codes'), 'audit_log'
  ]);
});

test('concurrent first-admin setup attempts consume one token in one atomic batch', async () => {
  const setupToken = `${Math.floor(Date.now() / 1000)}.concurrent-mock-setup-token`;
  const { DB, state } = setupDatabase({ synchronizeAdminReads: true });
  const env = { ...cryptoEnv, ADMIN_SETUP_TOKEN: setupToken, DB };
  const totpSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const body = {
    password: 'mock-long-first-admin-password',
    totpSecret,
    totpCode: await totpCode(totpSecret)
  };

  const outcomes = await Promise.allSettled([
    createFirstAdmin(env, body, setupToken),
    createFirstAdmin(env, body, setupToken)
  ]);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const failures = outcomes.filter((outcome) => outcome.status === 'rejected');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].reason.status, 409);
  assert.equal(failures[0].reason.message, 'Initial setup could not be completed; setup may already be complete');
  assert.equal(JSON.stringify(failures[0].reason).includes('UNIQUE constraint'), false);
  assert.equal(state.batches, 2);
  assert.equal(state.adminExists, true);
  assert.deepEqual([...state.consumedHashes], [await sha256(setupToken)]);
  assert.equal(state.recoveryCodeRows, 10);
  assert.equal(state.batchBindings.includes(setupToken), false);
});

test('Persian contact address survives UTF-8 JSON round-trip', () => {
  const address = 'قزوین، خیابان فردوسی، کوچه ۲۴، پلاک ۲۵۱';
  assert.equal(JSON.parse(JSON.stringify(address)), address);
  assert.equal(Buffer.from(address, 'utf8').toString('utf8'), address);
});

test('public page markdown rejects raw HTML', () => {
  assert.equal(validateMarkdown('# Rules\n\n- A clear step'), '# Rules\n\n- A clear step');
  assert.throws(() => validateMarkdown('<img src=x onerror=alert(1)>'), /HTML is not allowed/);
});

test('product validation rejects invalid timing, prices and arbitrary artwork', () => {
  const base = { slug: 'object-orbit', title: 'Orbit', basePriceToman: 1000, entryFeeToman: 100, status: 'open', opensAt: 2000, closesAt: 1000 };
  assert.throws(() => validateProduct(base), /after opening/);
  assert.throws(() => validateProduct({ ...base, closesAt: 3000, basePriceToman: -1 }), /Prices/);
  assert.throws(() => validateProduct({ ...base, closesAt: 3000, artworkKey: '../../private.svg' }), /Artwork key/);
});

// Audit item 4: the invisible-mark class that cleans a customer display name, a media label and a delivery address was
// never applied to Owner-authored product copy. A stored U+202E reorders the public catalog line and the CSV export, and
// the Owner cannot see or delete a character that renders as nothing — so the marks are stripped, not rejected.
test('product copy loses the invisible marks that would reorder it', () => {
  const clean = validateProduct({
    slug: 'object-orbit', basePriceToman: 1000, entryFeeToman: 100, status: 'open',
    title: 'Orbit\u202Edoc', description: 'cast\u200bresin\nsecond line',
    specs: [{ label: 'Size\u200f', value: '40\u00ad×60\u{e0041}' }],
    translations: { fa: { title: 'زرنگ\u202a\u2066', description: 'متن\u2060', specs: [] } }
  });
  assert.equal(clean.title, 'Orbitdoc');
  assert.equal(clean.description, 'castresin\nsecond line', 'a description keeps its own line break and loses only the marks');
  assert.deepEqual(clean.specs, [{ label: 'Size', value: '40×60' }]);
  assert.equal(clean.translations.fa.title, 'زرنگ');
  assert.equal(clean.translations.fa.description, 'متن');
  // A mark is stripped; a value that was never text still fails as it did before, instead of being cleaned into a string.
  assert.throws(() => validateProduct({ slug: 'object-orbit', title: 42, basePriceToman: 1, entryFeeToman: 0 }), /must be text/);
  assert.throws(() => validateProduct({ slug: 'object-orbit', title: '\u202E\u200b', basePriceToman: 1, entryFeeToman: 0 }), /invalid length/);
});

test('public catalog maps D1 products into the static page contract without exposing hidden fields', () => {
  const result = toPublicProduct({
    id: 'internal-d1-id', slug: 'object-orbit', title: 'Orbit', description: 'A sample product',
    specs: [{ label: 'Material', value: 'Polymer' }], artworkKey: 'art-orbit',
    basePriceToman: 120000, entryFeeToman: 2500, opensAt: 500, closesAt: 3000,
    status: 'open', hidden: false, displayOrder: 2
  }, 1000);
  assert.deepEqual(result, {
    id: 'object-orbit', name: 'Orbit', description: 'A sample product', sample: false,
    status: 'open', basePriceToman: 120000, entryFeeToman: 2500,
    opensAt: new Date(500).toISOString(), closesAt: new Date(3000).toISOString(),
    specifications: Object.assign(Object.create(null), { Material: 'Polymer' }), artwork: 'art-orbit'
  });
  assert.equal(toPublicProduct({ ...{
    slug: 'object-orbit', title: 'Orbit', description: '', specs: [], artworkKey: 'art-orbit',
    basePriceToman: 1, entryFeeToman: 1, opensAt: 2000, closesAt: 3000, status: 'open'
  } }, 5000).status, 'ended');
  assert.equal(toPublicProduct({
    slug: 'object-orbit', title: 'Orbit', description: '', specs: [], artworkKey: 'art-orbit',
    basePriceToman: 1, entryFeeToman: 1, opensAt: 2000, closesAt: 3000, status: 'open'
  }, 1000).status, 'not-open');
});

test('site settings preserve the exact supplied Persian address', () => {
  const address = 'قزوین، خیابان فردوسی، کوچه ۲۴، پلاک ۲۵۱';
  const settings = validateSettings({ phone: '+98-28-33322811', phoneMobile: '0912-000-0000', addressEn: 'Qazvin, Ferdowsi St., Alley 24, No. 251', addressFa: address, defaultGateway: 'zibal', visitorsChooseGateway: false });
  assert.equal(settings.addressFa, address);
  assert.equal(settings.phoneMobile, '0912-000-0000');
});

// The four contact facts are four independent values, and the two numbers share one shape rule so the owner can keep
// either the local (028…, 0912…) or the international (+98…) form they prefer. Fictional digits only: a committed
// fixture must never carry a real subscriber number.
test('contact settings require both numbers and reject anything that is not a phone', () => {
  const base = { phone: '028-000-0000', phoneMobile: '0912-000-0000', addressEn: 'No. 1, Example Street, Qazvin, Iran', addressFa: 'قزوین، خیابان نمونه، پلاک ۱' };
  assert.deepEqual(validateContactSettings(base), base);
  assert.equal(validateContactSettings({ ...base, phoneMobile: '  0912 000 0000  ' }).phoneMobile, '0912 000 0000');
  assert.equal(validateContactSettings({ ...base, phoneMobile: '+98-912-000-0000' }).phoneMobile, '+98-912-000-0000');
  for (const bad of [undefined, '', 'call us', '0912<script>', '0912']) {
    assert.throws(() => validateContactSettings({ ...base, phoneMobile: bad }), /Mobile phone/, 'a mobile number of ' + JSON.stringify(bad) + ' must be refused');
  }
});

test('CSV cells neutralize formula prefixes after whitespace', () => {
  assert.equal(parseCsvCell('=2+2'), '"\'=2+2"');
  assert.equal(parseCsvCell('  +SUM(A1:A2)'), '"\'  +SUM(A1:A2)"');
  assert.equal(parseCsvCell('@cmd'), '"\'@cmd"');
  assert.equal(parseCsvCell('plain, "quoted"'), '"plain, ""quoted"""');
});

test('Zibal adapter remains behind its injected transport guard', async () => {
  assert.equal(zibalAdapter.key, 'zibal');
  assert.equal(ZIBAL_DOCS_VERIFIED, false);
  await assert.rejects(zibalAdapter.createPayment({
    merchant: 'test-merchant', amountToman: 25000,
    callbackUrl: 'https://example.invalid/callback'
  }), /Injected transport is required; global fetch is prohibited/);
  await assert.rejects(zibalAdapter.verifyPayment({
    callback: { trackId: 123 }, merchant: 'test-merchant', expectedAmountToman: 25000
  }), /Injected transport is required; global fetch is prohibited/);
  await assert.rejects(zibalAdapter.inquiryPayment({
    trackId: 123, merchant: 'test-merchant'
  }), /Injected transport is required; global fetch is prohibited/);
});

test('Zibal createPayment converts Toman and builds request using only the injected mock', async () => {
  const calls = [];
  const created = await zibalAdapter.createPayment({
    merchant: '  test-merchant  ', amountToman: 25000,
    callbackUrl: ' https://example.invalid/callback ', orderId: ' ORD-101 ', mode: 'sandbox',
    transport: async (url, init) => {
      calls.push({ url, init });
      return { result: 100, trackId: 54321 };
    }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://gateway.zibal.ir/v1/request');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    merchant: 'test-merchant', amount: 250000,
    callbackUrl: 'https://example.invalid/callback', orderId: 'ORD-101'
  });
  assert.equal(created.ok, true);
  assert.equal(created.amountToman, 25000);
  assert.equal(created.amountRial, 250000);
  assert.equal(created.trackId, 54321);
  assert.equal(created.paymentUrl, 'https://gateway.zibal.ir/start/54321');
});

test('Zibal parses callback parameters and rejects malformed track IDs', () => {
  assert.deepEqual(zibalAdapter.parseCallback('success=1&trackId=987654&orderId=ORD-1&status=1'), {
    gatewayKey: 'zibal', trackId: 987654, reference: '987654', orderId: 'ORD-1',
    providerStatus: 1, needsVerify: true
  });
  assert.equal(zibalAdapter.parseCallback('success=0&trackId=nope').trackId, null);
  assert.equal(zibalAdapter.parseCallback('success=0&trackId=nope').needsVerify, false);
  assert.equal(zibalAdapter.parseCallback(new URLSearchParams('trackId=42&success=true')).needsVerify, true);
});

test('Zibal verification handles success, already-verified and unpaid result codes through mock transport', async () => {
  const calls = [];
  const responses = new Map([
    // A verify body exactly as the official document describes it, card fields included, so the test proves none of
    // them survive the adapter rather than trusting that nobody reads them.
    [987654, {
      result: 100, message: 'پرداخت با موفقیت تایید شد', status: 1, amount: 150000, orderId: 'ORD-1',
      refNumber: 44007712033, paidAt: '2026-12-30T09:15:00.000Z', description: 'Zarbang deposit',
      cardNumber: '62741212****4444', hashedCardNumber: '432DA439OSD345'
    }],
    [201001, { result: 201, status: 1 }],
    [202002, { result: 202, status: 2 }]
  ]);
  const transport = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return responses.get(calls.at(-1).body.trackId);
  };
  const makeInput = (trackId) => ({
    callback: { trackId }, merchant: 'test-merchant', expectedAmountToman: 15000,
    expectedOrderId: 'ORD-1', transport
  });
  const success = await zibalAdapter.verifyPayment(makeInput(987654));
  assert.deepEqual(success, {
    verified: true, alreadyVerified: false, failureCode: null,
    resultCode: 100, providerStatus: 1, moneyState: 'paid',
    trackId: 987654, refNumber: 44007712033, reference: '44007712033',
    message: 'پرداخت با موفقیت تایید شد', amountRial: 150000, feeRial: null,
    orderId: 'ORD-1', paidAt: '2026-12-30T09:15:00.000Z', verifiedAt: null, createdAt: null
  });
  // trackId is the payment session, refNumber is the transaction that settled. The ledger reference must be the
  // latter, because the session id says nothing to the provider when a payment is queried months later.
  assert.notEqual(success.reference, String(success.trackId));
  assert.equal(JSON.stringify(success).includes('62741212'), false, 'a masked card number never leaves the adapter');
  assert.equal(JSON.stringify(success).includes('432DA439OSD345'), false, 'a hashed card number never leaves the adapter');
  assert.equal(JSON.stringify(success).includes('Zarbang deposit'), false, 'the provider description is not forwarded');
  const already = await zibalAdapter.verifyPayment(makeInput(201001));
  assert.equal(already.alreadyVerified, true);
  assert.equal(already.resultCode, 201);
  const unpaid = await zibalAdapter.verifyPayment(makeInput(202002));
  assert.equal(unpaid.verified, false);
  assert.equal(unpaid.failureCode, 'verification_unpaid');
  assert.equal(unpaid.resultCode, 202);
  assert.ok(calls.every((call) => call.url === 'https://gateway.zibal.ir/v1/verify'));
  assert.ok(calls.every((call) => call.body.merchant === 'test-merchant'));
});

test('Zibal parses the documented lazy callback body and keeps card fields out of it', () => {
  // The lazy flow POSTs JSON instead of appending a query string, with every value typed as a string and the status
  // left null until the merchant verifies. A parser that only understood the GET form would read this as no payment.
  const parsed = zibalAdapter.parseCallback({
    success: '1', trackId: '15966442233311', orderId: '1234', status: null,
    cardNumber: '62741****44', hashedCardNumber: '432DA439OSD345'
  });
  assert.deepEqual(parsed, {
    gatewayKey: 'zibal', trackId: 15966442233311, reference: '15966442233311',
    orderId: '1234', providerStatus: null, needsVerify: true
  });
  assert.equal(JSON.stringify(parsed).includes('62741'), false);
  assert.equal(JSON.stringify(parsed).includes('432DA439'), false);
  assert.equal(zibalAdapter.parseCallback({ success: '0', trackId: '15966442233311' }).needsVerify, false);
  assert.equal(zibalAdapter.parseCallback({ success: true, trackId: 7 }).trackId, 7);
  assert.equal(zibalAdapter.parseCallback({}).trackId, null);
  assert.equal(zibalAdapter.parseCallback(null).needsVerify, false);
});

test('Zibal inquiry reports status, fee and reference without ever claiming confirmation', async () => {
  const calls = [];
  const inquiry = await zibalAdapter.inquiryPayment({
    trackId: 15966442233311, merchant: '  test-merchant  ',
    transport: async (url, init) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body) });
      return {
        result: 100, message: 'ok', status: 1, amount: 250000, wage: 9000,
        refNumber: 44007712033, orderId: 'ORD-9', cardNumber: '62741****44',
        createdAt: '2026-12-30T09:00:00.000Z', paidAt: '2026-12-30T09:10:00.000Z',
        verifiedAt: '2026-12-30T09:12:00.000Z'
      };
    }
  });
  assert.deepEqual(calls, [{
    url: 'https://gateway.zibal.ir/v1/inquiry', method: 'POST',
    body: { merchant: 'test-merchant', trackId: 15966442233311 }
  }]);
  assert.equal(inquiry.verified, false, 'an inquiry reports the session, it does not confirm it');
  assert.equal(inquiry.failureCode, null);
  assert.equal(inquiry.moneyState, 'paid');
  assert.equal(inquiry.amountRial, 250000);
  assert.equal(inquiry.feeRial, 9000, 'wage is the provider fee in Rial and inquiry is its only source');
  assert.equal(inquiry.reference, '44007712033');
  assert.deepEqual([inquiry.createdAt, inquiry.paidAt, inquiry.verifiedAt], [
    '2026-12-30T09:00:00.000Z', '2026-12-30T09:10:00.000Z', '2026-12-30T09:12:00.000Z'
  ]);
  assert.equal(JSON.stringify(inquiry).includes('62741'), false);
});

test('Zibal maps every documented payment status and reports an unlisted one as unknown', async () => {
  const stateOf = async (status) => (await zibalAdapter.inquiryPayment({
    trackId: 5, merchant: 'test-merchant', transport: async () => ({ result: 100, status })
  })).moneyState;
  assert.equal(await stateOf(1), 'paid');
  assert.equal(await stateOf(2), 'paid_unverified');
  assert.equal(await stateOf(-1), 'pending');
  assert.equal(await stateOf(15), 'refunded');
  assert.equal(await stateOf(16), 'refunding');
  assert.equal(await stateOf(18), 'reversed');
  for (const failed of [-2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 21]) {
    assert.equal(await stateOf(failed), 'failed', `status ${failed} is a failed payment`);
  }
  assert.equal(await stateOf(99), 'unknown', 'a status the document does not list is never assumed to be money');
  assert.equal(await stateOf(null), 'unknown');

  // A refunded or reversed payment arrives at the ledger as a report, not as a capture the platform may credit.
  const refunded = await zibalAdapter.verifyPayment({
    callback: { trackId: 5 }, merchant: 'test-merchant', expectedAmountToman: 25000,
    transport: async () => ({ result: 100, status: 15, amount: 250000 })
  });
  assert.equal(refunded.verified, false);
  assert.equal(refunded.moneyState, 'refunded');
  assert.equal(refunded.failureCode, 'verification_unpaid');
});

test('Zibal refuses a merchant-less verify or inquiry before any request is made', async () => {
  let reached = false;
  const transport = async () => { reached = true; return { result: 100, status: 1 }; };
  await assert.rejects(zibalAdapter.verifyPayment({ callback: { trackId: 5 }, merchant: '  ', transport }), /merchant key is required for verification/);
  await assert.rejects(zibalAdapter.inquiryPayment({ trackId: 5, merchant: null, transport }), /merchant key is required for inquiry/);
  assert.equal(reached, false);
});

test('Zibal rejects decimal Toman and a real transport is never selected implicitly', async () => {
  let fetchCalled = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalled = true; throw new Error('network must not run'); };
  try {
    await assert.rejects(zibalAdapter.createPayment({
      merchant: 'test-merchant', amountToman: 25.5,
      callbackUrl: 'https://example.invalid/callback', transport: async () => ({ result: 100, trackId: 1 })
    }), /safe integer/);
    await assert.rejects(zibalAdapter.verifyPayment({
      callback: { trackId: 123 }, merchant: 'test-merchant', expectedAmountToman: 25.5,
      transport: async () => ({ result: 100, status: 1 })
    }), /safe integer/);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('admin order list and detail use the same opaque entries.id and return 404 for unknown IDs', async () => {
  const entryId = 'b64url_token-Entry_0123456789';
  const sessionToken = 'mock-admin-session-token';
  const now = Date.now();
  const session = {
    id: 'mock-session-id',
    token_hash: await sha256(sessionToken),
    csrf_hash: await sha256('mock-csrf-token'),
    created_at: now,
    last_seen_at: now,
    absolute_expires_at: now + 60_000,
    revoked_at: null
  };
  const statements = [];
  const orderRow = {
    id: entryId,
    product_id: 'product-1',
    product_title: 'Test object',
    participant_name: 'Test participant',
    phone: '+98-9123456789',
    contact_method: 'phone',
    payment_status: 'pending',
    entry_status: 'active',
    amount_toman: 2500,
    gateway_key: 'simulator',
    provider_reference: 'SIM-test',
    created_at: now
  };
  const listedOrder = {
    id: entryId,
    product_id: orderRow.product_id,
    product_title: orderRow.product_title,
    participant_name: orderRow.participant_name,
    payment_status: orderRow.payment_status,
    amount_toman: orderRow.amount_toman,
    gateway_key: orderRow.gateway_key,
    provider_reference: orderRow.provider_reference,
    created_at: orderRow.created_at
  };
  const paymentAttempt = {
    id: 'payment-attempt-1',
    gateway_key: 'simulator',
    amount_toman: 2500,
    status: 'pending',
    provider_reference: 'SIM-test',
    created_at: now,
    verified_at: null
  };
  const env = {
    DB: {
      prepare(sql) {
        const statement = {
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            statements.push({ sql, bindings: this.bindings, method: 'first' });
            if (sql.includes('FROM sessions WHERE token_hash')) {
              return this.bindings[0] === session.token_hash ? session : null;
            }
            if (sql.includes('SELECT COUNT(*) AS total')) return { total: 1 };
            if (sql.includes('WHERE e.id = ?')) {
              return this.bindings[0] === entryId ? orderRow : null;
            }
            if (sql.includes('FROM test_payment_orders')) return null;
            throw new Error(`Unexpected D1 first() query: ${sql}`);
          },
          async all() {
            statements.push({ sql, bindings: this.bindings, method: 'all' });
            if (sql.includes('SELECT e.id AS id')) return { results: [listedOrder] };
            if (sql.includes('FROM gateway_payments WHERE entry_id = ?')) return { results: [paymentAttempt] };
            throw new Error(`Unexpected D1 all() query: ${sql}`);
          }
        };
        return statement;
      }
    }
  };
  const cookie = `__Host-zarbang_session=${sessionToken}`;
  const call = (path) => worker.fetch(new Request(`https://zarbang.test${path}`, {
    headers: { Cookie: cookie }
  }), env);

  const listResponse = await call(`/api/admin/orders?q=${encodeURIComponent(entryId)}`);
  assert.equal(listResponse.status, 200);
  const listData = await listResponse.json();
  assert.equal(listData.items[0].id, entryId);
  assert.equal(typeof listData.items[0].id, 'string');
  assert.equal('phone' in listData.items[0], false);

  const listQuery = statements.find((item) => item.method === 'all' && item.sql.includes('SELECT e.id AS id'));
  assert.ok(listQuery);
  assert.match(listQuery.sql, /e\.id LIKE \?/);
  assert.doesNotMatch(listQuery.sql, /\browid\b/i);

  const exactIdFromList = listData.items[0].id;
  const detailResponse = await call(`/api/admin/orders/${encodeURIComponent(exactIdFromList)}`);
  assert.equal(detailResponse.status, 200);
  const detailData = await detailResponse.json();
  assert.equal(detailData.order.id, entryId);
  assert.equal(detailData.order.phone, undefined);
  assert.match(detailData.order.phone_masked, /6789$/);
  assert.doesNotMatch(detailData.order.phone_masked, /912345/);
  assert.deepEqual(detailData.attempts, [paymentAttempt]);

  const detailQuery = statements.find((item) => item.method === 'first' && item.sql.includes('WHERE e.id = ?'));
  assert.ok(detailQuery);
  assert.deepEqual(detailQuery.bindings, [entryId]);
  assert.doesNotMatch(detailQuery.sql, /\browid\b/i);
  const attemptsQuery = statements.find((item) => item.method === 'all' && item.sql.includes('FROM gateway_payments WHERE entry_id = ?'));
  assert.ok(attemptsQuery);
  assert.deepEqual(attemptsQuery.bindings, [entryId]);
  for (const field of ['attempt_no', 'provider_result_code', 'provider_status', 'verification_attempts', 'failure_code', 'callback_received_at']) {
    assert.match(attemptsQuery.sql, new RegExp(`\\b${field}\\b`));
  }

  const unknownResponse = await call('/api/admin/orders/unknown_Order-123456');
  assert.equal(unknownResponse.status, 404);
  assert.deepEqual(await unknownResponse.json(), { error: 'Order not found' });
});

test('contact settings endpoint updates only contact keys and preserves gateway values and timestamps', async () => {
  const sessionToken = 'mock-contact-settings-session';
  const csrfToken = 'mock-contact-settings-csrf';
  const now = Date.now();
  const session = {
    id: 'mock-contact-settings-session-id',
    token_hash: await sha256(sessionToken),
    csrf_hash: await sha256(csrfToken),
    created_at: now,
    last_seen_at: now,
    absolute_expires_at: now + 60_000,
    revoked_at: null
  };
  const settingsRows = {
    phone: { setting_value: '+98-28-33322811', updated_at: 101 },
    phone_mobile: { setting_value: '0912-000-0000', updated_at: 104 },
    address_en: { setting_value: 'Old English address', updated_at: 102 },
    address_fa: { setting_value: 'نشانی قبلی', updated_at: 103 },
    default_gateway: { setting_value: 'zibal', updated_at: 501 },
    visitors_choose_gateway: { setting_value: '1', updated_at: 502 }
  };
  const gatewaySnapshot = {
    default_gateway: { ...settingsRows.default_gateway },
    visitors_choose_gateway: { ...settingsRows.visitors_choose_gateway }
  };
  const batches = [];
  let auditRows = 0;
  const env = {
    DB: {
      prepare(sql) {
        const statement = {
          sql,
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            if (sql.includes('FROM sessions WHERE token_hash')) {
              return this.bindings[0] === session.token_hash ? session : null;
            }
            throw new Error(`Unexpected contact-settings D1 first() query: ${sql}`);
          },
          async run() {
            if (sql.includes('INSERT INTO audit_log')) {
              auditRows += 1;
              return { meta: { changes: 1 } };
            }
            throw new Error(`Unexpected contact-settings D1 run() query: ${sql}`);
          }
        };
        return statement;
      },
      async batch(statements) {
        batches.push(statements);
        for (const statement of statements) {
          assert.match(statement.sql, /INSERT INTO site_settings\(setting_key, setting_value, updated_at\) VALUES \(\?, \?, \?\)/);
          const [key, value, updatedAt] = statement.bindings;
          assert.ok(['phone', 'phone_mobile', 'address_en', 'address_fa'].includes(key));
          settingsRows[key] = { setting_value: value, updated_at: updatedAt };
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      }
    }
  };
  const headers = {
    Cookie: `__Host-zarbang_session=${sessionToken}; __Host-zarbang_csrf=${csrfToken}`,
    Origin: 'https://zarbang.test',
    'Content-Type': 'application/json',
    'X-CSRF-Token': csrfToken
  };
  const contactSettings = {
    phone: '+98-21-12345678',
    phoneMobile: '0912-123-4567',
    addressEn: 'Qazvin, Example Street 12',
    addressFa: 'قزوین، خیابان نمونه، پلاک ۱۲'
  };

  const response = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/contact', {
    method: 'PUT', headers, body: JSON.stringify(contactSettings)
  }), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { settings: contactSettings });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, 4);
  assert.deepEqual(batches[0].map((statement) => statement.bindings[0]).sort(), ['address_en', 'address_fa', 'phone', 'phone_mobile']);
  assert.equal(new Set(batches[0].map((statement) => statement.bindings[2])).size, 1);
  assert.deepEqual(settingsRows.phone, { setting_value: contactSettings.phone, updated_at: batches[0][0].bindings[2] });
  assert.deepEqual(settingsRows.phone_mobile, { setting_value: contactSettings.phoneMobile, updated_at: batches[0][0].bindings[2] });
  assert.deepEqual(settingsRows.address_en, { setting_value: contactSettings.addressEn, updated_at: batches[0][0].bindings[2] });
  assert.deepEqual(settingsRows.address_fa, { setting_value: contactSettings.addressFa, updated_at: batches[0][0].bindings[2] });
  assert.deepEqual({
    default_gateway: settingsRows.default_gateway,
    visitors_choose_gateway: settingsRows.visitors_choose_gateway
  }, gatewaySnapshot);
  assert.equal(auditRows, 1);

  const invalidResponse = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/contact', {
    method: 'PUT', headers, body: JSON.stringify({ ...contactSettings, phone: 'bad' })
  }), env);
  assert.equal(invalidResponse.status, 400);
  assert.equal(batches.length, 1);

  // A missing mobile is refused the same way, so the public contact block can never be half-saved into an empty row.
  const missingMobileResponse = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/contact', {
    method: 'PUT', headers, body: JSON.stringify({ ...contactSettings, phoneMobile: undefined })
  }), env);
  assert.equal(missingMobileResponse.status, 400);
  assert.equal(batches.length, 1, 'a refused contact save must not open a second batch');
  assert.deepEqual({
    default_gateway: settingsRows.default_gateway,
    visitors_choose_gateway: settingsRows.visitors_choose_gateway
  }, gatewaySnapshot);

  const unauthenticatedResponse = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/contact', {
    method: 'PUT',
    headers: { Origin: 'https://zarbang.test', 'Content-Type': 'application/json' },
    body: JSON.stringify(contactSettings)
  }), env);
  assert.equal(unauthenticatedResponse.status, 401);
  assert.equal(batches.length, 1);
  assert.deepEqual({
    default_gateway: settingsRows.default_gateway,
    visitors_choose_gateway: settingsRows.visitors_choose_gateway
  }, gatewaySnapshot);
});

test('Enamad settings accept only an identifier, a safe code token, and an enabled flag', () => {
  assert.deepEqual(validateEnamadSettings({ id: '26727', code: 'qnBLcFM2jMY3t8TbLl1y', enabled: true }), {
    id: '26727', code: 'qnBLcFM2jMY3t8TbLl1y', enabled: true
  });
  assert.throws(() => validateEnamadSettings({ id: '26727', code: '<script>alert(1)</script>', enabled: true }), /Enamad code format is invalid/);
  assert.throws(() => validateEnamadSettings({ id: '26727', code: 'qnBLcFM2jMY3t8TbLl1y', enabled: true, html: '<script>' }), /unsupported fields/);
  assert.throws(() => validateEnamadSettings({ id: '2x', code: 'qnBLcFM2jMY3t8TbLl1y', enabled: true }), /identifier format is invalid/);
});

test('Enamad admin settings are authenticated, saved atomically, and exposed publicly only as display parameters', async () => {
  const sessionToken = 'mock-enamad-session';
  const csrfToken = 'mock-enamad-csrf';
  const now = Date.now();
  const session = {
    id: 'mock-enamad-session-id', token_hash: await sha256(sessionToken), csrf_hash: await sha256(csrfToken),
    created_at: now, last_seen_at: now, absolute_expires_at: now + 60_000, revoked_at: null
  };
  const original = { id: '26727', code: 'qnBLcFM2jMY3t8TbLl1y', enabled: true };
  let storedValue = JSON.stringify(original);
  let previousValue = null;
  let restoreTempValue = null;
  const auditActions = [];
  let failNextBatchAtAudit = false;
  let batchCount = 0;
  let publicSettingsSql = '';
  const env = {
    PUBLIC_ORIGIN: 'https://zarbang.test',
    DB: {
      prepare(sql) {
        const statement = {
          sql, bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            if (sql.includes('FROM sessions WHERE token_hash')) return this.bindings[0] === session.token_hash ? session : null;
            if (sql.includes('FROM site_settings WHERE setting_key = ?')) {
              const rows = { enamad_config: storedValue, enamad_previous_config: previousValue, enamad_restore_temp: restoreTempValue };
              return rows[this.bindings[0]] == null ? null : { setting_value: rows[this.bindings[0]] };
            }
            throw new Error(`Unexpected Enamad D1 first() query: ${sql}`);
          },
          async all() {
            if (sql.includes('FROM products WHERE hidden = 0')) return { results: [] };
            if (sql.includes('FROM site_pages')) return { results: [] };
            if (sql.includes('FROM site_settings WHERE setting_key IN')) {
              publicSettingsSql = sql;
              return { results: [{ setting_key: 'phone', setting_value: '+98-28-33322811' }] };
            }
            throw new Error(`Unexpected Enamad D1 all() query: ${sql}`);
          }
        };
        return statement;
      },
      async batch(statements) {
        batchCount += 1;
        const transaction = {
          current: storedValue,
          previous: previousValue,
          temp: restoreTempValue,
          audit: [...auditActions]
        };
        const byKey = (key) => ({ enamad_config: transaction.current, enamad_previous_config: transaction.previous, enamad_restore_temp: transaction.temp })[key];
        for (const statement of statements) {
          const { sql, bindings } = statement;
          if (sql.startsWith('INSERT OR IGNORE INTO site_settings')) {
            if (bindings[0] === 'enamad_config' && transaction.current == null) transaction.current = bindings[1];
          } else if (sql.startsWith('INSERT INTO site_settings') && sql.includes('(SELECT setting_value FROM site_settings WHERE setting_key = ?)')) {
            const value = byKey(bindings[1]);
            if (bindings[0] === 'enamad_previous_config') transaction.previous = value;
            else if (bindings[0] === 'enamad_restore_temp') transaction.temp = value;
            else throw new Error(`Unexpected Enamad snapshot key: ${bindings[0]}`);
          } else if (sql.startsWith('INSERT INTO site_settings')) {
            assert.equal(bindings[0], 'enamad_config');
            transaction.current = bindings[1];
          } else if (sql.startsWith('UPDATE site_settings')) {
            const value = byKey(bindings[0]);
            if (bindings[2] === 'enamad_config') transaction.current = value;
            else if (bindings[2] === 'enamad_previous_config') transaction.previous = value;
            else throw new Error(`Unexpected Enamad restore target: ${bindings[2]}`);
          } else if (sql.startsWith('DELETE FROM site_settings')) {
            assert.equal(bindings[0], 'enamad_restore_temp');
            transaction.temp = null;
          } else if (sql.startsWith('INSERT INTO audit_log')) {
            if (failNextBatchAtAudit) {
              failNextBatchAtAudit = false;
              throw new Error('private mock database failure after configuration statements');
            }
            transaction.audit.push(bindings[0]);
          } else {
            throw new Error(`Unexpected Enamad batch statement: ${sql}`);
          }
        }
        storedValue = transaction.current;
        previousValue = transaction.previous;
        restoreTempValue = transaction.temp;
        auditActions.splice(0, auditActions.length, ...transaction.audit);
        return statements.map(() => ({ meta: { changes: 1 } }));
      }
    }
  };
  const authHeaders = {
    Cookie: `__Host-zarbang_session=${sessionToken}; __Host-zarbang_csrf=${csrfToken}`,
    Origin: 'https://zarbang.test', 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken
  };

  const unauthenticated = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad'), env);
  assert.equal(unauthenticated.status, 401);

  const loaded = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad', { headers: { Cookie: authHeaders.Cookie } }), env);
  assert.equal(loaded.status, 200);
  const loadedBody = await loaded.json();
  assert.deepEqual(loadedBody.enamad, original);
  assert.equal(loadedBody.hasPrevious, false);
  assert.match(loadedBody.embedCode, /^<a href="https:\/\/trustseal\.enamad\.ir\//);
  assert.equal(loadedBody.embedCode.includes('<script'), false);

  const restoreUnavailable = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad/restore', {
    method: 'POST', headers: authHeaders, body: JSON.stringify({})
  }), env);
  assert.equal(restoreUnavailable.status, 409);
  assert.equal(batchCount, 0);

  const invalid = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad', {
    method: 'PUT', headers: authHeaders,
    body: JSON.stringify({ id: '26727', code: '<script>alert(1)</script>', enabled: false })
  }), env);
  assert.equal(invalid.status, 400);
  assert.equal(batchCount, 0);
  assert.equal(storedValue, JSON.stringify(original));
  assert.equal(previousValue, null);

  failNextBatchAtAudit = true;
  const failed = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad', {
    method: 'PUT', headers: authHeaders,
    body: JSON.stringify({ id: '26727', code: 'newSafeCode_123', enabled: false })
  }), env);
  assert.equal(failed.status, 500);
  assert.doesNotMatch((await failed.json()).error, /private mock/);
  assert.equal(storedValue, JSON.stringify(original), 'failed batch keeps the previous configuration');
  assert.equal(previousValue, null, 'failed save does not commit the prior snapshot');
  assert.deepEqual(auditActions, [], 'failed save does not commit an audit row');

  const updated = { id: '123456', code: 'newSafeCode_123', enabled: false };
  const saved = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad', {
    method: 'PUT', headers: authHeaders, body: JSON.stringify(updated)
  }), env);
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.deepEqual(savedBody.enamad, updated);
  assert.equal(savedBody.hasPrevious, true);
  assert.equal(JSON.parse(storedValue).enabled, false);
  assert.deepEqual(JSON.parse(previousValue), original);
  assert.deepEqual(auditActions, ['settings.update']);

  const reloaded = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad', { headers: { Cookie: authHeaders.Cookie } }), env);
  const reloadedBody = await reloaded.json();
  assert.deepEqual(reloadedBody.enamad, updated);
  assert.equal(reloadedBody.hasPrevious, true);

  const invalidRestore = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad/restore', {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ id: 'should-not-be-accepted' })
  }), env);
  assert.equal(invalidRestore.status, 400);

  const restoreWithoutOrigin = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad/restore', {
    method: 'POST', headers: { Cookie: authHeaders.Cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: '{}'
  }), env);
  assert.equal(restoreWithoutOrigin.status, 403);
  const restoreWithoutCsrf = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad/restore', {
    method: 'POST', headers: { Cookie: authHeaders.Cookie, Origin: 'https://zarbang.test', 'Content-Type': 'application/json' }, body: '{}'
  }), env);
  assert.equal(restoreWithoutCsrf.status, 403);

  failNextBatchAtAudit = true;
  const failedRestore = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad/restore', {
    method: 'POST', headers: authHeaders, body: JSON.stringify({})
  }), env);
  assert.equal(failedRestore.status, 500);
  assert.equal(storedValue, JSON.stringify(updated), 'failed restore keeps the active configuration');
  assert.equal(previousValue, JSON.stringify(original), 'failed restore keeps the prior configuration');
  assert.equal(restoreTempValue, null, 'failed restore does not persist its temporary swap value');
  assert.deepEqual(auditActions, ['settings.update'], 'failed restore does not commit its audit row');

  const restored = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad/restore', {
    method: 'POST', headers: authHeaders, body: JSON.stringify({})
  }), env);
  assert.equal(restored.status, 200);
  const restoredBody = await restored.json();
  assert.deepEqual(restoredBody.enamad, original);
  assert.equal(restoredBody.hasPrevious, true);
  assert.deepEqual(JSON.parse(storedValue), original);
  assert.deepEqual(JSON.parse(previousValue), updated, 'restore keeps the displaced active value as the next prior version');
  assert.equal(restoreTempValue, null);
  assert.deepEqual(auditActions, ['settings.update', 'settings.restore']);

  const publicResponse = await worker.fetch(new Request('https://zarbang.test/api/public/enamad'), env);
  assert.equal(publicResponse.status, 200);
  const publicBody = await publicResponse.json();
  assert.deepEqual(publicBody, original);
  assert.equal(Object.hasOwn(publicBody, 'hasPrevious'), false);
  assert.equal(Object.hasOwn(publicBody, 'previous'), false);

  const publicSite = await worker.fetch(new Request('https://zarbang.test/api/public/site'), env);
  assert.equal(publicSite.status, 200);
  const publicSiteBody = await publicSite.json();
  assert.equal(Object.hasOwn(publicSiteBody.settings, 'enamad_config'), false);
  // This database has no site_mode row, so it resolves to the fail-closed default: the contact settings must not be
  // queried at all, which is what makes "closed means nothing was read" observable instead of inferred.
  assert.equal(publicSettingsSql, '', 'a closed site must never issue the contact settings query');
  assert.deepEqual(publicSiteBody.settings, {});

  const unauthenticatedSave = await worker.fetch(new Request('https://zarbang.test/api/admin/enamad', {
    method: 'PUT', headers: { Origin: 'https://zarbang.test', 'Content-Type': 'application/json' },
    body: JSON.stringify(updated)
  }), env);
  assert.equal(unauthenticatedSave.status, 401);
});
