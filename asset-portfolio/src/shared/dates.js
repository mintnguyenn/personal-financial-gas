/**
 * Convert a YYYY-MM-DD string to milliseconds at midnight UTC. Fund and Stock
 * subtract two such values to measure the age of a quote in calendar days.
 * Return NaN for malformed or impossible dates such as '2026-02-30'.
 */
function parseIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const millis = Date.parse(`${value}T00:00:00Z`);
  // JavaScript can roll an impossible day into the next month. Check the date after parsing.
  if (!Number.isFinite(millis) || new Date(millis).toISOString().slice(0, 10) !== value) return NaN;
  return millis;
}
