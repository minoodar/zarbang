import { randomBytes } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const fileIndex = args.indexOf('--file');
if (fileIndex !== -1 && !args[fileIndex + 1]) {
  console.error('--file needs a path.');
  process.exit(1);
}
const target = fileIndex === -1
  ? new URL('../worker/.dev.vars', import.meta.url)
  : pathToFileURL(resolve(args[fileIndex + 1]));
const KEYS = ['CUSTOMER_PASSWORD_PEPPER', 'CUSTOMER_AUTH_ENABLED', 'CUSTOMER_REGISTRATION_ENABLED', 'CUSTOMER_EMAIL_ENABLED', 'CUSTOMER_EMAIL_ORIGIN', 'EMAIL_MODE', 'EMAIL_KEY_VERSION', 'EMAIL_KEYS_JSON'];

let current = '';
try {
  current = await readFile(target, 'utf8');
} catch (_) {
  console.error('Local Worker vars file not found. Run "node scripts/init-local.mjs" first, then run this script again.');
  process.exit(1);
}

const present = new Set(current.split(/\r?\n/).map((line) => line.split('=')[0].trim()).filter(Boolean));
const additions = [];
if (!present.has('CUSTOMER_PASSWORD_PEPPER')) additions.push('CUSTOMER_PASSWORD_PEPPER=' + randomBytes(32).toString('base64url'));
if (!present.has('CUSTOMER_AUTH_ENABLED')) additions.push('CUSTOMER_AUTH_ENABLED=true');
if (!present.has('CUSTOMER_REGISTRATION_ENABLED')) additions.push('CUSTOMER_REGISTRATION_ENABLED=true');
if (!present.has('CUSTOMER_EMAIL_ENABLED')) additions.push('CUSTOMER_EMAIL_ENABLED=true');
// Email links name this origin instead of the request Host. Locally that must be the Worker address, because the
// public Pages site does not serve /account/; the production activation checklist requires CUSTOMER_EMAIL_ORIGIN
// to name the Worker origin explicitly.
if (!present.has('CUSTOMER_EMAIL_ORIGIN')) additions.push('CUSTOMER_EMAIL_ORIGIN=http://localhost:8787');
// EMAIL_MODE is pinned to the local stub so no real provider is ever contacted. The outbox payload and email
// tokens are encrypted with a DEDICATED key ring (EMAIL_KEYS_JSON / EMAIL_KEY_VERSION) that is separate from the
// payment CREDENTIAL_KEYS_JSON ring, so compromising one security domain never exposes the other. A fresh local
// key is generated here; rotation stays version-aware because decrypt uses each row's stored key version.
if (!present.has('EMAIL_MODE')) additions.push('EMAIL_MODE=stub');
if (!present.has('EMAIL_KEY_VERSION')) additions.push('EMAIL_KEY_VERSION=v1');
if (!present.has('EMAIL_KEYS_JSON')) additions.push('EMAIL_KEYS_JSON={"v1":"' + randomBytes(32).toString('base64') + '"}');

if (additions.length) {
  const separator = current === '' || current.endsWith('\n') ? '' : '\n';
  await appendFile(target, separator + additions.join('\n') + '\n', { mode: 0o600 });
}

console.log('Customer keys now present in ' + fileURLToPath(target) + ': ' + [...KEYS].map((key) => key + '=' + (present.has(key) || additions.some((line) => line.startsWith(key + '=')) ? 'set' : 'missing')).join(', '));
console.log('No values were printed. Appended lines only; existing local settings were left untouched.');
console.log('These keys enable customer routes, registration and the stub email lifecycle in local mode only. Never add them to Git, logs, or a deployed environment.');
console.log('EMAIL_MODE must stay "stub": this stage sends no real email and wires no provider. Restart npm run dev after changing this file.');
console.log('Note: scripts/init-local.mjs rewrites this file, so run it before this script and restart npm run dev afterwards.');
