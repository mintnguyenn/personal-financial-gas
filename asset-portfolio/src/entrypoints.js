/**
 * Refresh Fund, Stock and Gold and return a report for each asset module.
 * This editor entry point can also be called by a time-driven trigger.
 */
function refreshPortfolioPrices() {
  return runPriceUpdates();
}

/** Refresh the DCDS NAV and return the outcome for Fund!F1. */
function updateFund() {
  return runPortfolioTask(getPriceTasks().fund);
}

/** Refresh the eligible closing price for each ticker in the Stock table. */
function updateStock() {
  return runPortfolioTask(getPriceTasks().stock);
}

/** Refresh the five Gold prices using the DOJI ring buyback quote. */
function updateGold() {
  return runPortfolioTask(getPriceTasks().gold);
}

/**
 * Refresh prices and append one History row when all prices are confirmed.
 * A time-driven trigger supplies an event. The editor calls this without one.
 * Return the History report, including the run type even if the refresh fails.
 */
function recordPortfolioSnapshot(event) {
  const runType = getSnapshotRunType(event);
  const task = {
    module: 'history', source: HISTORY_CONFIG.source.sheet, runType,
    /** Refresh and capture the row while the caller holds the spreadsheet lock. */
    run(spreadsheetId) {
      return refreshAndCaptureSnapshot(spreadsheetId, runType);
    },
  };
  return runPortfolioTask(task);
}

/**
 * List the enabled price workflows in refresh order. Manual and scheduled runs
 * use the same list. Each task also supplies its source for the execution log.
 */
function getPriceTasks() {
  return {
    fund: {
      module: 'fund', assetId: DCDS_UPDATE_CONFIG.assetId,
      source: DCDS_UPDATE_CONFIG.sourceUrl, run: refreshFundInSpreadsheet,
    },
    stock: { module: 'stock', source: STOCK_UPDATE_CONFIG.sourceUrl, run: refreshStockInSpreadsheet },
    gold: {
      module: 'gold', assetId: GOLD_UPDATE_CONFIG.assetId,
      source: GOLD_UPDATE_CONFIG.sourceUrl, run: runGoldUpdate,
    },
  };
}

/**
 * Run each price module once and return its report, keyed by module name.
 * A snapshot passes the spreadsheet ID for which it already holds the lock.
 * A standalone refresh lets each module acquire its own lock.
 */
function runPriceUpdates(lockedSpreadsheetId) {
  const reports = {};
  for (const task of Object.values(getPriceTasks())) {
    reports[task.module] = runPortfolioTask(task, lockedSpreadsheetId);
  }
  return reports;
}
