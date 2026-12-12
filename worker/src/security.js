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

export const PASSWORD_HASH_ALGORITHM = 'pbkdf2-sha256-pepper-v1';
// Cloudflare Workers rejects PBKDF2 iteration counts above 100000.
export const PASSWORD_HASH_ITERATIONS = 100000;
const PASSWORD_SALT_BYTES = 16;
const PASSWORD_DERIVED_BYTES = 32;
const PASSWORD_HASH_MAX_LENGTH = 128;
const PASSWORD_PEPPER_CONTEXT = 'zarbang:admin-password-pepper:v1';
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

function decodeCanonicalBase64Url(value, byteLength) {
  if (typeof value !== 'string' || !BASE64URL_PATTERN.test(value)) return null;
  let decoded;
  try { decoded = fromBase64Url(value); } catch (_) { return null; }
  if (decoded.byteLength !== byteLength || toBase64Url(decoded) !== value) return null;
  return decoded;
}

function requirePasswordPepper(env) {
  const hashKey = env && env.HASH_KEY;
  if (typeof hashKey !== 'string' || hashKey.length < 32) throw new Error('HASH_KEY is not configured for password hashing');
  return hashKey;
}

function passwordPepperKeyMaterial(env) {
  return encoder.encode(requirePasswordPepper(env));
}

async function derivePasswordPepperKey(env) {
  const baseKey = await crypto.subtle.importKey('raw', passwordPepperKeyMaterial(env), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = new Uint8Array(await crypto.subtle.sign('HMAC', baseKey, encoder.encode(PASSWORD_PEPPER_CONTEXT)));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

async function pepperPassword(pepperKey, password) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', pepperKey, encoder.encode(String(password))));
}

async function derivePasswordBits(material, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', material, 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, PASSWORD_DERIVED_BYTES * 8));
}

export async function hashPassword(env, password) {
  const pepperKey = await derivePasswordPepperKey(env);
  const material = await pepperPassword(pepperKey, password);
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const bits = await derivePasswordBits(material, salt, PASSWORD_HASH_ITERATIONS);
  return PASSWORD_HASH_ALGORITHM + '$' + PASSWORD_HASH_ITERATIONS + '$' + toBase64Url(salt) + '$' + toBase64Url(bits);
}

export async function verifyPassword(env, password, stored) {
  if (typeof stored !== 'string' || stored.length > PASSWORD_HASH_MAX_LENGTH) return false;
  const parts = stored.split('$');
  if (parts.length !== 4) return false;
  const [algorithm, iterations, saltValue, hashValue] = parts;
  if (algorithm !== PASSWORD_HASH_ALGORITHM) return false;
  if (iterations !== String(PASSWORD_HASH_ITERATIONS)) return false;
  const salt = decodeCanonicalBase64Url(saltValue, PASSWORD_SALT_BYTES);
  const expectedHash = decodeCanonicalBase64Url(hashValue, PASSWORD_DERIVED_BYTES);
  if (!salt || !expectedHash) return false;
  const pepperKey = await derivePasswordPepperKey(env);
  const material = await pepperPassword(pepperKey, password);
  const bits = await derivePasswordBits(material, salt, PASSWORD_HASH_ITERATIONS);
  return constantTimeEqual(toBase64Url(bits), hashValue);
}

function parseKeyRing(env, field) {
  let keys;
  try { keys = JSON.parse(env[field] || '{}'); } catch (_) { throw new Error(field + ' is invalid'); }
  if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error(field + ' is invalid');
  return keys;
}

function keyMap(env) { return parseKeyRing(env, 'CREDENTIAL_KEYS_JSON'); }

async function aesKeyFromMap(map, version, usage) {
  const value = map[version];
  if (typeof value !== 'string') throw new Error('Encryption key version is unavailable');
  const raw = fromBase64(value);
  if (raw.byteLength !== 32) throw new Error('Encryption key must contain 32 bytes');
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, usage);
}

async function aesKey(env, version, usage) { return aesKeyFromMap(keyMap(env), version, usage); }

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

// Registration runs this before its first write, so a ring that is present but malformed fails closed here
// instead of inside payload encryption, after a pending customer and consumed signup quota already exist. The
// whole ring is validated, not only the active version: every stored version must be a decodable 32-byte AES key
// (the same requirement aesKeyFromMap enforces), because queued rows decrypt with their own stored version.
export function assertEmailKeyRing(env) {
  const version = env && env.EMAIL_KEY_VERSION;
  if (typeof version !== 'string' || version === '') throw new Error('EMAIL_KEY_VERSION is not configured');
  const map = parseKeyRing(env, 'EMAIL_KEYS_JSON');
  const versions = Object.keys(map);
  if (versions.length === 0) throw new Error('EMAIL_KEYS_JSON must contain at least one key');
  for (const name of versions) {
    const value = map[name];
    let raw = null;
    if (typeof value === 'string') {
      try { raw = fromBase64(value); } catch (_) { raw = null; }
    }
    if (!raw || raw.byteLength !== 32) throw new Error('EMAIL_KEYS_JSON contains an invalid key for version ' + name);
  }
  if (!Object.prototype.hasOwnProperty.call(map, version)) throw new Error('EMAIL_KEY_VERSION is not present in EMAIL_KEYS_JSON');
}

// Dedicated email Outbox key ring. Payment gateway credentials and email token/payload encryption live in
// separate security domains so compromising one key set never exposes the other. Rotation stays version-aware
// (encrypt with EMAIL_KEY_VERSION, decrypt with each stored row's own version). This ring is local-only; no
// production secret is created for it and any non-stub transport path fails closed before it is ever used.
export async function encryptEmailPayload(env, plaintext) {
  const version = env.EMAIL_KEY_VERSION;
  if (!version) throw new Error('EMAIL_KEY_VERSION is not configured');
  const map = parseKeyRing(env, 'EMAIL_KEYS_JSON');
  const iv = randomBytes(12);
  const key = await aesKeyFromMap(map, version, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(plaintext));
  return { keyVersion: version, ciphertext: toBase64Url(iv) + '.' + toBase64Url(new Uint8Array(ciphertext)) };
}

export async function decryptEmailSecret(env, version, ciphertext) {
  const map = parseKeyRing(env, 'EMAIL_KEYS_JSON');
  const parts = String(ciphertext || '').split('.');
  if (parts.length !== 2) throw new Error('Encrypted email payload is malformed');
  const key = await aesKeyFromMap(map, version, ['decrypt']);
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
