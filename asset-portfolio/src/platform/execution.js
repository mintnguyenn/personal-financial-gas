/**
 * Run a task and log its result with the module and source. A task supplies
 * run(spreadsheetId). A caller already holding the script lock can pass its
 * lockedSpreadsheetId to keep a multi-step operation within that same lock.
 */
function runPortfolioTask(task, lockedSpreadsheetId) {
  const { run, ...details } = task;
  let outcome;
  try {
    if (lockedSpreadsheetId === undefined) {
      outcome = runWithSpreadsheetLock(run);
    } else {
      outcome = runPortfolioWorkflow(run, lockedSpreadsheetId);
    }
  } catch {
    outcome = { status: 'failed', reason: 'setup_error' };
  }

  const report = { ...details, ...outcome };
  console.log(JSON.stringify(report));
  return report;
}

/**
 * Isolate unexpected module exceptions so other assets can still refresh.
 * Known validation, HTTP and write failures already carry their own reason.
 */
function runPortfolioWorkflow(workflow, spreadsheetId) {
  try {
    return workflow(spreadsheetId);
  } catch {
    return { status: 'failed', reason: 'workflow_error' };
  }
}

/**
 * Look up the destination in Script Properties and call workflow(spreadsheetId)
 * while holding the lock. Return a skip reason if the ID is missing or the
 * lock is busy. Writes are flushed by the Sheets writer before it returns.
 */
function runWithSpreadsheetLock(workflow) {
  const properties = PropertiesService.getScriptProperties();
  const spreadsheetId = properties.getProperty(PORTFOLIO_CONFIG.spreadsheetIdProperty)?.trim();
  if (!spreadsheetId) {
    return { status: 'skipped', reason: 'missing_spreadsheet_id' };
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(PORTFOLIO_CONFIG.lockTimeoutMs)) {
    return { status: 'skipped', reason: 'busy' };
  }
  let outcome;
  try {
    outcome = runPortfolioWorkflow(workflow, spreadsheetId);
  } finally {
    try {
      lock.releaseLock();
    } catch {
      // A cleanup error cannot undo a write that Sheets already confirmed.
      outcome = { ...outcome, warning: 'lock_release_error' };
    }
  }
  return outcome;
}
