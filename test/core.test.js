import test from 'node:test';
import assert from 'node:assert/strict';
import {
  base32Decode, decryptSecret, encryptSecret, hashPassword, recoveryCodes,
  totpCode, verifyPassword, verifyTotp
} from '../worker/src/security.js';
import { parseCsvCell, validateMarkdown, validateProduct, validateSettings } from '../worker/src/validation.js';
import { toPublicProduct } from '../worker/src/public-catalog.js';
import { zibalAdapter, ZIBAL_DOCS_VERIFIED } from '../worker/src/gateways/zibal.js';

const keyV1 = Buffer.alloc(32, 7).toString('base64');
const keyV2 = Buffer.alloc(32, 8).toString('base64');
const cryptoEnv = { ENCRYPTION_KEY_VERSION: 'v1', CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: keyV1, v2: keyV2 }) };

test('password hashes are salted PBKDF2 and verify without storing plaintext', async () => {
  const one = await hashPassword('correct horse battery staple');
  const two = await hashPassword('correct horse battery staple');
  assert.notEqual(one, two);
  assert.match(one, /^pbkdf2-sha256\$310000\$/);
  assert.equal(await verifyPassword('correct horse battery staple', one), true);
  assert.equal(await verifyPassword('wrong password', one), false);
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
  const settings = validateSettings({ phone: '+98-28-33322811', addressEn: 'Qazvin, Ferdowsi St., Alley 24, No. 251', addressFa: address, defaultGateway: 'zibal', visitorsChooseGateway: false });
  assert.equal(settings.addressFa, address);
});

test('CSV cells neutralize formula prefixes after whitespace', () => {
  assert.equal(parseCsvCell('=2+2'), '"\'=2+2"');
  assert.equal(parseCsvCell('  +SUM(A1:A2)'), '"\'  +SUM(A1:A2)"');
  assert.equal(parseCsvCell('@cmd'), '"\'@cmd"');
  assert.equal(parseCsvCell('plain, "quoted"'), '"plain, ""quoted"""');
});

test('Zibal adapter remains visibly unverified and refuses payment calls', async () => {
  assert.equal(ZIBAL_DOCS_VERIFIED, false);
  assert.equal(zibalAdapter.normalizeStatus('paid'), 'paid');
  assert.equal(zibalAdapter.normalizeStatus(1), 'unknown');
  await assert.rejects(zibalAdapter.createPayment(), /unverified/);
  await assert.rejects(zibalAdapter.verifyPayment(), /unverified/);
});
