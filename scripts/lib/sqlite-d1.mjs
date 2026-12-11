// A minimal Cloudflare-D1-shaped wrapper over a node:sqlite DatabaseSync handle. It mirrors the in-repo test
// harness exactly: prepare/bind/first/all/run plus a batch() that runs every statement as one synchronous
// SQLite transaction, so the local email-drain script exercises the SAME atomic single-use token claim and
// outbox-lease semantics the Worker relies on. This is local tooling only; it contacts no Cloudflare service.
export function createSqliteD1(db) {
  const exec = (sql, bindings, mode) => {
    const statement = db.prepare(sql);
    if (mode === 'run') return { meta: { changes: Number(statement.run(...bindings).changes) } };
    const rows = statement.all(...bindings);
    return mode === 'first' ? (rows[0] || null) : rows;
  };
  return {
    prepare(sql) {
      return {
        sql,
        bindings: [],
        bind(...bindings) { this.bindings = bindings; return this; },
        async first() { return exec(sql, this.bindings, 'first'); },
        async all() { return { results: exec(sql, this.bindings, 'all') }; },
        async run() { return exec(sql, this.bindings, 'run'); }
      };
    },
    async batch(statements) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => exec(statement.sql, statement.bindings, 'run'));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch (_) { /* rollback is best effort */ }
        throw error;
      }
    }
  };
}
