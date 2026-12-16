import { createRequire } from 'node:module';
import { stdin, stdout } from 'node:process';
import { StringDecoder } from 'node:string_decoder';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { hashPassword, verifyPassword } from '../worker/src/security.js';
import { validatePassword } from '../worker/src/validation.js';

const require = createRequire(import.meta.url);
const { experimental_readRawConfig, getPlatformProxy } = require('wrangler');
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const LOCAL_CONFIG_PATH = resolve(REPO_ROOT, 'worker', 'wrangler.toml');
const EXPECTED_WORKER = 'zarbang-admin-local';
const EXPECTED_DATABASE = 'zarbang-local';
const EXPECTED_DATABASE_ID = '00000000-0000-0000-0000-000000000000';
const AUDIT_ACTION = 'admin.password.local_recovery';
const OWNER_CONFIRMATION = 'RECOVER LOCAL ADMIN';

export function assertLocalConfig(rawConfig, configPath, redirected = false, expectedPath = LOCAL_CONFIG_PATH) {
  if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) throw new Error('Local Wrangler configuration could not be verified.');
  if (resolve(configPath || '') !== resolve(expectedPath) || redirected) throw new Error('Only worker/wrangler.toml is allowed for local recovery.');
  if (rawConfig.name !== EXPECTED_WORKER || rawConfig.workers_dev !== false) throw new Error('The configured Worker is not the approved local Worker.');
  if (rawConfig.vars?.ENVIRONMENT !== 'local') throw new Error('The Worker environment is not local.');
  if (rawConfig.env && (typeof rawConfig.env !== 'object' || Array.isArray(rawConfig.env) || Object.keys(rawConfig.env).length !== 0)) {
    throw new Error('Environment-specific Wrangler overlays are not allowed.');
  }
  const databases = rawConfig.d1_databases;
  if (!Array.isArray(databases)) throw new Error('The local D1 binding could not be verified.');
  const dbBindings = databases.filter((binding) => binding && binding.binding === 'DB');
  if (dbBindings.length !== 1) throw new Error('The local D1 target is ambiguous.');
  const [db] = dbBindings;
  if (db.database_name !== EXPECTED_DATABASE || db.database_id !== EXPECTED_DATABASE_ID ||
      ('remote' in db && db.remote !== false) || db.preview_database_name != null || db.preview_database_id != null) {
    throw new Error('The configured D1 target is not the approved local database.');
  }
  return true;
}

export async function openVerifiedLocalTarget({
  configPath = LOCAL_CONFIG_PATH,
  rawConfigReader = experimental_readRawConfig,
  proxyFactory = getPlatformProxy
} = {}) {
  let proxy;
  try {
    const parsed = rawConfigReader({ config: configPath }, { useRedirectIfAvailable: false });
    assertLocalConfig(parsed.rawConfig, parsed.configPath, parsed.redirected);
    // Wrangler's persisted local state is rooted at the process working directory. Anchor it to the
    // Worker config directory so running this CLI from the repository root cannot select another D1 store.
    const originalCwd = process.cwd();
    try {
      process.chdir(dirname(LOCAL_CONFIG_PATH));
      proxy = await proxyFactory({ configPath: LOCAL_CONFIG_PATH, persist: true, remoteBindings: false });
    } finally {
      process.chdir(originalCwd);
    }
    const env = proxy?.env;
    if (!env || env.ENVIRONMENT !== 'local' || !env.DB || env.DB === env.VISITOR_DB ||
        typeof env.DB.prepare !== 'function' || typeof env.DB.batch !== 'function' ||
        typeof env.HASH_KEY !== 'string' || env.HASH_KEY.length < 32) {
      throw new Error('The local Worker bindings could not be verified.');
    }
    const account = await env.DB.prepare('SELECT id FROM admins WHERE id = ?').bind(1).first();
    if (!account || account.id !== 1) throw new Error('The local admin record could not be verified.');
    return { env, dispose: () => proxy.dispose() };
  } catch (_) {
    if (proxy?.dispose) await proxy.dispose();
    throw new Error('Local recovery target verification failed; no password was requested and no recovery was attempted.');
  }
}

export async function recoverAdminWithBinding(env, password, now = Date.now()) {
  validatePassword(password);
  if (!env || typeof env.HASH_KEY !== 'string' || env.HASH_KEY.length < 32 ||
      !env.DB || typeof env.DB.prepare !== 'function' || typeof env.DB.batch !== 'function') {
    throw new Error('The verified local Worker binding is unavailable.');
  }

  const account = await env.DB.prepare('SELECT id FROM admins WHERE id = ?').bind(1).first();
  if (!account || account.id !== 1) throw new Error('The verified local admin record is unavailable.');

  const passwordHash = await hashPassword(env, password);
  const statements = [
    env.DB.prepare(`UPDATE admins SET password_hash = ?, updated_at = ?
      WHERE id = 1 AND EXISTS (SELECT 1 FROM admins WHERE id = 1)`).bind(passwordHash, now),
    env.DB.prepare(`UPDATE sessions SET revoked_at = ?
      WHERE revoked_at IS NULL AND EXISTS (SELECT 1 FROM admins WHERE id = 1)`).bind(now),
    env.DB.prepare(`INSERT INTO audit_log(action, entity_type, entity_id, created_at)
      SELECT ?, 'admin', '1', ? WHERE EXISTS (SELECT 1 FROM admins WHERE id = 1)`).bind(AUDIT_ACTION, now)
  ];

  // D1 batch is the only mutation path. A SQL failure rolls back all statements in this batch.
  const results = await env.DB.batch(statements);
  if (!Array.isArray(results) || results.length !== 3 || results.some((result) => !result || result.success === false)) {
    throw new Error('The local recovery batch did not return verifiable results.');
  }
  const changes = results.map((result) => result.meta?.changes);
  if (changes[0] !== 1 || !Number.isInteger(changes[1]) || changes[1] < 0 || changes[2] !== 1) {
    throw new Error('The local recovery batch did not update the expected admin record.');
  }

  const [updatedAdmin, activeSessions, auditEvent] = await Promise.all([
    env.DB.prepare('SELECT id, password_hash FROM admins WHERE id = 1').first(),
    env.DB.prepare('SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL').first(),
    env.DB.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE action = ? AND entity_type = ? AND entity_id = ? AND created_at = ?')
      .bind(AUDIT_ACTION, 'admin', '1', now).first()
  ]);
  if (!updatedAdmin || !await verifyPassword(env, password, updatedAdmin.password_hash) ||
      activeSessions?.count !== 0 || auditEvent?.count !== 1) {
    throw new Error('Local recovery postconditions could not be verified.');
  }
  return true;
}

export function createHiddenPasswordReader(input = stdin, output = stdout) {
  return (prompt) => {
    if (!input.isTTY || typeof input.setRawMode !== 'function') throw new Error('Run local recovery in a private interactive terminal.');
    return new Promise((resolvePromise, rejectPromise) => {
      const decoder = new StringDecoder('utf8');
      let value = '';
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        input.off('data', onData);
        if (input.isRaw) input.setRawMode(false);
        output.write('\n');
      };
      const onData = (chunk) => {
        for (const character of decoder.write(chunk)) {
          if (character === '\u0003' || character === '\u0004') {
            cleanup();
            rejectPromise(new Error('Cancelled.'));
            return;
          }
          if (character === '\r' || character === '\n') {
            cleanup();
            resolvePromise(value);
            return;
          }
          if (character === '\u007f' || character === '\b') value = Array.from(value).slice(0, -1).join('');
          else if (character >= ' ') {
            value += character;
            if (value.length > 128) {
              cleanup();
              rejectPromise(new Error('Password must be 14 to 128 characters.'));
              return;
            }
          }
        }
      };
      output.write(prompt);
      try {
        input.setRawMode(true);
        input.resume();
        input.on('data', onData);
      } catch (_) {
        cleanup();
        rejectPromise(new Error('Hidden terminal input is unavailable.'));
      }
    });
  };
}

async function readOwnerConfirmation(input = stdin, output = stdout) {
  const rl = createInterface({ input, output, terminal: true });
  try {
    const answer = await rl.question(`Type ${OWNER_CONFIRMATION} to continue: `);
    if (answer !== OWNER_CONFIRMATION) throw new Error('Owner confirmation did not match.');
  } finally {
    rl.close();
  }
}

export async function runLocalRecovery({
  args = [],
  input = stdin,
  output = stdout,
  proxyFactory,
  rawConfigReader
} = {}) {
  if (args.length) throw new Error('This command accepts no command-line arguments.');
  if (!input.isTTY || typeof input.setRawMode !== 'function' || !output.isTTY) {
    throw new Error('Run local recovery in a private interactive terminal.');
  }
  const target = await openVerifiedLocalTarget({ proxyFactory, rawConfigReader });
  try {
    const readHidden = createHiddenPasswordReader(input, output);
    const password = await readHidden('New admin password (14–128 characters; input hidden): ');
    const repeated = await readHidden('Repeat new admin password (input hidden): ');
    if (password !== repeated) throw new Error('Passwords do not match.');
    validatePassword(password);
    await readOwnerConfirmation(input, output);
    await recoverAdminWithBinding(target.env, password);
    output.write('Local admin password recovered. Existing TOTP and recovery codes were preserved; local sessions were revoked.\n');
  } finally {
    await target.dispose();
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  try {
    await runLocalRecovery({ args: process.argv.slice(2) });
  } catch (_) {
    stdout.write('Local admin recovery stopped. No secrets or authentication data were printed.\n');
    process.exitCode = 1;
  }
}
