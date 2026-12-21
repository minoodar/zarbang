import test from 'node:test';
import assert from 'node:assert/strict';
import { EMAIL_OUTBOX_POLICY } from '../worker/src/customer-email.js';
import { RESEND_EMAIL_MODE, RESEND_REQUEST_TIMEOUT_MS, resendEmailAdapter } from '../worker/src/email/resend.js';
import { getEmailAdapter, listEmailAdapters } from '../worker/src/email/registry.js';

// Every request is intercepted by the per-test fetch stub below; no test in this file can reach Resend or send
// real email. The values are obvious local placeholders, not credentials.
const API_KEY = 're_local_test_key_do_not_use';
const FROM = 'Zarbang <no-reply@mail.zarbang.test>';
const RESEND_ENV = { RESEND_API_KEY: API_KEY, RESEND_FROM: FROM };
const MESSAGE = {
  to: 'customer@example.test',
  subject: 'Verify your Zarbang account',
  body: 'Open https://api.zarbang.test/account/verify#token=local-test-token',
  link: 'https://api.zarbang.test/account/verify#token=local-test-token'
};
const ROW = { id: 'row-1', template: 'verify_email', idempotency_key: 'verify_email:' + 'a'.repeat(64) };

async function withFetch(respond, run) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return respond(url, init, calls.length);
  };
  try { return await run(calls); } finally { globalThis.fetch = original; }
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

test('the Resend adapter is registered as production-capable by exact mode', () => {
  assert.equal(RESEND_EMAIL_MODE, 'resend');
  assert.equal(resendEmailAdapter.key, 'resend');
  assert.equal(resendEmailAdapter.production, true);
  assert.equal(getEmailAdapter('resend'), resendEmailAdapter);
  assert.deepEqual(listEmailAdapters().map((adapter) => adapter.key), ['stub', 'resend']);
});

test('the request timeout is bounded safely below the outbox lease', () => {
  assert.ok(RESEND_REQUEST_TIMEOUT_MS > 0);
  assert.ok(RESEND_REQUEST_TIMEOUT_MS < EMAIL_OUTBOX_POLICY.leaseMs);
});

test('a successful send posts the rendered message with the outbox idempotency key', async () => {
  await withFetch(() => jsonResponse({ id: 'email_123' }), async (calls) => {
    assert.equal(await resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), true);
    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer ' + API_KEY);
    assert.equal(init.headers['Content-Type'], 'application/json');
    assert.equal(init.headers['Idempotency-Key'], ROW.idempotency_key);
    assert.ok(init.signal instanceof AbortSignal, 'the request must carry an abort signal');
    assert.equal(init.signal.aborted, false);
    assert.deepEqual(JSON.parse(init.body), {
      from: FROM,
      to: [MESSAGE.to],
      subject: MESSAGE.subject,
      text: MESSAGE.body
    });
  });
});

test('every attempt passes the same stable idempotency key through unchanged', async () => {
  await withFetch(() => jsonResponse({ id: 'email_1' }), async (calls) => {
    await resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW);
    await resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW);
    const otherKey = 'password_reset:' + 'b'.repeat(64);
    await resendEmailAdapter.send(RESEND_ENV, MESSAGE, { ...ROW, idempotency_key: otherKey });
    assert.deepEqual(calls.map((call) => call.init.headers['Idempotency-Key']), [ROW.idempotency_key, ROW.idempotency_key, otherKey]);
  });
});

// Audit item 12: an account-level refusal (401 a rotated key, 403 an unverified sender) is the owner's to repair,
// so it is tagged `transport`, which makes the outbox keep the encrypted message and back off. Tagging it
// `permanent` would retire the row and erase the only verification link a customer holds.
test('an account-level refusal is tagged transport, not permanent, and echoes nothing', async () => {
  for (const status of [401, 403]) {
    const providerBody = { message: 'invalid api key ' + API_KEY + ' for ' + MESSAGE.to };
    await withFetch(() => jsonResponse(providerBody, status), async () => {
      await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), (error) => {
        assert.match(error.message, new RegExp('status ' + status));
        assert.equal(error.transport, true, 'status ' + status + ' is a repairable transport refusal');
        assert.equal(error.permanent, undefined, 'a repairable refusal must not retire the row or erase its ciphertext');
        assert.equal(error.message.includes(API_KEY), false, 'the API key must never appear');
        assert.equal(error.message.includes('local-test-token'), false, 'the email token must never appear');
        assert.equal(error.message.includes('customer@example.test'), false, 'the recipient must never appear');
        assert.equal(error.message.includes('invalid api key'), false, 'the provider body must never be echoed');
        return true;
      });
    });
  }
});

test('an invalid request throws using only the status', async () => {
  await withFetch(() => jsonResponse({ message: 'from domain is not verified', field: 'from' }, 422), async () => {
    await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), (error) => {
      assert.match(error.message, /status 422/);
      assert.equal(error.permanent, true, 'an invalid request cannot succeed on retry');
      assert.equal(error.transport, undefined, 'a rejected request is not a transport fault');
      assert.equal(error.message.includes('not verified'), false);
      return true;
    });
  });
});

test('a rate-limited response throws so the outbox can retry it', async () => {
  await withFetch(() => jsonResponse({ message: 'too many requests' }, 429), async () => {
    await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), (error) => {
      assert.match(error.message, /status 429/);
      assert.equal(error.permanent, undefined, 'a rate limit stays retryable');
      return true;
    });
  });
});

test('request-timeout and too-early responses stay retryable', async () => {
  for (const status of [408, 425]) {
    await withFetch(() => jsonResponse({ message: 'retry later' }, status), async () => {
      await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), (error) => {
        assert.match(error.message, new RegExp('status ' + status));
        assert.equal(error.permanent, undefined, 'status ' + status + ' stays retryable');
        return true;
      });
    });
  }
});

test('transient provider and network failures throw', async () => {
  await withFetch(() => jsonResponse({ message: 'internal error' }, 503), async () => {
    await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), (error) => {
      assert.match(error.message, /status 503/);
      assert.equal(error.permanent, undefined, 'a server fault stays retryable');
      return true;
    });
  });
  await withFetch(() => { throw new TypeError('network unreachable'); }, async () => {
    await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), (error) => {
      assert.match(error.message, /Resend request failed/);
      assert.equal(error.permanent, undefined, 'a network fault stays retryable');
      return true;
    });
  });
});

test('an accepted response without a usable id is treated as malformed', async () => {
  for (const respond of [
    () => new Response('not json', { status: 200 }),
    () => jsonResponse({}, 200),
    () => jsonResponse({ id: 42 }, 200)
  ]) {
    await withFetch(respond, async () => {
      await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, ROW), (error) => {
        assert.match(error.message, /malformed response/);
        assert.equal(error.permanent, undefined, 'a malformed acceptance stays retryable');
        return true;
      });
    });
  }
});

// Our own broken configuration is a transport fault, exactly like a rotated key: the owner can fix it while the
// link is still live, so nothing queued may be destroyed over it. The row's missing idempotency key is different —
// that is a defect in the row itself and can never deliver, so it stays permanent.
test('missing configuration defers and an idempotency-key defect retires, both before any request', async () => {
  await withFetch(() => jsonResponse({ id: 'unused' }), async (calls) => {
    for (const env of [{ RESEND_FROM: FROM }, { RESEND_API_KEY: API_KEY }, { RESEND_API_KEY: API_KEY, RESEND_FROM: '   ' }]) {
      await assert.rejects(resendEmailAdapter.send(env, MESSAGE, ROW), (error) => {
        assert.match(error.message, /RESEND_(API_KEY|FROM)/);
        assert.equal(error.transport, true, 'missing configuration is ours to repair, not the message’s verdict');
        assert.equal(error.permanent, undefined, 'missing configuration must not retire a queued link');
        return true;
      });
    }
    await assert.rejects(resendEmailAdapter.send(RESEND_ENV, MESSAGE, {}), (error) => {
      assert.match(error.message, /idempotency key/);
      assert.equal(error.permanent, true, 'a row without its idempotency key can never be delivered');
      assert.equal(error.transport, undefined);
      return true;
    });
    assert.equal(calls.length, 0, 'configuration failures must not reach the network');
  });
});
