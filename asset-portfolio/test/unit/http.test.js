const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadAppsScript } = require('../support/load-apps-script');

const url = 'https://example.test';

test('a shared deadline limits the request timeout and skips a retry that cannot fit', () => {
  const now = Date.UTC(2026, 11, 6);
  const requests = [];
  const context = loadAppsScript({
    Date: class extends Date { static now() { return now; } },
    UrlFetchApp: { fetch(url, request) { requests.push(request.timeoutSeconds); return response(503); } },
  });
  assert.throws(() => context.fetchMarketText(url, { deadlineMs: now + 1500 }), {
    message: 'source_http_503', attempts: 1,
  });
  assert.throws(() => context.fetchMarketText(url, { deadlineMs: now }), {
    message: 'source_time_budget_exhausted', attempts: 0,
  });
  assert.deepEqual(requests, [1]);
});

function response(status, headers = {}, body = 'market data') {
  return {
    getResponseCode: () => status,
    getHeaders: () => headers,
    getContentText(encoding) {
      assert.equal(encoding, 'UTF-8');
      return body;
    },
  };
}

function simulateRequests(...outcomes) {
  const delays = [];
  const logs = [];
  let attempts = 0;
  const context = loadAppsScript({
    Date: class extends Date { static now() { return Date.UTC(2026, 11, 6, 12, 0, 0); } },
    UrlFetchApp: {
      fetch() {
        const outcome = outcomes[attempts++];
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    },
    Utilities: { sleep: delay => delays.push(delay) },
    console: { log: entry => logs.push(JSON.parse(entry)) },
  });
  return {
    fetch: (options = {}) => context.fetchMarketText(url, options),
    fetchData: (options, parse) => context.fetchMarketData(url, options, parse),
    delays, logs, attempts: () => attempts,
  };
}

test('HTTP retries a transient response once and honors the two-second wait budget', () => {
  const unavailable = simulateRequests(response(503), response(200));
  assert.equal(unavailable.fetch(), 'market data');
  assert.deepEqual(unavailable.delays, [1000]);
  assert.equal(unavailable.attempts(), 2);

  const allowed = simulateRequests(response(429, { 'retry-after': '2' }), response(200));
  assert.equal(allowed.fetch(), 'market data');
  assert.deepEqual(allowed.delays, [2000]);

  const throttled = simulateRequests(response(429, { 'Retry-After': '30' }));
  assert.throws(throttled.fetch, { message: 'source_http_429', attempts: 1, retryAfterMs: 30000 });
  assert.equal(throttled.attempts(), 1);
  assert.deepEqual(throttled.delays, []);
});

test('a connection failure retries once and reports the result of the second attempt', () => {
  const recovered = simulateRequests(new Error('Connection failed'), response(200));
  assert.equal(recovered.fetch(), 'market data');
  assert.deepEqual(recovered.delays, [1000]);
  assert.equal(recovered.attempts(), 2);

  const offline = simulateRequests(new Error('Connection failed'), new Error('Connection failed'));
  assert.throws(offline.fetch, { message: 'source_unreachable', attempts: 2 });
  assert.deepEqual(offline.delays, [1000]);
  assert.equal(offline.attempts(), 2);

  const stillUnavailable = simulateRequests(response(503), response(502));
  assert.throws(stillUnavailable.fetch, { message: 'source_http_502' });
  assert.deepEqual(stillUnavailable.delays, [1000]);
  assert.equal(stillUnavailable.attempts(), 2);
});

test('a permanent HTTP error returns immediately without a retry', () => {
  const missing = simulateRequests(response(404));
  assert.throws(missing.fetch, { message: 'source_http_404', attempts: 1 });
  assert.equal(missing.attempts(), 1);
  assert.deepEqual(missing.delays, []);
});

test('providers may wait longer within their budget and log a retry without leaking request data', () => {
  const options = { maxRetryWaitMs: 10000, retryDelaysMs: [2000], retryLogSource: 'reader' };
  const limited = simulateRequests(response(429, { 'ReTrY-AfTeR': '8' }), response(200));
  assert.equal(limited.fetch(options), 'market data');
  assert.deepEqual(limited.delays, [8000]);
  assert.deepEqual(limited.logs, [{
    source: 'reader', status: 'retrying', reason: 'source_http_429', attempt: 1, waitMs: 8000,
  }]);
  const malformed = simulateRequests(response(503, { 'Retry-After': '1.5' }), response(200));
  assert.equal(malformed.fetch(options), 'market data');
  assert.deepEqual(malformed.delays, [2000]);

  const unavailable = simulateRequests(response(429, { 'Retry-After': 'Sun, 06 Dec 2026 12:01:00 GMT' }));
  assert.throws(() => unavailable.fetch(options), {
    message: 'source_http_429', attempts: 1, retryAfterMs: 60000,
  });
  assert.deepEqual(unavailable.delays, []);
  assert.deepEqual(unavailable.logs, []);
});

test('only explicitly temporary content errors retry; transport and parsing share two attempts', () => {
  const pending = response(200, {}, 'pending');
  const ready = response(200, {}, 'ready');
  const busy = response(429, { 'Retry-After': '4' });
  const options = { retryContentReasons: ['table_not_ready'], maxRetryWaitMs: 5000 };
  function parse(text) {
    if (text === 'ready') return { available: true };
    const error = new Error(text);
    if (text === 'pending') error.marketDataReason = 'table_not_ready';
    throw error;
  }
  const recovered = simulateRequests(pending, ready);
  assert.deepEqual(recovered.fetchData(options, parse), { available: true });
  assert.deepEqual(recovered.delays, [1000]);

  const stillPending = simulateRequests(busy, pending);
  assert.throws(() => stillPending.fetchData(options, parse), { marketDataReason: 'table_not_ready', attempts: 2 });
  assert.equal(stillPending.attempts(), 2);
  assert.deepEqual(stillPending.delays, [4000]);

  const thenLimited = simulateRequests(pending, busy);
  assert.throws(() => thenLimited.fetchData(options, parse), {
    message: 'source_http_429', attempts: 2, retryAfterMs: 4000,
  });
  assert.deepEqual(thenLimited.delays, [1000]);

  const invalid = simulateRequests(response(200, {}, 'changed layout'));
  assert.throws(() => invalid.fetchData(options, parse), { message: 'changed layout', attempts: 1 });
  assert.equal(invalid.attempts(), 1);
  assert.deepEqual(invalid.delays, []);
});
