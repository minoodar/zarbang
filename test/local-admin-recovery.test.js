import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { dirname } from 'node:path';
import {
  LOCAL_CONFIG_PATH, assertLocalConfig, openVerifiedLocalTarget, recoverAdminWithBinding,
  runLocalRecovery
} from '../scripts/recover-admin-local.mjs';
import { hashPassword, verifyPassword } from '../worker/src/security.js';

const localConfig = {
  name: 'zarbang-admin-local',
  workers_dev: false,
  vars: { ENVIRONMENT: 'local' },
  d1_databases: [
    { binding: 'DB', database_name: 'zarbang-local', database_id: '00000000-0000-0000-0000-000000000000' },
    { binding: 'VISITOR_DB', database_name: 'zarbang-visitor-local', database_id: '00000000-0000-0000-0000-000000000001' }
  ]
};
const hashKey = 'local-admin-recovery-test-hash-key-0123456789';

test('local config accepts only the pinned Worker and D1 target', () => {
  assert.equal(assertLocalConfig(localConfig, LOCAL_CONFIG_PATH), true);
  const cases = [
    [{ ...localConfig, name: 'zarbang-api' }, LOCAL_CONFIG_PATH, false],
    [{ ...localConfig, vars: { ENVIRONMENT: 'production' } }, LOCAL_CONFIG_PATH, false],
    [{ ...localConfig, env: { production: { vars: { ENVIRONMENT: 'production' } } } }, LOCAL_CONFIG_PATH, false],
    [{ ...localConfig, d1_databases: [...localConfig.d1_databases, { ...localConfig.d1_databases[0] }] }, LOCAL_CONFIG_PATH, false],
    [{ ...localConfig, d1_databases: [{ ...localConfig.d1_databases[0], remote: true }, localConfig.d1_databases[1]] }, LOCAL_CONFIG_PATH, false],
    [{ ...localConfig, d1_databases: [{ ...localConfig.d1_databases[0], preview_database_id: 'another-db' }, localConfig.d1_databases[1]] }, LOCAL_CONFIG_PATH, false],
    [localConfig, 'E:/site zarbang/worker/wrangler.production.toml', false],
    [localConfig, LOCAL_CONFIG_PATH, true]
  ];
  for (const [config, path, redirected] of cases) assert.throws(() => assertLocalConfig(config, path, redirected));
});

test('local target opens only with verified environment and exact Wrangler proxy options', async () => {
  let options;
  const fakeDb = {
    prepare(sql) {
      assert.match(sql, /SELECT id FROM admins/);
      return { bind(id) { assert.equal(id, 1); return this; }, async first() { return { id: 1 }; } };
    },
    async batch() {}
  };
  const target = await openVerifiedLocalTarget({
    rawConfigReader: () => ({ rawConfig: localConfig, configPath: LOCAL_CONFIG_PATH, redirected: false }),
    proxyFactory: async (value) => {
      options = value;
      assert.equal(process.cwd(), dirname(LOCAL_CONFIG_PATH), 'Wrangler persisted state must be rooted beside the local Worker config.');
      return { env: { ENVIRONMENT: 'local', HASH_KEY: hashKey, DB: fakeDb }, dispose() {} };
    }
  });
  assert.deepEqual(options, { configPath: LOCAL_CONFIG_PATH, persist: true, remoteBindings: false });
  assert.equal(target.env.DB, fakeDb);
  await target.dispose();
});

test('target verification fails closed before the owner password prompt', async () => {
  await assert.rejects(runLocalRecovery({
    args: [], input: Object.assign(new EventEmitter(), { isTTY: true, setRawMode() { throw new Error('password prompt ran before target verification'); } }),
    output: { isTTY: true, write() {} },
    rawConfigReader: () => ({ rawConfig: { ...localConfig, vars: { ENVIRONMENT: 'production' } }, configPath: LOCAL_CONFIG_PATH }),
    proxyFactory: async () => { throw new Error('must not open'); }
  }), /target verification failed/);
});

test('command-line passwords and options are rejected before opening Wrangler bindings', async () => {
  let opened = false;
  await assert.rejects(runLocalRecovery({
    args: ['a-password-value'], input: {}, output: {},
    proxyFactory: async () => { opened = true; }
  }), /accepts no command-line arguments/);
  assert.equal(opened, false);
});

function createD1Database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE admins (id INTEGER PRIMARY KEY, password_hash TEXT NOT NULL, totp_ciphertext TEXT NOT NULL,
      totp_key_version TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, revoked_at INTEGER);
    CREATE TABLE recovery_codes (code_hash TEXT PRIMARY KEY, used_at INTEGER);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, entity_type TEXT NOT NULL,
      entity_id TEXT, created_at INTEGER NOT NULL);
  `);
  let batchCalls = 0;
  const DB = {
    prepare(sql) {
      const statement = {
        sql,
        bindings: [],
        bind(...bindings) { this.bindings = bindings; return this; },
        async first() { return sqlite.prepare(sql).get(...this.bindings) || null; },
        async run() {
          const result = sqlite.prepare(sql).run(...this.bindings);
          return { success: true, meta: { changes: Number(result.changes) } };
        }
      };
      return statement;
    },
    async batch(statements) {
      batchCalls += 1;
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) {
          const result = sqlite.prepare(statement.sql).run(...statement.bindings);
          results.push({ success: true, meta: { changes: Number(result.changes) } });
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  };
  return { sqlite, DB, batchCalls: () => batchCalls };
}

async function seedLocalAdmin(DB) {
  const env = { HASH_KEY: hashKey, DB };
  const oldHash = await hashPassword(env, 'old-local-password-123');
  DB.prepare('INSERT INTO admins(id, password_hash, totp_ciphertext, totp_key_version, updated_at) VALUES (?, ?, ?, ?, ?)')
    .bind(1, oldHash, 'synthetic-totp-ciphertext', 'local-v1', 10).run();
  DB.prepare('INSERT INTO sessions(id, revoked_at) VALUES (?, NULL)').bind('local-session-a').run();
  DB.prepare('INSERT INTO sessions(id, revoked_at) VALUES (?, NULL)').bind('local-session-b').run();
  DB.prepare('INSERT INTO sessions(id, revoked_at) VALUES (?, ?)').bind('old-revoked-session', 9).run();
  DB.prepare('INSERT INTO recovery_codes(code_hash, used_at) VALUES (?, NULL)').bind('synthetic-recovery-hash-a').run();
  DB.prepare('INSERT INTO recovery_codes(code_hash, used_at) VALUES (?, ?)').bind('synthetic-recovery-hash-b', 8).run();
  return { env, oldHash };
}

test('local recovery hashes with Worker logic and atomically changes only password, sessions, and audit', async () => {
  const { sqlite, DB, batchCalls } = createD1Database();
  try {
    const { env, oldHash } = await seedLocalAdmin(DB);
    const beforeCodes = sqlite.prepare('SELECT code_hash, used_at FROM recovery_codes ORDER BY code_hash').all();
    const now = 123456789;
    assert.equal(await recoverAdminWithBinding(env, 'new-local-password-456', now), true);
    assert.equal(batchCalls(), 1);
    const admin = sqlite.prepare('SELECT password_hash, totp_ciphertext, totp_key_version, updated_at FROM admins WHERE id = 1').get();
    assert.notEqual(admin.password_hash, oldHash);
    assert.equal(await verifyPassword(env, 'new-local-password-456', admin.password_hash), true);
    assert.equal(await verifyPassword(env, 'old-local-password-123', admin.password_hash), false);
    assert.deepEqual({ ciphertext: admin.totp_ciphertext, version: admin.totp_key_version }, {
      ciphertext: 'synthetic-totp-ciphertext', version: 'local-v1'
    });
    assert.deepEqual(sqlite.prepare('SELECT code_hash, used_at FROM recovery_codes ORDER BY code_hash').all(), beforeCodes);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL').get().count, 0);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE action = ? AND entity_id = ? AND created_at = ?')
      .get('admin.password.local_recovery', '1', now).count, 1);
  } finally {
    sqlite.close();
  }
});

test('a D1 batch failure rolls back password update, session revocation, and audit insertion', async () => {
  const { sqlite, DB, batchCalls } = createD1Database();
  try {
    const { env, oldHash } = await seedLocalAdmin(DB);
    sqlite.exec(`CREATE TRIGGER fail_local_recovery_audit BEFORE INSERT ON audit_log
      WHEN NEW.action = 'admin.password.local_recovery' BEGIN SELECT RAISE(ABORT, 'injected test failure'); END;`);
    await assert.rejects(recoverAdminWithBinding(env, 'new-local-password-789', 987654321), /injected test failure/);
    assert.equal(batchCalls(), 1);
    assert.equal(sqlite.prepare('SELECT password_hash FROM admins WHERE id = 1').get().password_hash, oldHash);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL').get().count, 2);
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count, 0);
  } finally {
    sqlite.close();
  }
});

