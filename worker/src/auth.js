import {
  constantTimeEqual, decryptSecret, encryptSecret, fromBase64Url, hashPassword,
  hashRecoveryCode, keyedHash, randomToken, recoveryCodes, sha256, verifyPassword,
  verifyTotp
} from './security.js';
import { HttpError, validatePassword } from './validation.js';

export const IDLE_MS = 30 * 60 * 1000;
export const ABSOLUTE_MS = 12 * 60 * 60 * 1000;
export const CHALLENGE_MS = 5 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;

export function readCookies(request) {
  const output = Object.create(null);
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const split = part.trim().indexOf('=');
    if (split > 0) output[part.trim().slice(0, split)] = decodeURIComponent(part.trim().slice(split + 1));
  }
  return output;
}

export function cookie(name, value, maxAge, httpOnly = true) {
  return name + '=' + encodeURIComponent(value) + '; Path=/; Max-Age=' + maxAge + '; Secure; SameSite=Strict' + (httpOnly ? '; HttpOnly' : '');
}

export function expiredCookie(name, httpOnly = true) {
  return cookie(name, '', 0, httpOnly);
}

export async function issueCsrf(request, env) {
  const issued = Math.floor(Date.now() / 1000).toString(36);
  const nonce = randomToken(16);
  const unsigned = issued + '.' + nonce;
  const token = unsigned + '.' + await keyedHash(env.HASH_KEY, 'csrf:' + unsigned);
  const response = Response.json({ csrfToken: token }, { headers: { 'Cache-Control': 'no-store' } });
  response.headers.append('Set-Cookie', cookie('__Host-zarbang_csrf', token, 600, false));
  return response;
}

export function requireOrigin(request, env, isPublic = false) {
  const origin = request.headers.get('Origin');
  const allowed = isPublic ? env.PUBLIC_ORIGIN : new URL(request.url).origin;
  if (!origin || origin !== allowed) throw new HttpError(403, 'Origin check failed');
}

export function requireDoubleSubmitCsrf(request) {
  const cookies = readCookies(request);
  const cookieToken = cookies['__Host-zarbang_csrf'];
  const headerToken = request.headers.get('X-CSRF-Token');
  if (!cookieToken || !headerToken || !constantTimeEqual(cookieToken, headerToken)) throw new HttpError(403, 'CSRF check failed');
  return cookieToken;
}

export async function consumePublicCsrf(request, env) {
  const token = request.headers.get('X-CSRF-Token');
  if (!token || token.length > 100) throw new HttpError(403, 'CSRF check failed');
  const parts = token.split('.');
  if (parts.length !== 3) throw new HttpError(403, 'CSRF check failed');
  const issuedAt = Number.parseInt(parts[0], 36) * 1000;
  const now = Date.now();
  if (!Number.isSafeInteger(issuedAt) || issuedAt > now + 60000 || now - issuedAt > 10 * 60 * 1000) throw new HttpError(403, 'CSRF token expired');
  const expected = await keyedHash(env.HASH_KEY, 'csrf:' + parts[0] + '.' + parts[1]);
  if (!constantTimeEqual(expected, parts[2])) throw new HttpError(403, 'CSRF check failed');
}

export async function createSession(env, csrfToken) {
  const now = Date.now();
  const token = randomToken(32);
  const csrf = randomToken(32);
  const id = randomToken(12);
  await env.DB.prepare('INSERT INTO sessions(id, token_hash, csrf_hash, created_at, last_seen_at, absolute_expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, await sha256(token), await sha256(csrf), now, now, now + ABSOLUTE_MS).run();
  return {
    id, token, csrf,
    headers: [
      cookie('__Host-zarbang_session', token, ABSOLUTE_MS / 1000),
      cookie('__Host-zarbang_csrf', csrf, ABSOLUTE_MS / 1000, false),
      expiredCookie('__Host-zarbang_challenge')
    ]
  };
}

export async function getAdminSession(request, env) {
  const token = readCookies(request)['__Host-zarbang_session'];
  if (!token || token.length > 120) return null;
  const row = await env.DB.prepare('SELECT id, token_hash, csrf_hash, created_at, last_seen_at, absolute_expires_at, revoked_at FROM sessions WHERE token_hash = ? LIMIT 1')
    .bind(await sha256(token)).first();
  const now = Date.now();
  if (!row || row.revoked_at || row.absolute_expires_at <= now || now - row.last_seen_at > IDLE_MS) {
    if (row && !row.revoked_at) await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').bind(now, row.id).run();
    return null;
  }
  if (now - row.last_seen_at > 30000) await env.DB.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now, row.id).run();
  return row;
}

export async function requireSessionCsrf(request, session) {
  const token = requireDoubleSubmitCsrf(request);
  if (!constantTimeEqual(await sha256(token), session.csrf_hash)) throw new HttpError(403, 'CSRF check failed');
}

async function loginKey(request, env) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local-development';
  return keyedHash(env.HASH_KEY, 'login:' + ip);
}

export async function assertLoginNotLocked(request, env) {
  const key = await loginKey(request, env);
  const row = await env.DB.prepare('SELECT locked_until FROM login_limits WHERE key_hash = ?').bind(key).first();
  if (row && row.locked_until && row.locked_until > Date.now()) throw new HttpError(429, 'Too many attempts. Try again later.');
  return key;
}

export async function recordLoginFailure(key, env) {
  const now = Date.now(), resetAt = now - 15 * 60 * 1000, lockUntil = now + LOCK_MS;
  await env.DB.prepare(`INSERT INTO login_limits(key_hash, failures, window_started_at, locked_until)
    VALUES (?, 1, ?, NULL)
    ON CONFLICT(key_hash) DO UPDATE SET
      failures = CASE WHEN login_limits.window_started_at < ? THEN 1 ELSE login_limits.failures + 1 END,
      window_started_at = CASE WHEN login_limits.window_started_at < ? THEN ? ELSE login_limits.window_started_at END,
      locked_until = CASE WHEN (CASE WHEN login_limits.window_started_at < ? THEN 1 ELSE login_limits.failures + 1 END) >= 5 THEN ? ELSE login_limits.locked_until END`)
    .bind(key, now, resetAt, resetAt, now, resetAt, lockUntil).run();
}

export async function clearLoginFailures(key, env) {
  await env.DB.prepare('DELETE FROM login_limits WHERE key_hash = ?').bind(key).run();
}

export async function startLogin(request, env, body) {
  const key = await assertLoginNotLocked(request, env);
  const account = await env.DB.prepare('SELECT id, password_hash FROM admins WHERE id = 1').first();
  const password = typeof body.password === 'string' ? body.password : '';
  const valid = Boolean(account && await verifyPassword(password, account.password_hash));
  if (!valid) {
    await recordLoginFailure(key, env);
    throw new HttpError(401, 'Credentials are invalid');
  }
  await clearLoginFailures(key, env);
  const challenge = randomToken(32);
  const now = Date.now();
  await env.DB.prepare('DELETE FROM login_challenges WHERE expires_at <= ?').bind(now).run();
  await env.DB.prepare('INSERT INTO login_challenges(token_hash, created_at, expires_at) VALUES (?, ?, ?)').bind(await sha256(challenge), now, now + CHALLENGE_MS).run();
  return { challenge, expiresAt: now + CHALLENGE_MS };
}

export async function finishLogin(request, env, body, csrfToken) {
  const key = await assertLoginNotLocked(request, env);
  const challenge = readCookies(request)['__Host-zarbang_challenge'];
  if (!challenge || challenge.length > 120) { await recordLoginFailure(key, env); throw new HttpError(401, 'Login challenge expired'); }
  const row = await env.DB.prepare('SELECT token_hash, expires_at FROM login_challenges WHERE token_hash = ?').bind(await sha256(challenge)).first();
  if (!row || row.expires_at <= Date.now()) { await recordLoginFailure(key, env); throw new HttpError(401, 'Login challenge expired'); }
  const admin = await env.DB.prepare('SELECT totp_ciphertext, totp_key_version FROM admins WHERE id = 1').first();
  const secret = await decryptSecret(env, admin.totp_key_version, admin.totp_ciphertext);
  let verified = await verifyTotp(secret, body.code);
  if (!verified && typeof body.recoveryCode === 'string') {
    const codeHash = await hashRecoveryCode(body.recoveryCode);
    const result = await env.DB.prepare('UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').bind(Date.now(), codeHash).run();
    verified = Boolean(result.meta && result.meta.changes === 1);
  }
  if (!verified) { await recordLoginFailure(key, env); throw new HttpError(401, 'Authenticator code is invalid'); }
  await clearLoginFailures(key, env);
  await env.DB.prepare('DELETE FROM login_challenges WHERE token_hash = ?').bind(row.token_hash).run();
  const session = await createSession(env, csrfToken);
  return session;
}

export async function createFirstAdmin(env, body) {
  const now = Date.now();
  const existing = await env.DB.prepare('SELECT id FROM admins WHERE id = 1').first();
  if (existing) throw new HttpError(409, 'Initial setup is already complete');
  const password = validatePassword(body.password);
  const secret = typeof body.totpSecret === 'string' ? body.totpSecret : '';
  if (!/^[A-Z2-7]{24,40}$/.test(secret)) throw new HttpError(400, 'TOTP secret is invalid');
  if (!await verifyTotp(secret, body.totpCode)) throw new HttpError(400, 'Authenticator code is invalid');
  const passwordHash = await hashPassword(password);
  const encrypted = await encryptSecret(env, secret);
  const codes = recoveryCodes(10);
  const statements = [
    env.DB.prepare('INSERT INTO admins(id, password_hash, totp_ciphertext, totp_key_version, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)')
      .bind(passwordHash, encrypted.ciphertext, encrypted.keyVersion, now, now),
    ...await Promise.all(codes.map(async (code) => env.DB.prepare('INSERT INTO recovery_codes(code_hash, used_at, created_at) VALUES (?, NULL, ?)').bind(await hashRecoveryCode(code), now))),
    env.DB.prepare('INSERT INTO audit_log(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)').bind('admin.setup', 'admin', '1', now)
  ];
  await env.DB.batch(statements);
  return codes;
}

export async function validateSetupToken(env, token) {
  const expected = env.ADMIN_SETUP_TOKEN;
  if (!expected || typeof token !== 'string' || token.length > 256) return false;
  const issuedPart = token.split('.')[0];
  const issuedSeconds = Number(issuedPart);
  if (!Number.isSafeInteger(issuedSeconds)) return false;
  const issuedAt = issuedSeconds * 1000;
  const now = Date.now();
  if (issuedAt > now + 60000 || now - issuedAt > 30 * 60 * 1000) return false;
  return constantTimeEqual(token, expected);
}

export async function buildSessionResponse(env, csrfToken) {
  return createSession(env, csrfToken);
}

export async function listSessions(env, currentId) {
  const result = await env.DB.prepare('SELECT id, created_at, last_seen_at, absolute_expires_at FROM sessions WHERE revoked_at IS NULL AND absolute_expires_at > ? ORDER BY created_at DESC LIMIT 50').bind(Date.now()).all();
  return (result.results || []).map((row) => ({ id: row.id, createdAt: row.created_at, lastSeenAt: row.last_seen_at, expiresAt: row.absolute_expires_at, current: row.id === currentId, label: row.id === currentId ? 'این دستگاه' : 'نشست دیگر' }));
}

export async function logoutAll(env) {
  await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL').bind(Date.now()).run();
}

export async function changePassword(env, body) {
  const currentPassword = typeof body.currentPassword === 'string' ? body.currentPassword : '';
  const account = await env.DB.prepare('SELECT password_hash, totp_ciphertext, totp_key_version FROM admins WHERE id = 1').first();
  if (!account || !await verifyPassword(currentPassword, account.password_hash)) throw new HttpError(401, 'Current password is incorrect');
  const secret = await decryptSecret(env, account.totp_key_version, account.totp_ciphertext);
  if (!await verifyTotp(secret, body.totpCode)) throw new HttpError(401, 'Authenticator code is invalid');
  const passwordHash = await hashPassword(validatePassword(body.newPassword));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('UPDATE admins SET password_hash = ?, updated_at = ? WHERE id = 1').bind(passwordHash, now),
    env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL').bind(now),
    env.DB.prepare('INSERT INTO audit_log(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)').bind('admin.password.change', 'admin', '1', now)
  ]);
}

export async function beginTotpSetup(env, sessionId) {
  const { newTotpSecret, totpUri, encryptSecret } = await import('./security.js');
  const secret = newTotpSecret();
  const encrypted = await encryptSecret(env, secret);
  const expiresAt = Date.now() + 10 * 60 * 1000;
  await env.DB.prepare(`INSERT INTO totp_pending(session_id, secret_ciphertext, key_version, expires_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET secret_ciphertext = excluded.secret_ciphertext, key_version = excluded.key_version, expires_at = excluded.expires_at`)
    .bind(sessionId, encrypted.ciphertext, encrypted.keyVersion, expiresAt).run();
  return { secret, otpauthUrl: totpUri(secret), expiresAt };
}

export async function confirmTotpSetup(env, sessionId, code) {
  const pending = await env.DB.prepare('SELECT secret_ciphertext, key_version, expires_at FROM totp_pending WHERE session_id = ?').bind(sessionId).first();
  if (!pending || pending.expires_at <= Date.now()) throw new HttpError(400, 'Authenticator setup expired');
  const secret = await decryptSecret(env, pending.key_version, pending.secret_ciphertext);
  if (!await verifyTotp(secret, code)) throw new HttpError(400, 'Authenticator code is invalid');
  const encrypted = await encryptSecret(env, secret);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('UPDATE admins SET totp_ciphertext = ?, totp_key_version = ?, updated_at = ? WHERE id = 1').bind(encrypted.ciphertext, encrypted.keyVersion, now),
    env.DB.prepare('DELETE FROM recovery_codes'),
    env.DB.prepare('DELETE FROM totp_pending WHERE session_id = ?').bind(sessionId),
    env.DB.prepare('INSERT INTO audit_log(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)').bind('admin.totp.change', 'admin', '1', now)
  ]);
  return createRecoveryCodes(env);
}

export async function createRecoveryCodes(env) {
  const codes = recoveryCodes(10), now = Date.now();
  const statements = [env.DB.prepare('DELETE FROM recovery_codes')];
  for (const code of codes) statements.push(env.DB.prepare('INSERT INTO recovery_codes(code_hash, used_at, created_at) VALUES (?, NULL, ?)').bind(await hashRecoveryCode(code), now));
  statements.push(env.DB.prepare('INSERT INTO audit_log(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)').bind('admin.recovery.regenerate', 'admin', '1', now));
  await env.DB.batch(statements);
  return codes;
}
