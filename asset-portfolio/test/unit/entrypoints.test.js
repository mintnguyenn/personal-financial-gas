const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadAppsScript } = require('../support/load-apps-script');

test('a manual portfolio refresh runs Stock and Gold after a failed Fund report', () => {
  const context = loadAppsScript({
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'test-sheet' }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    console: { log() {} },
  });
  const calls = [];
  const fundReport = { module: 'fund', status: 'failed', reason: 'source_unreachable' };
  const stockReport = { module: 'stock', status: 'updated' };
  const goldReport = { module: 'gold', status: 'updated' };
  context.refreshFundInSpreadsheet = () => {
    calls.push('fund');
    return fundReport;
  };
  context.refreshStockInSpreadsheet = () => {
    calls.push('stock');
    return stockReport;
  };
  context.runGoldUpdate = () => {
    calls.push('gold');
    return goldReport;
  };

  const report = context.refreshPortfolioPrices();
  assert.deepEqual(calls, ['fund', 'stock', 'gold']);
  assert.equal(report.fund.reason, fundReport.reason);
  assert.equal(report.stock.status, stockReport.status);
  assert.equal(report.gold.status, goldReport.status);
});
