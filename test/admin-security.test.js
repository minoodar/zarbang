import test from 'node:test';
import assert from 'node:assert/strict';
import { encryptSecret, hashPassword, sha256, totpCode, totpStepForCode } from '../worker/src/security.js';
import {
  assertAdminOperationNotLocked, clearAdminOperationFailures, consumeTotpStep,
  recordAdminOperationFailure
} from '../worker/src/auth.js';
import worker from '../worker/src/index.js';

const keyV1 = Buffer.alloc(32, 7).toString('base64');
const cryptoEnv = {
  ENCRYPTION_KEY_VERSION: 'v1',
  CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: keyV1 }),
  HASH_KEY: 'mock-admin-security-pepper-key-0123456789'
};
const totpSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

let passwordHashPromise;
function testPasswordHash() {
  if (!passwordHashPromise) passwordHashPromise = hashPassword(cryptoEnv, 'correct-horse-battery-staple');
  return passwordHashPromise;
}

async function createAdminSecurityEnv() {
  const sessionToken = 'mock-security-session-token';
  const csrfToken = 'mock-security-csrf-token';
  const encryptedTotp = await encryptSecret(cryptoEnv, totpSecret);
  const now = Date.now();
  const state = {
    admin: {
      password_hash: await testPasswordHash(),
      totp_ciphertext: encryptedTotp.ciphertext,
      totp_key_version: encryptedTotp.keyVersion,
      totp_last_used_step: null
    },
    pending: null,
    recoveryHashes: [],
    session: {
      id: 'session-abc_123',
      token_hash: await sha256(sessionToken),
      csrf_hash: await sha256(csrfToken),
      created_at: now,
      last_seen_at: now,
      absolute_expires_at: now + 60 * 60 * 1000,
      revoked_at: null
    },
    revokedAll: 0,
    audit: [],
    opLimits: Object.create(null)
  };

  function exec(sql, bindings) {
    if (sql.includes('INSERT INTO admin_operation_limits')) {
      const [key, nowMs, resetAt, , , , limit, lockUntil] = bindings;
      const row = state.opLimits[key] || { failures: 0, window_started_at: 0, locked_until: null };
      const failures = row.window_started_at < resetAt ? 1 : row.failures + 1;
      if (row.window_started_at < resetAt) row.window_started_at = nowMs;
      row.failures = failures;
      if (failures >= limit) row.locked_until = lockUntil;
      state.opLimits[key] = row;
      return { meta: { changes: 1 } };
    }
    if (sql.includes('DELETE FROM admin_operation_limits')) {
      delete state.opLimits[bindings[0]];
      return { meta: { changes: 1 } };
    }
    if (sql.includes('UPDATE admins SET totp_last_used_step')) {
      const step = bindings[0];
      const applied = state.admin.totp_last_used_step == null || state.admin.totp_last_used_step < step;
      if (applied) state.admin.totp_last_used_step = step;
      return { meta: { changes: applied ? 1 : 0 } };
    }
    if (sql.includes('UPDATE admins SET totp_ciphertext')) {
      state.admin.totp_ciphertext = bindings[0];
      state.admin.totp_key_version = bindings[1];
      state.admin.totp_last_used_step = bindings[2];
      return { meta: { changes: 1 } };
    }
    if (sql.includes('UPDATE admins SET password_hash')) return { meta: { changes: 1 } };
    if (sql.includes('INSERT INTO totp_pending')) {
      state.pending = { session_id: bindings[0], secret_ciphertext: bindings[1], key_version: bindings[2], expires_at: bindings[3] };
      return { meta: { changes: 1 } };
    }
    if (sql.includes('DELETE FROM totp_pending')) { state.pending = null; return { meta: { changes: 1 } }; }
    if (sql.includes('DELETE FROM recovery_codes')) { state.recoveryHashes = []; return { meta: { changes: 1 } }; }
    if (sql.includes('INSERT INTO recovery_codes')) { state.recoveryHashes.push(bindings[0]); return { meta: { changes: 1 } }; }
    if (sql.includes('INSERT INTO audit_log')) {
      state.audit.push({ action: bindings[0], entityType: bindings[1], entityId: bindings[2] });
      return { meta: { changes: 1 } };
    }
    if (sql.includes('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL')) {
      state.revokedAll += state.session.revoked_at ? 0 : 1;
      state.session.revoked_at = bindings[0];
      return { meta: { changes: 1 } };
    }
    if (sql.includes('UPDATE sessions SET revoked_at = ? WHERE id = ?')) {
      if (state.session.id === bindings[1]) state.session.revoked_at = bindings[0];
      return { meta: { changes: 1 } };
    }
    if (sql.includes('UPDATE sessions SET last_seen_at')) return { meta: { changes: 1 } };
    throw new Error(`Unexpected security-test run() query: ${sql}`);
  }

  const env = {
    ...cryptoEnv,
    DB: {
      prepare(sql) {
        return {
          sql,
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            if (sql.includes('FROM sessions WHERE token_hash')) {
              return this.bindings[0] === state.session.token_hash && !state.session.revoked_at ? state.session : null;
            }
            if (sql.includes('FROM admins WHERE id = 1') || sql.includes('FROM admins WHERE id=1')) {
              return state.admin;
            }
            if (sql.includes('SELECT locked_until FROM admin_operation_limits')) {
              return state.opLimits[this.bindings[0]] || null;
            }
            if (sql.includes('FROM totp_pending WHERE session_id')) {
              return state.pending && state.pending.session_id === this.bindings[0] ? state.pending : null;
            }
            throw new Error(`Unexpected security-test first() query: ${sql}`);
          },
          async run() { return exec(sql, this.bindings); }
        };
      },
      async batch(statements) {
        return statements.map((statement) => exec(statement.sql, statement.bindings));
      }
    }
  };
  return { env, state, sessionToken, csrfToken };
}

function adminRequest(sessionToken, csrfToken, path, body, { method = 'POST', origin = 'https://zarbang.test', csrf = true } = {}) {
  const headers = {
    Cookie: `__Host-zarbang_session=${sessionToken}; __Host-zarbang_csrf=${csrfToken}`,
    'Content-Type': 'application/json'
  };
  if (origin) headers.Origin = origin;
  if (csrf) headers['X-CSRF-Token'] = csrfToken;
  return new Request('https://zarbang.test' + path, {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body || {})
  });
}

test('matched TOTP steps are consumed atomically so a code cannot be replayed', async () => {
  let stored = null;
  const env = {
    DB: {
      prepare(sql) {
        return {
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async run() {
            assert.match(sql, /UPDATE admins SET totp_last_used_step/);
            const step = this.bindings[0];
            if (stored != null && stored >= step) return { meta: { changes: 0 } };
            stored = step;
            return { meta: { changes: 1 } };
          }
        };
      }
    }
  };
  const time = 600000;
  const code = await totpCode(totpSecret, time);
  assert.equal(await consumeTotpStep(env, totpSecret, code, time), true);
  assert.equal(await consumeTotpStep(env, totpSecret, code, time), false, 'the same step cannot be consumed twice');
  assert.equal(await consumeTotpStep(env, totpSecret, 'not-a-code', time), false);
  assert.equal(await totpStepForCode(totpSecret, code, time), 20);
  assert.equal(await consumeTotpStep(env, totpSecret, await totpCode(totpSecret, time + 30000), time + 30000), true);
});

test('admin operation throttling locks after five failures and clears on success', async () => {
  const rows = new Map();
  const env = {
    HASH_KEY: 'mock-operation-throttle-key',
    DB: {
      prepare(sql) {
        return {
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            assert.match(sql, /SELECT locked_until FROM admin_operation_limits/);
            return rows.get(this.bindings[0]) || null;
          },
          async run() {
            if (sql.includes('INSERT INTO admin_operation_limits')) {
              const [key, now, resetAt, , , , limit, lockUntil] = this.bindings;
              const row = rows.get(key) || { failures: 0, window_started_at: 0, locked_until: null };
              const failures = row.window_started_at < resetAt ? 1 : row.failures + 1;
              if (row.window_started_at < resetAt) row.window_started_at = now;
              row.failures = failures;
              if (failures >= limit) row.locked_until = lockUntil;
              rows.set(key, row);
              return { meta: { changes: 1 } };
            }
            if (sql.includes('DELETE FROM admin_operation_limits')) { rows.delete(this.bindings[0]); return { meta: { changes: 1 } }; }
            throw new Error(`Unexpected throttle run() query: ${sql}`);
          }
        };
      }
    }
  };
  const key = await assertAdminOperationNotLocked(env, 'password');
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    await recordAdminOperationFailure(key, env);
    assert.equal(await assertAdminOperationNotLocked(env, 'password'), key);
  }
  await recordAdminOperationFailure(key, env);
  await assert.rejects(assertAdminOperationNotLocked(env, 'password'), (error) => error.status === 429);
  assert.equal(rows.get(key).failures, 5);
  await clearAdminOperationFailures(key, env);
  assert.equal(await assertAdminOperationNotLocked(env, 'password'), key);
});

test('sensitive admin routes reject missing origin or CSRF before touching security state', async () => {
  const { env, state, sessionToken, csrfToken } = await createAdminSecurityEnv();
  const body = { totpCode: await totpCode(totpSecret) };

  const noOrigin = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/recovery/regenerate', body, { origin: '' }), env);
  assert.equal(noOrigin.status, 403);
  const noCsrf = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/recovery/regenerate', body, { csrf: false }), env);
  assert.equal(noCsrf.status, 403);
  assert.equal(state.admin.totp_last_used_step, null);
  assert.equal(state.recoveryHashes.length, 0);
  assert.deepEqual(state.audit, []);

  const noSession = await worker.fetch(new Request('https://zarbang.test/api/admin/recovery/regenerate', {
    method: 'POST',
    headers: { Origin: 'https://zarbang.test', 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(body)
  }), env);
  assert.equal(noSession.status, 401);
});

test('TOTP rotation requires the current code, rejects replay, and confirms one atomic switch', async () => {
  const { env, state, sessionToken, csrfToken } = await createAdminSecurityEnv();
  const currentCode = await totpCode(totpSecret);
  const originalCiphertext = state.admin.totp_ciphertext;

  const start = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/totp/start', { currentTotpCode: currentCode }), env);
  assert.equal(start.status, 200);
  const started = await start.json();
  assert.match(started.secret, /^[A-Z2-7]{32}$/);
  assert.match(started.otpauthUrl, /^otpauth:\/\/totp\//);
  assert.ok(state.pending);
  assert.equal(state.audit.filter((event) => event.action === 'admin.totp.start').length, 1);

  const replay = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/totp/start', { currentTotpCode: currentCode }), env);
  assert.equal(replay.status, 401);
  assert.equal(state.audit.filter((event) => event.action === 'admin.security.failed').length, 1);

  const confirmCode = await totpCode(started.secret);
  const confirm = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/totp/confirm', { code: confirmCode }), env);
  assert.equal(confirm.status, 200);
  const confirmed = await confirm.json();
  assert.equal(confirmed.recoveryCodes.length, 10);
  assert.ok(confirmed.recoveryCodes.every((value) => /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{5}$/.test(value)));
  assert.equal(state.recoveryHashes.length, 10);
  assert.equal(state.pending, null);
  assert.notEqual(state.admin.totp_ciphertext, originalCiphertext);
  assert.equal(state.audit.filter((event) => event.action === 'admin.totp.change').length, 1);

  const secondConfirm = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/totp/confirm', { code: confirmCode }), env);
  assert.equal(secondConfirm.status, 400);
});

test('recovery regeneration and logout-all consume fresh TOTP steps and revoke sessions', async () => {
  const { env, state, sessionToken, csrfToken } = await createAdminSecurityEnv();
  const regenerateCode = await totpCode(totpSecret);
  const regenerate = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/recovery/regenerate', { totpCode: regenerateCode }), env);
  assert.equal(regenerate.status, 200);
  const regenerated = await regenerate.json();
  assert.equal(regenerated.recoveryCodes.length, 10);
  assert.equal(state.recoveryHashes.length, 10);
  assert.equal(state.audit.filter((event) => event.action === 'admin.recovery.regenerate').length, 1);

  const replayResponse = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/recovery/regenerate', { totpCode: regenerateCode }), env);
  assert.equal(replayResponse.status, 401, 'a consumed code cannot be reused for another sensitive action');

  const logoutAllCode = await totpCode(totpSecret, Date.now() + 30000);
  const logoutAllResponse = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/sessions/logout-all', { totpCode: logoutAllCode }), env);
  assert.equal(logoutAllResponse.status, 200);
  assert.ok(state.session.revoked_at);
  assert.equal(state.revokedAll, 1);
  assert.match(logoutAllResponse.headers.get('Set-Cookie'), /__Host-zarbang_session=/);
  assert.match(logoutAllResponse.headers.get('Set-Cookie'), /Max-Age=0/);
  assert.equal(state.audit.filter((event) => event.action === 'admin.session.logout_all').length, 1);

  const afterRevoke = await worker.fetch(new Request('https://zarbang.test/api/admin/sessions', {
    headers: { Cookie: `__Host-zarbang_session=${sessionToken}` }
  }), env);
  assert.equal(afterRevoke.status, 401);
});

test('single logout revokes only the current session and audits the event', async () => {
  const { env, state, sessionToken, csrfToken } = await createAdminSecurityEnv();
  const response = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/auth/logout', {}), env);
  assert.equal(response.status, 200);
  assert.ok(state.session.revoked_at);
  assert.equal(state.revokedAll, 0, 'logout must not revoke every session');
  assert.deepEqual(state.audit.map((event) => event.action), ['admin.logout']);
  assert.match(response.headers.get('Set-Cookie'), /Max-Age=0/);
});

test('password-change failures throttle after five attempts without revoking sessions', async () => {
  const { env, state, sessionToken, csrfToken } = await createAdminSecurityEnv();
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/password', {
      currentPassword: 'wrong-password', newPassword: 'a-new-long-password-value', totpCode: '123456'
    }), env);
    assert.equal(response.status, 401);
  }
  const locked = await worker.fetch(adminRequest(sessionToken, csrfToken, '/api/admin/password', {
    currentPassword: 'wrong-password', newPassword: 'a-new-long-password-value', totpCode: '123456'
  }), env);
  assert.equal(locked.status, 429);
  assert.equal(state.session.revoked_at, null);
  assert.equal(state.audit.filter((event) => event.action === 'admin.security.failed').length, 5);
  assert.equal(state.audit.filter((event) => event.action === 'admin.security.throttled').length, 1);
  assert.equal(state.audit.filter((event) => event.action === 'admin.password.change').length, 0);
});

test('admin CSRF endpoint still issues the double-submit cookie', async () => {
  const response = await worker.fetch(new Request('https://zarbang.test/api/auth/csrf'), {
    HASH_KEY: 'csrf-test-key-only'
  });
  assert.equal(response.status, 200);
  const cookieHeader = response.headers.get('set-cookie') || '';
  assert.match(cookieHeader, /__Host-zarbang_csrf=/);
  assert.match(cookieHeader, /Path=\//);
  assert.match(cookieHeader, /Max-Age=600/);
  assert.match(cookieHeader, /Secure/);
  assert.match(cookieHeader, /SameSite=Strict/);
  const body = await response.json();
  assert.equal(typeof body.csrfToken, 'string');
  assert.ok(body.csrfToken.length > 0);
});

test('an authenticated visit to the login page redirects to the admin panel', async () => {
  const { env, sessionToken } = await createAdminSecurityEnv();
  const response = await worker.fetch(new Request('https://zarbang.test/login/', {
    headers: { Cookie: `__Host-zarbang_session=${sessionToken}` }
  }), env);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), 'https://zarbang.test/admin/');
});

// Cross-origin is a public-API arrangement only: the Pages bundle on the site origin calls the Worker on the API
// origin. Every other /api/ surface is same-origin behind its own guard, so answering a preflight there would
// advertise the route to a page it never serves and hand it the credentials a browser is willing to attach.
test('a cross-origin preflight is answered only for the public API surface', async () => {
  const { env } = await createAdminSecurityEnv();
  const corsEnv = { ...env, PUBLIC_ORIGIN: 'https://zarbang.test', ENVIRONMENT: 'production' };
  const preflight = (path, origin = 'https://zarbang.test') => worker.fetch(new Request('https://api.zarbang.test' + path, {
    method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' }
  }), corsEnv);

  const opened = await preflight('/api/public/entries');
  assert.equal(opened.status, 204);
  assert.equal(opened.headers.get('Access-Control-Allow-Origin'), 'https://zarbang.test', 'the public API is the one cross-origin surface');
  assert.equal(opened.headers.get('Access-Control-Allow-Credentials'), 'true');

  for (const path of ['/api/admin/ops', '/api/admin/recovery/regenerate', '/api/auth/login', '/api/customer/register', '/api/customer/me']) {
    const answer = await preflight(path);
    assert.equal(answer.status, 404, path + ': a route that is not public has nothing to grant');
    assert.equal(answer.headers.get('Access-Control-Allow-Origin'), null, path + ': the protected surface stays closed to a cross-origin page');
    assert.equal(answer.headers.get('Access-Control-Allow-Credentials'), null, path + ': no credentialed opening is ever advertised');
  }

  const foreign = await preflight('/api/public/entries', 'https://introducing.example');
  assert.equal(foreign.status, 403, 'an origin outside the allowlist is still refused');
  assert.equal(foreign.headers.get('Access-Control-Allow-Origin'), null);
});
