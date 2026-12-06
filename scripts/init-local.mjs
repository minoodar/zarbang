import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const nowSeconds = Math.floor(Date.now() / 1000);
const setupToken = `${nowSeconds}.${randomBytes(32).toString('base64url')}`;
const hashKey = randomBytes(32).toString('base64url');
const encryptionKey = randomBytes(32).toString('base64');
const vars = [
  `ADMIN_SETUP_TOKEN=${setupToken}`,
  `HASH_KEY=${hashKey}`,
  `CREDENTIAL_KEYS_JSON={"v1":"${encryptionKey}"}`,
  'ENCRYPTION_KEY_VERSION=v1',
  'ENTRY_API_ENABLED=false',
  'LOCAL_PAYMENT_SIMULATOR=true'
].join('\n') + '\n';
await writeFile(new URL('../worker/.dev.vars', import.meta.url), vars, { encoding: 'utf8', mode: 0o600 });
console.log('Local Worker secrets created in worker/.dev.vars (ignored by Git).');
console.log('Read ADMIN_SETUP_TOKEN from that local-only file to complete first-run setup. It expires after 30 minutes.');
console.log('Do not copy these values into Git, screenshots, logs, or a deployed environment.');
