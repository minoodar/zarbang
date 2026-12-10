import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.js';
import { keyedHash } from '../worker/src/security.js';

const origin = 'https://zarbang.test';
const localOrigin = 'http://localhost:8000';
const rejectingStoreDb = {
  prepare() {
    throw new Error('visitor statistics must not query the store DB');
  }
};

class VisitorDb {
  constructor() {
    this.rows = new Map();
    this.rateLimits = new Map();
    this.writes = 0;
  }

  prepare(sql) {
    const db = this;
    let bindings = [];
    return {
      bind(...values) { bindings = values; return this; },
      async first() {
        if (sql.includes('SELECT last_heartbeat_at FROM public_visitors')) {
          const row = db.rows.get(bindings[0]);
          return row ? { last_heartbeat_at: row.last_heartbeat_at } : null;
        }
        if (sql.includes('COUNT(*) AS total_unique_visitors')) {
          const now = bindings[0];
          const cutoff = bindings[1];
          let active = 0;
          let total = 0;
          for (const row of db.rows.values()) {
            if (row.first_seen_at < cutoff) continue;
            total += 1;
            if (row.active_until > now) active += 1;
          }
          return { total_unique_visitors: total, active_visitors: active };
        }
        throw new Error('Unexpected query: ' + sql);
      },
      async run() {
        if (sql.includes('INSERT INTO public_visitor_rate_limits')) {
          const [hash, windowStart, expiresAt, sameWindow, resetWindow, limit] = bindings;
          const current = db.rateLimits.get(hash);
          if (current && current.window_started_at === sameWindow && current.request_count >= limit) {
            return { meta: { changes: 0 } };
          }
          const requestCount = current && current.window_started_at === sameWindow ? current.request_count + 1 : 1;
          db.rateLimits.set(hash, { window_started_at: windowStart, request_count: requestCount, expires_at: expiresAt });
          return { meta: { changes: 1 } };
        }
        if (sql.includes('DELETE FROM public_visitors')) {
          const cutoff = bindings[0];
          for (const [key, row] of db.rows) if (row.first_seen_at < cutoff) db.rows.delete(key);
          return { meta: { changes: 1 } };
        }
        if (sql.includes('DELETE FROM public_visitor_rate_limits')) {
          const now = bindings[0];
          for (const [key, row] of db.rateLimits) if (row.expires_at <= now) db.rateLimits.delete(key);
          return { meta: { changes: 1 } };
        }
        if (sql.includes('INSERT INTO public_visitors')) {
          const [hash, firstSeen, heartbeat, activeUntil, threshold] = bindings;
          const current = db.rows.get(hash);
          if (!current) {
            db.rows.set(hash, { first_seen_at: firstSeen, last_heartbeat_at: heartbeat, active_until: activeUntil });
            db.writes += 1;
            return { meta: { changes: 1 } };
          }
          if (current.last_heartbeat_at <= threshold) {
            current.last_heartbeat_at = heartbeat;
            current.active_until = activeUntil;
            db.writes += 1;
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }
        throw new Error('Unexpected write: ' + sql);
      }
    };
  }
}

function env(overrides = {}) {
  return Object.assign({
    VISITOR_DB: new VisitorDb(),
    DB: rejectingStoreDb,
    HASH_KEY: 'visitor-test-key-only',
    PUBLIC_ORIGIN: origin,
    ENVIRONMENT: 'production'
  }, overrides);
}

async function csrf(enviroment, requestOrigin = origin) {
  const response = await worker.fetch(new Request(origin + '/api/public/csrf', {
    method: 'GET', headers: { Origin: requestOrigin }
  }), enviroment);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(response.headers.get('set-cookie'), null, 'public CSRF must not set the admin CSRF cookie');
  return { token: body.csrfToken };
}

async function heartbeat(enviroment, visitorCookie, userAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36', ip = '203.0.113.25', requestOrigin = origin) {
  const csrfState = await csrf(enviroment, requestOrigin);
  const cookies = [visitorCookie].filter(Boolean).join('; ');
  return worker.fetch(new Request(origin + '/api/public/visitor-stats', {
    method: 'POST',
    headers: {
      Origin: requestOrigin,
      Cookie: cookies,
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrfState.token,
      'User-Agent': userAgent,
      'CF-Connecting-IP': ip
    },
    body: '{}'
  }), enviroment);
}

function visitorCookie(response) {
  const value = response.headers.get('set-cookie') || '';
  const match = value.match(/(__Host-zarbang_visitor=[^;,]+)/);
  assert.ok(match, 'a new anonymous visitor receives an opaque cookie');
  return match[1];
}

async function signedVisitorCookie(environment, expiresAt, nonce = 'A'.repeat(32)) {
  const unsigned = 'v1.' + expiresAt + '.' + nonce;
  const signature = await keyedHash(environment.HASH_KEY, 'public-visitor-cookie-signature:' + unsigned);
  return '__Host-zarbang_visitor=' + unsigned + '.' + signature;
}

async function responseCounts(response) {
  assert.equal(response.status, 200);
  return response.json();
}

async function withClock(initial, callback) {
  const original = Date.now;
  let now = initial;
  Date.now = () => now;
  try {
    return await callback((milliseconds) => { now += milliseconds; });
  } finally {
    Date.now = original;
  }
}

test('visitor identifiers persist as hashes and repeated visits count once', async () => {
  await withClock(1_800_000_000_000, async () => {
    const environment = env();
    const first = await heartbeat(environment, '');
    const cookie = visitorCookie(first);
    assert.deepEqual(await responseCounts(first), { activeVisitors: 1, totalUniqueVisitors: 1 });
    const second = await heartbeat(environment, cookie);
    assert.deepEqual(await responseCounts(second), { activeVisitors: 1, totalUniqueVisitors: 1 });
    assert.equal(environment.VISITOR_DB.rows.size, 1);
    const [[hash, stored]] = [...environment.VISITOR_DB.rows.entries()];
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(hash.includes(cookie.split('=')[1]), false);
    assert.deepEqual(Object.keys(stored).sort(), ['active_until', 'first_seen_at', 'last_heartbeat_at']);
    assert.equal(environment.VISITOR_DB.rateLimits.size, 1);
    assert.equal([...environment.VISITOR_DB.rateLimits.values()][0].request_count, 1);
    assert.match(cookie, /^__Host-zarbang_visitor=v1\.\d{10}\.[A-Za-z0-9_-]{32}\.[a-f0-9]{64}$/);
    const cookieHeader = first.headers.get('set-cookie') || '';
    assert.match(cookieHeader, /Path=\/; Max-Age=31536000; Secure; SameSite=Strict; HttpOnly/);
  });
});

test('heartbeat throttling avoids writes until 90 seconds have elapsed', async () => {
  await withClock(1_800_000_000_000, async (advance) => {
    const environment = env();
    const first = await heartbeat(environment, '');
    const cookie = visitorCookie(first);
    assert.equal(environment.VISITOR_DB.writes, 1);
    advance(89_000);
    await responseCounts(await heartbeat(environment, cookie));
    assert.equal(environment.VISITOR_DB.writes, 1, 'the visitor is not written again inside the interval');
    advance(1_000);
    await responseCounts(await heartbeat(environment, cookie));
    assert.equal(environment.VISITOR_DB.writes, 2, 'a new heartbeat refreshes presence at 90 seconds');
  });
});

test('active presence expires at the exact five-minute boundary', async () => {
  await withClock(1_800_000_000_000, async (advance) => {
    const environment = env();
    const first = await heartbeat(environment, '');
    advance(5 * 60 * 1000);
    const second = await heartbeat(environment, '');
    assert.deepEqual(await responseCounts(second), { activeVisitors: 1, totalUniqueVisitors: 2 });
    assert.equal([...environment.VISITOR_DB.rows.values()][0].active_until, Date.now());
    assert.equal(environment.VISITOR_DB.rows.size, 2);
    assert.ok(visitorCookie(first));
  });
});

test('missing, malformed, forged, and expired identifiers receive a fresh signed cookie', async () => {
  await withClock(1_800_000_000_000, async () => {
    const environment = env();
    const nowSeconds = Math.floor(Date.now() / 1000);
    const inputs = [
      '',
      '__Host-zarbang_visitor=not-a-token',
      '__Host-zarbang_visitor=v1.' + (nowSeconds + 100) + '.' + 'B'.repeat(32) + '.' + '0'.repeat(64),
      await signedVisitorCookie(environment, nowSeconds)
    ];
    for (const input of inputs) {
      const response = await heartbeat(environment, input);
      assert.equal(response.status, 200);
      const issued = visitorCookie(response).split('=')[1];
      const parts = issued.split('.');
      assert.equal(parts.length, 4);
      assert.ok(Number(parts[1]) > nowSeconds);
      assert.equal(await keyedHash(environment.HASH_KEY, 'public-visitor-cookie-signature:' + parts.slice(0, 3).join('.')), parts[3]);
    }
    assert.equal(environment.VISITOR_DB.rows.size, inputs.length);
  });
});

test('a valid signed identifier is accepted until its exact expiry boundary', async () => {
  await withClock(1_800_000_000_000, async (advance) => {
    const environment = env();
    const expiry = Math.floor(Date.now() / 1000) + 1;
    const valid = await signedVisitorCookie(environment, expiry, 'C'.repeat(32));
    const accepted = await heartbeat(environment, valid);
    assert.equal(accepted.status, 200);
    assert.equal((accepted.headers.get('set-cookie') || '').includes('__Host-zarbang_visitor='), false);
    advance(1000);
    const expired = await heartbeat(environment, valid);
    assert.equal(expired.status, 200);
    assert.ok((expired.headers.get('set-cookie') || '').includes('__Host-zarbang_visitor='));
    assert.equal(environment.VISITOR_DB.rows.size, 2);
  });
});

test('per-source abuse limit is atomic under concurrent requests and resets at the next hour', async () => {
  await withClock(1_800_000_000_000, async (advance) => {
    const environment = env();
    const ip = '198.51.100.77';
    const rateKey = await keyedHash(environment.HASH_KEY, 'public-visitor-rate:' + ip);
    const windowStart = Math.floor(Date.now() / (60 * 60 * 1000)) * 60 * 60 * 1000;
    environment.VISITOR_DB.rateLimits.set(rateKey, { window_started_at: windowStart, request_count: 499, expires_at: windowStart + 2 * 60 * 60 * 1000 });
    const results = await Promise.all(Array.from({ length: 3 }, () => heartbeat(environment, '', undefined, ip)));
    assert.equal(results.filter((response) => response.status === 200).length, 1);
    assert.equal(results.filter((response) => response.status === 429).length, 2);
    assert.equal(environment.VISITOR_DB.rateLimits.get(rateKey).request_count, 500);
    assert.equal(environment.VISITOR_DB.rows.size, 1);
    advance(60 * 60 * 1000);
    const nextWindow = await heartbeat(environment, '', undefined, ip);
    assert.equal(nextWindow.status, 200);
    assert.equal(environment.VISITOR_DB.rateLimits.get(rateKey).request_count, 1);
  });
});

test('retention excludes and prunes identifiers older than 365 days', async () => {
  await withClock(1_800_000_000_000, async () => {
    const environment = env();
    const cutoff = Date.now() - 365 * 24 * 60 * 60 * 1000;
    environment.VISITOR_DB.rows.set('e'.repeat(64), { first_seen_at: cutoff - 1, last_heartbeat_at: Date.now(), active_until: Date.now() + 1000 });
    environment.VISITOR_DB.rows.set('f'.repeat(64), { first_seen_at: cutoff, last_heartbeat_at: Date.now(), active_until: Date.now() + 1000 });
    environment.VISITOR_DB.rateLimits.set('a'.repeat(64), { window_started_at: cutoff, request_count: 1, expires_at: Date.now() });
    const response = await heartbeat(environment, '');
    assert.deepEqual(await responseCounts(response), { activeVisitors: 2, totalUniqueVisitors: 2 });
    assert.equal(environment.VISITOR_DB.rows.has('e'.repeat(64)), false);
    assert.equal(environment.VISITOR_DB.rows.has('f'.repeat(64)), true, 'the exact 365-day cutoff remains in the reporting window');
    assert.equal(environment.VISITOR_DB.rateLimits.has('a'.repeat(64)), false, 'expired rate keys are pruned on new identity creation');
  });
});

test('obvious bots do not create visitor rows or receive a visitor identifier', async () => {
  await withClock(1_800_000_000_000, async () => {
    const environment = env();
    const response = await heartbeat(environment, '', 'Googlebot/2.1 (+http://www.google.com/bot.html)');
    assert.equal(response.status, 404);
    assert.equal(environment.VISITOR_DB.rows.size, 0);
    assert.equal(environment.VISITOR_DB.rateLimits.size, 0);
    assert.equal(Boolean(response.headers.get('set-cookie')?.includes('__Host-zarbang_visitor=')), false);
  });
});

test('public visitor response contains aggregates only and rejects invalid origin or CSRF', async () => {
  await withClock(1_800_000_000_000, async () => {
    const environment = env();
    const response = await heartbeat(environment, '');
    const body = await responseCounts(response);
    assert.deepEqual(Object.keys(body).sort(), ['activeVisitors', 'totalUniqueVisitors']);
    assert.equal(JSON.stringify(body).includes('visitor_hash'), false);
    assert.equal(JSON.stringify(body).includes('User-Agent'), false);
    assert.equal(JSON.stringify(body).includes('visitor-test-key-only'), false);

    const wrongOrigin = await worker.fetch(new Request(origin + '/api/public/visitor-stats', {
      method: 'POST', headers: { Origin: 'https://attacker.test', 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }, body: '{}'
    }), environment);
    assert.equal(wrongOrigin.status, 403);
    const missingCsrf = await worker.fetch(new Request(origin + '/api/public/visitor-stats', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' }, body: '{}'
    }), environment);
    assert.equal(missingCsrf.status, 403);
  });
});

test('public CSRF does not overwrite an existing admin CSRF cookie', async () => {
  const response = await worker.fetch(new Request(origin + '/api/public/csrf', {
    headers: { Origin: origin, Cookie: '__Host-zarbang_csrf=existing-admin-csrf-token' }
  }), env());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  const body = await response.json();
  assert.equal(typeof body.csrfToken, 'string');
});

test('visitor statistics use only VISITOR_DB and never the store DB', async () => {
  await withClock(1_800_000_000_000, async () => {
    const environment = env();
    assert.equal((await heartbeat(environment, '')).status, 200);
    assert.equal(environment.VISITOR_DB.rows.size, 1);
  });
});

test('local development origin is explicit and is rejected outside local mode', async () => {
  await withClock(1_800_000_000_000, async () => {
    const local = env({ ENVIRONMENT: 'local', LOCAL_DEV_ORIGINS: localOrigin });
    const csrfResponse = await worker.fetch(new Request(origin + '/api/public/csrf', {
      headers: { Origin: localOrigin }
    }), local);
    assert.equal(csrfResponse.status, 200);
    assert.equal(csrfResponse.headers.get('access-control-allow-origin'), localOrigin);

    const accepted = await heartbeat(local, '', undefined, '203.0.113.25', localOrigin);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers.get('access-control-allow-origin'), localOrigin);

    const production = env({ ENVIRONMENT: 'production', LOCAL_DEV_ORIGINS: localOrigin });
    const rejected = await heartbeat(production, '', undefined, '203.0.113.25', localOrigin);
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get('access-control-allow-origin'), null);
    const preflight = await worker.fetch(new Request(origin + '/api/public/visitor-stats', {
      method: 'OPTIONS', headers: { Origin: localOrigin }
    }), production);
    assert.equal(preflight.status, 403);
  });
});
