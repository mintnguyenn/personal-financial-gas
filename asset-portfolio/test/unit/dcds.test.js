const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInContext } = require('node:vm');
const { loadAppsScript } = require('../support/load-apps-script');

const fixture = readFileSync(join(__dirname, '../fixtures/dragon-capital-nav.html'), 'utf8');

test('extracts DCDS NAV and valuation date from the current prices table', () => {
  const context = loadAppsScript();
  const config = runInContext('DCDS_UPDATE_CONFIG', context);
  const quote = context.parseDragonCapitalDcdsQuote(fixture, config.sourceUrl);
  assert.deepEqual({ ...quote }, {
    assetId: 'DCDS', price: 87646.68, currency: 'VND', unit: 'FUND_UNIT',
    effectiveAt: '2026-12-02', source: config.sourceUrl,
  });
});

test('rejects missing, duplicate and malformed DCDS rows', () => {
  const context = loadAppsScript();
  const config = runInContext('DCDS_UPDATE_CONFIG', context);
  const parse = html => context.parseDragonCapitalDcdsQuote(html, config.sourceUrl);
  assert.throws(() => parse(fixture.replace('>DCDS<', '>DCDSX<')), /missing_dcds_row/);
  assert.throws(() => parse(fixture + fixture), /ambiguous_dcds_row/);
  assert.throws(() => parse(fixture.replace('87.646,68', '87,646.68')), /invalid_dcds_row/);
  assert.throws(() => parse(fixture.replace('&#8363;', 'USD')), /invalid_dcds_row/);
});

test('accepts a reporting delay and rejects stale, future and impossible dates', () => {
  const context = loadAppsScript();
  const config = runInContext('DCDS_UPDATE_CONFIG', context);
  const quote = context.parseDragonCapitalDcdsQuote(fixture, config.sourceUrl);
  assert.equal(context.validateDcdsNav(quote, config, '2026-12-03'), null);
  assert.equal(context.validateDcdsNav(quote, config, '2026-12-06'), null);
  assert.equal(context.validateDcdsNav(quote, config, '2026-12-07'), 'stale_nav');
  assert.equal(context.validateDcdsNav(quote, config, '2026-12-01'), 'future_nav');
  assert.equal(context.validateDcdsNav({ ...quote, effectiveAt: '2026-11-31' }, config, '2026-12-03'), 'invalid_nav_date');
});

function simulateUpdate({ properties = 'test-sheet', canLock = true, header = 'FUND',
  html = fixture, cell = { userEnteredValue: { numberValue: 88105.57 } }, flushFails = false,
  canEdit = true, mergedAtColumn = null, isBlank = false } = {}) {
  const events = [];
  const priceRange = {
    canEdit: () => canEdit,
    isBlank: () => isBlank,
    getRow: () => 1,
    getColumn: () => 6,
    getMergedRanges: () => mergedAtColumn === null ? [] : [{
      getRow: () => 1,
      getColumn: () => mergedAtColumn,
    }],
    setValue: value => events.push(['setValue', value]),
  };
  const context = loadAppsScript({
    PropertiesService: { getScriptProperties: () => ({
      getProperty(name) {
        assert.equal(name, 'PORTFOLIO_SPREADSHEET_ID');
        return properties;
      },
    }) },
    LockService: { getScriptLock: () => ({
      tryLock: () => canLock,
      releaseLock: () => events.push('release'),
    }) },
    UrlFetchApp: { fetch: () => ({ getResponseCode: () => 200, getContentText: () => html }) },
    Utilities: { formatDate: (now, timeZone) => {
      assert.equal(timeZone, 'Asia/Ho_Chi_Minh');
      return '2026-12-03';
    } },
    SpreadsheetApp: {
      openById(id) {
        assert.equal(id, 'test-sheet');
        return { getSheetByName(name) {
          assert.equal(name, 'Fund');
          return { getRange(address) {
            if (address === 'A1') return { getDisplayValue: () => header };
            assert.equal(address, 'F1');
            return priceRange;
          } };
        } };
      },
      flush() {
        events.push('flush');
        if (flushFails) throw new Error('Flush failed');
      },
    },
    Sheets: { Spreadsheets: { get(id, options) {
      assert.equal(id, 'test-sheet');
      assert.equal(options.ranges[0], "'Fund'!F1");
      assert.equal(options.fields, 'sheets(properties(title),data(rowData(values(userEnteredValue,effectiveValue))))');
      return { sheets: [{ properties: { title: 'Fund' }, data: [{ rowData: [{ values: [cell] }] }] }] };
    } } },
    console: { log: value => events.push(JSON.parse(value).status) },
  });
  return { result: context.updateFund(), events };
}

test('updateFund writes only Fund F1 and flushes before releasing the lock', () => {
  const { result, events } = simulateUpdate();
  assert.equal(result.target, 'Fund!F1');
  assert.equal(result.effectiveAt, '2026-12-02');
  assert.deepEqual(events, [['setValue', 87646.68], 'flush', 'release', 'updated']);
});

test('updateFund initializes an empty Fund F1 with a validated NAV', () => {
  const { result, events } = simulateUpdate({ cell: {}, isBlank: true });
  assert.equal(result.target, 'Fund!F1');
  assert.equal(result.status, 'updated');
  assert.deepEqual(events, [['setValue', 87646.68], 'flush', 'release', 'updated']);
});

test('updateFund writes an editable merge anchor and skips non-anchor or protected cells', () => {
  const anchor = simulateUpdate({ mergedAtColumn: 6 });
  assert.equal(anchor.result.status, 'updated');
  assert.deepEqual(anchor.events, [['setValue', 87646.68], 'flush', 'release', 'updated']);

  const interior = simulateUpdate({ mergedAtColumn: 5 });
  assert.equal(interior.result.reason, 'target_not_merge_anchor');
  assert.deepEqual(interior.events, ['release', 'skipped']);

  const protectedCell = simulateUpdate({ canEdit: false, mergedAtColumn: 6 });
  assert.equal(protectedCell.result.reason, 'target_permission_denied');
  assert.deepEqual(protectedCell.events, ['release', 'skipped']);
});

test('updateFund skips an unexpected header, a formula, a spill result and an unchanged price', () => {
  const cases = [
    [{ header: 'TRANSACTIONS' }, 'unexpected_fund_header'],
    [{ cell: { userEnteredValue: { formulaValue: '=A1' } } }, 'target_not_numeric_input'],
    [{ cell: { effectiveValue: { numberValue: 123 } } }, 'target_not_numeric_input'],
    [{ cell: { effectiveValue: { stringValue: '' } }, isBlank: true }, 'target_not_numeric_input'],
    [{ cell: { userEnteredValue: { stringValue: '87646.68' } } }, 'target_not_numeric_input'],
    // If Sheets services disagree about emptiness, preserve the cell.
    [{ cell: {} }, 'target_not_numeric_input'],
    [{ cell: { userEnteredValue: { numberValue: 87646.68 } } }, 'already_current'],
  ];
  for (const [input, reason] of cases) {
    const { result, events } = simulateUpdate(input);
    assert.equal(result.reason, reason);
    assert.deepEqual(events, ['release', 'skipped']);
  }
});

test('updateFund skips missing configuration and when the script lock is busy', () => {
  const missing = simulateUpdate({ properties: null });
  const busy = simulateUpdate({ canLock: false });
  assert.equal(missing.result.reason, 'missing_spreadsheet_id');
  assert.equal(busy.result.reason, 'busy');
  assert.deepEqual(missing.events, ['skipped']);
  assert.deepEqual(busy.events, ['skipped']);
});

test('invalid source data leaves the cell untouched and releases the lock', () => {
  const { result, events } = simulateUpdate({ html: '<html>Temporarily unavailable</html>' });
  assert.equal(result.reason, 'missing_dcds_row');
  assert.deepEqual(events, ['release', 'failed']);
});

test('a flush error is reported as an unconfirmed write without retrying it', () => {
  const { result, events } = simulateUpdate({ flushFails: true });
  assert.equal(result.reason, 'sheet_write_error');
  assert.deepEqual(events, [['setValue', 87646.68], 'flush', 'release', 'unconfirmed']);
});
