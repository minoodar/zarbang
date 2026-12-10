const encoder = new TextEncoder();
const decoder = new TextDecoder();
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function toBase64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  return fromBase64(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
}

export function randomBytes(size) {
  return crypto.getRandomValues(new Uint8Array(size));
}

export function randomToken(size = 32) {
  return toBase64Url(randomBytes(size));
}

export function constantTimeEqual(left, right) {
  const a = encoder.encode(String(left));
  const b = encoder.encode(String(right));
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) diff |= (a[i % Math.max(1, a.length)] || 0) ^ (b[i % Math.max(1, b.length)] || 0);
  return diff === 0;
}

export async function sha256(value) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(String(value))));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function keyedHash(key, value) {
  if (!key) throw new Error('HASH_KEY is not configured');
  const cryptoKey = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(String(value))));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashPassword(password, iterations = 310000) {
  const salt = randomBytes(16);
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256);
  return 'pbkdf2-sha256$' + iterations + '$' + toBase64Url(salt) + '$' + toBase64Url(new Uint8Array(bits));
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 1000000) return false;
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64Url(parts[2]), iterations }, material, 256);
  return constantTimeEqual(toBase64Url(new Uint8Array(bits)), parts[3]);
}

function keyMap(env) {
  let keys;
  try { keys = JSON.parse(env.CREDENTIAL_KEYS_JSON || '{}'); } catch (_) { throw new Error('CREDENTIAL_KEYS_JSON is invalid'); }
  return keys;
}

async function aesKey(env, version, usage) {
  const value = keyMap(env)[version];
  if (typeof value !== 'string') throw new Error('Credential encryption key version is unavailable');
  const raw = fromBase64(value);
  if (raw.byteLength !== 32) throw new Error('Credential encryption key must contain 32 bytes');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, usage);
}

export async function encryptSecret(env, plaintext) {
  const version = env.ENCRYPTION_KEY_VERSION;
  if (!version) throw new Error('ENCRYPTION_KEY_VERSION is not configured');
  const iv = randomBytes(12);
  const key = await aesKey(env, version, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext));
  return { keyVersion: version, ciphertext: toBase64Url(iv) + '.' + toBase64Url(new Uint8Array(ciphertext)) };
}

export async function decryptSecret(env, version, ciphertext) {
  const parts = String(ciphertext || '').split('.');
  if (parts.length !== 2) throw new Error('Encrypted credential payload is malformed');
  const key = await aesKey(env, version, ['decrypt']);
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64Url(parts[0]) }, key, fromBase64Url(parts[1]));
  return decoder.decode(plaintext);
}

export function base32Encode(bytes) {
  let buffer = 0, bits = 0, result = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte; bits += 8;
    while (bits >= 5) { result += B32[(buffer >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) result += B32[(buffer << (5 - bits)) & 31];
  return result;
}

export function base32Decode(value) {
  let buffer = 0, bits = 0;
  const output = [];
  for (const char of String(value).toUpperCase().replace(/=+$/g, '').replace(/\s/g, '')) {
    const index = B32.indexOf(char);
    if (index < 0) throw new Error('Invalid base32 value');
    buffer = (buffer << 5) | index; bits += 5;
    if (bits >= 8) { output.push((buffer >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(output);
}

export function newTotpSecret() { return base32Encode(randomBytes(20)); }

export function totpUri(secret, account = 'admin') {
  const label = encodeURIComponent('Zarbang:' + account);
  return 'otpauth://totp/' + label + '?secret=' + secret + '&issuer=Zarbang&algorithm=SHA1&digits=6&period=30';
}

export async function totpCode(secret, time = Date.now()) {
  const counter = Math.floor(time / 30000);
  const message = new Uint8Array(8);
  let value = BigInt(counter);
  for (let i = 7; i >= 0; i--) { message[i] = Number(value & 255n); value >>= 8n; }
  const key = await crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  const offset = hmac[hmac.length - 1] & 15;
  const binary = ((hmac[offset] & 127) << 24) | ((hmac[offset + 1] & 255) << 16) | ((hmac[offset + 2] & 255) << 8) | (hmac[offset + 3] & 255);
  return String(binary % 1000000).padStart(6, '0');
}

export async function totpStepForCode(secret, candidate, time = Date.now()) {
  if (!/^\d{6}$/.test(String(candidate || ''))) return null;
  const currentStep = Math.floor(time / 30000);
  for (const step of [currentStep - 1, currentStep, currentStep + 1]) {
    if (constantTimeEqual(await totpCode(secret, step * 30000), candidate)) return step;
  }
  return null;
}

export async function verifyTotp(secret, candidate, time = Date.now()) {
  return await totpStepForCode(secret, candidate, time) !== null;
}

export function recoveryCodes(count = 10) {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(8)).slice(0, 13);
    return raw.slice(0, 4) + '-' + raw.slice(4, 8) + '-' + raw.slice(8, 13);
  });
}

export async function hashRecoveryCode(code) {
  return sha256(String(code).toUpperCase().replace(/-/g, '').replace(/\s/g, ''));
}
