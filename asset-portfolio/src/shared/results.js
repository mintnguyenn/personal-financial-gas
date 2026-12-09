/**
 * A validated price is confirmed when its write succeeded or the existing
 * cell already matched. A skip for any other reason leaves the price unverified.
 */
function isConfirmedPriceOutcome(outcome) {
  if (!outcome) return false;
  return outcome.status === 'updated' ||
    (outcome.status === 'skipped' && outcome.reason === 'already_current');
}

/**
 * Decide whether History can use a module report. Fund reports a single price.
 * Stock and Gold include row outcomes, which must agree with the summary.
 */
function isPriceRefreshConfirmed(report) {
  const rows = report.results;
  if (rows === undefined) return isConfirmedPriceOutcome(report);
  if (!Array.isArray(rows) || rows.length === 0) return false;
  if (!rows.every(isConfirmedPriceOutcome)) return false;

  const anyUpdated = rows.some(row => row.status === 'updated');
  const expectedStatus = anyUpdated ? 'updated' : 'skipped';
  return report.status === expectedStatus;
}

/**
 * Combine per-row results into a module report for Stock or Gold.
 * For example, one confirmed update plus a failed lookup gives 'partial'.
 * The updated and unconfirmed counts distinguish confirmed writes from writes
 * whose outcome is unknown. The results array keeps the reason for each row.
 */
function summarizeMarketResults(results) {
  const updated = results.filter(result => result.status === 'updated').length;
  // A failed flush can leave the write outcome unknown even if Sheets received the price.
  const unconfirmed = results.filter(result => result.status === 'unconfirmed').length;
  let status = 'skipped';
  if (updated > 0) {
    const allCurrent = results.every(isConfirmedPriceOutcome);
    status = allCurrent ? 'updated' : 'partial';
  } else if (unconfirmed > 0) {
    status = 'unconfirmed';
  } else if (results.some(result => result.status === 'failed')) {
    status = 'failed';
  }
  return { status, updated, unconfirmed, results };
}

/**
 * Give a source error a reason code for the workflow report. Both HTTP failures
 * and invalid quotes use this format, for example 'source_http_429'.
 */
function marketDataError(reason) {
  const error = new Error(reason);
  error.marketDataReason = reason;
  return error;
}
