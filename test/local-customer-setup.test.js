import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('../scripts/enable-local-customer.mjs', import.meta.url));

async function tempVars(contents) {
  const dir = await mkdtemp(join(tmpdir(), 'zarbang-local-customer-'));
  const file = join(dir, '.dev.vars');
  if (contents !== null) await writeFile(file, contents, 'utf8');
  return file;
}

function runSetup(file) {
  return spawnSync(process.execPath, [scriptPath, '--file', file], { encoding: 'utf8' });
}

test('local customer setup appends every key once without touching existing settings', async () => {
  const file = await tempVars('HASH_KEY=existing-local-value\nCREDENTIAL_KEYS_JSON=existing-ring\nENCRYPTION_KEY_VERSION=v1\nENTRY_API_ENABLED=false\n');
  const first = runSetup(file);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.includes('existing-local-value'), false);

  const afterFirst = await readFile(file, 'utf8');
  assert.match(afterFirst, /^HASH_KEY=existing-local-value\nCREDENTIAL_KEYS_JSON=existing-ring\nENCRYPTION_KEY_VERSION=v1\nENTRY_API_ENABLED=false\n/);
  const pepper = afterFirst.match(/^CUSTOMER_PASSWORD_PEPPER=(.+)$/m);
  assert.ok(pepper, 'the pepper key must be appended');
  assert.match(pepper[1], /^[A-Za-z0-9_-]{32,}$/);
  assert.equal(first.stdout.includes(pepper[1]), false, 'generated values must never be printed');

  for (const key of ['CUSTOMER_AUTH_ENABLED', 'CUSTOMER_REGISTRATION_ENABLED', 'CUSTOMER_EMAIL_ENABLED']) {
    const match = afterFirst.match(new RegExp('^' + key + '=(.+)$', 'm'));
    assert.ok(match, key + ' must be appended');
    assert.equal(match[1], 'true');
    assert.equal((afterFirst.match(new RegExp(key, 'g')) || []).length, 1, key + ' must appear exactly once');
  }
  const emailMode = afterFirst.match(/^EMAIL_MODE=(.+)$/m);
  assert.ok(emailMode, 'EMAIL_MODE must be appended');
  assert.equal(emailMode[1], 'stub', 'local delivery must be pinned to the stub');
  assert.equal((afterFirst.match(/EMAIL_MODE/g) || []).length, 1);

  // Mailed links name the local Worker origin so the verification/reset link opens on the dev server, not the
  // public Pages origin.
  const emailOrigin = afterFirst.match(/^CUSTOMER_EMAIL_ORIGIN=(.+)$/m);
  assert.ok(emailOrigin, 'CUSTOMER_EMAIL_ORIGIN must be appended');
  assert.equal(emailOrigin[1], 'http://localhost:8787');
  assert.equal((afterFirst.match(/CUSTOMER_EMAIL_ORIGIN/g) || []).length, 1);

  // Finding 6: the setup script must provision a DEDICATED email key ring (version + JSON ring), distinct from the
  // payment CREDENTIAL_KEYS_JSON ring already present, and pin the version so decrypt stays version-aware.
  const emailVersion = afterFirst.match(/^EMAIL_KEY_VERSION=(.+)$/m);
  assert.ok(emailVersion, 'EMAIL_KEY_VERSION must be appended');
  assert.equal(emailVersion[1], 'v1');
  const emailRing = afterFirst.match(/^EMAIL_KEYS_JSON=(.+)$/m);
  assert.ok(emailRing, 'EMAIL_KEYS_JSON must be appended');
  assert.equal(first.stdout.includes(emailRing[1]), false, 'the email key must never be printed');
  const ring = JSON.parse(emailRing[1]);
  assert.equal(Object.keys(ring).length, 1, 'a single local email key is generated');
  assert.match(ring.v1, /^[A-Za-z0-9+/]{43,}={0,2}$/, 'the email key must be a base64 32-byte value');
  assert.notEqual(emailRing[1], 'existing-ring', 'the email ring must differ from the payment credential ring');
  assert.equal((afterFirst.match(/EMAIL_KEYS_JSON/g) || []).length, 1);
  assert.equal((afterFirst.match(/EMAIL_KEY_VERSION/g) || []).length, 1);

  const second = runSetup(file);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(await readFile(file, 'utf8'), afterFirst, 'a second run must be idempotent');
});

test('local customer setup preserves an owner-provided non-stub email mode without duplicating it', async () => {
  const file = await tempVars('CUSTOMER_AUTH_ENABLED=true\nEMAIL_MODE=stub\n');
  const result = runSetup(file);
  assert.equal(result.status, 0, result.stderr);
  const after = await readFile(file, 'utf8');
  assert.equal((after.match(/EMAIL_MODE/g) || []).length, 1, 'an existing EMAIL_MODE must not be re-added');
});

test('local customer setup refuses to create a missing vars file', async () => {
  const file = await tempVars(null);
  const result = runSetup(file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /init-local/);
});
