/**
 * Fetch a source URL and return the body of a successful HTTP 200 response as
 * UTF-8 text. Providers that validate content inside the retry budget use
 * fetchMarketData directly and pass their parser.
 */
function fetchMarketText(url, options = {}) {
  return fetchMarketData(url, options, text => text);
}

/**
 * Download a response and pass its text and one-based attempt number to the parser.
 * Transport failures and temporary parser errors share the same retry schedule.
 */
function fetchMarketData(url, options, parseText) {
  const { retryDelaysMs = [1000], retryContentReasons = [] } = options;
  const transientStatuses = [429, 500, 502, 503, 504];
  for (let attempt = 1; attempt <= retryDelaysMs.length + 1; attempt++) {
    const response = fetchMarketResponse(url, options, attempt - 1);
    const status = response?.getResponseCode();
    let error;
    let canRetry;
    if (status === 200) {
      try {
        return parseText(response.getContentText('UTF-8'), attempt);
      } catch (cause) {
        error = cause && typeof cause === 'object' ? cause : marketDataError('source_error');
        canRetry = retryContentReasons.includes(error.marketDataReason);
      }
    } else {
      error = marketDataError(response ? `source_http_${status}` : 'source_unreachable');
      canRetry = !response || transientStatuses.includes(status);
    }

    error.attempts = attempt;
    if (!canRetry) throw error;
    waitForMarketRetry(response, error, retryDelaysMs[attempt - 1], options);
  }
}

/**
 * Send one request within the remaining workflow time. An expired deadline
 * reports how many requests were already sent. A transport exception returns
 * null so the caller can decide whether another attempt is available.
 */
function fetchMarketResponse(url, options, completedAttempts) {
  const { headers = {}, timeoutSeconds = 15, deadlineMs } = options;
  let requestTimeout = timeoutSeconds;
  if (deadlineMs !== undefined) {
    const secondsLeft = Math.floor((deadlineMs - Date.now()) / 1000);
    if (secondsLeft < 1) {
      const error = marketDataError('source_time_budget_exhausted');
      error.attempts = completedAttempts;
      throw error;
    }
    requestTimeout = Math.min(timeoutSeconds, secondsLeft);
  }
  const request = { muteHttpExceptions: true, headers, timeoutSeconds: requestTimeout };
  try {
    return UrlFetchApp.fetch(url, request);
  } catch {
    return null;
  }
}

/**
 * Wait before the next attempt, or throw the last failure if the retry schedule
 * or time budget is exhausted. Record a server-provided delay even on the final
 * failure so the execution log can explain a rate limit.
 */
function waitForMarketRetry(response, error, scheduledDelayMs, options) {
  const { maxRetryWaitMs = 2000, deadlineMs, retryLogSource } = options;
  const retryAfterMs = marketRetryAfterMs(response);
  if (retryAfterMs !== undefined) error.retryAfterMs = retryAfterMs;
  if (scheduledDelayMs === undefined) throw error;

  const waitMs = retryAfterMs ?? scheduledDelayMs;
  if (waitMs > maxRetryWaitMs) throw error;
  // UrlFetchApp needs at least one whole second after sleeping to start another request.
  if (deadlineMs !== undefined && Date.now() + waitMs + 1000 > deadlineMs) throw error;
  if (retryLogSource) {
    console.log(JSON.stringify({
      source: retryLogSource, status: 'retrying', reason: error.marketDataReason, attempt: error.attempts, waitMs,
    }));
  }
  Utilities.sleep(waitMs);
}

/**
 * Read the server's Retry-After header, which can hold seconds or an HTTP date,
 * and return its delay in milliseconds. For example, '2' gives 2000. Return
 * undefined when there is no valid header so the caller can use its default.
 */
function marketRetryAfterMs(response) {
  const headers = response?.getHeaders?.() ?? {};
  const key = Object.keys(headers).find(name => name.toLowerCase() === 'retry-after');
  if (!key) return undefined;

  const value = String(headers[key]).trim();
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  // HTTP dates start with a weekday name. Date.parse also accepts unrelated strings like "1.5".
  if (!/^[a-z]{3,9}[, ]/i.test(value)) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? Math.max(0, timestamp - Date.now()) : undefined;
}

