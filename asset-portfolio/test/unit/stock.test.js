const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadAppsScript } = require('../support/load-apps-script');

const closeRows = {
  VCB: [stockRow('VCB', '03/12/2026', 49.2), stockRow('VCB', '02/12/2026', 49.5)],
  VNM: [stockRow('VNM', '03/12/2026', 55.2), stockRow('VNM', '02/12/2026', 54.3)],
  FPT: [stockRow('FPT', '03/12/2026', 45.6)],
};

function stockRow(ticker, date, close) {
  return { Symbol: ticker, Ngay: date, GiaDongCua: close, GiaDieuChinh: close - 1 };
}

function response(rows) {
  return { Success: true, Data: { Data: rows } };
}

test('CafeF uses the raw close for the latest completed session and scales to VND', () => {
  const context = loadAppsScript();
  const payload = response([...closeRows.VCB].reverse());
  const parse = session => context.parseCafeFStockQuote(payload, 'VCB', 'CafeF', session);
  assert.equal(parse({ today: '2026-12-03', includeToday: false }).price, 49500);
  assert.deepEqual({ ...parse({ today: '2026-12-03', includeToday: true }) }, {
    assetId: 'VCB', price: 49200, currency: 'VND', unit: 'SHARE', effectiveAt: '2026-12-03', source: 'CafeF',
  });
  assert.equal(parse({ today: '2026-12-06', includeToday: false }).effectiveAt, '2026-12-03');
});

test('an older duplicate is superseded by a later unique close regardless of row order', () => {
  const context = loadAppsScript();
  const [latest, older] = closeRows.VCB;
  const session = { today: '2026-12-04', includeToday: true };
  for (const rows of [[older, older, latest], [latest, older, older], [older, latest, older]]) {
    const quote = context.parseCafeFStockQuote(response(rows), 'VCB', 'CafeF', session);
    assert.equal(quote.effectiveAt, '2026-12-03');
    assert.equal(quote.price, 49200);
  }
});

test('CafeF rejects the wrong ticker, future dates, duplicate dates and invalid closing prices', () => {
  const context = loadAppsScript();
  const parse = rows => context.parseCafeFStockQuote(response(rows), 'VCB', 'CafeF', {
    today: '2026-12-03', includeToday: true,
  });
  assert.throws(() => parse(closeRows.VNM), /unexpected_stock_symbol/);
  assert.throws(() => parse([stockRow('VCB', '04/12/2026', 49.4)]), /invalid_stock_session_date/);
  assert.throws(() => parse([closeRows.VCB[0], closeRows.VCB[0]]), /duplicate_stock_session/);
  assert.throws(() => parse([stockRow('VCB', '03/12/2026', 0), closeRows.VCB[1]]), /invalid_stock_close/);
  assert.throws(() => parse([]), /missing_stock_history/);
});

function simulateStock({ tickers = ['VCB', 'VNM'], header = ['Ticker', 'Price'], cells = {},
  quotes = closeRows, tickerAfterFetch = {}, headerAfterFetch, lastSheetRow = 9 + tickers.length,
  localDateTime = '2026-12-03 16:00', flushFailsAt = [] } = {}) {
  const events = [];
  const displayReads = [];
  const currentTickers = tickers.slice();
  let currentHeader = header;
  let pendingAddress;
  const sheet = {
    getLastRow: () => lastSheetRow,
    getRange(address) {
      const range = /^K(\d+):([KL])(\d+)$/.exec(address);
      if (range) {
        return { getDisplayValues() {
          displayReads.push(address);
          const rows = [];
          for (let row = Number(range[1]); row <= Number(range[3]); row++) {
            const ticker = currentTickers[row - 10] ?? '';
            if (row === 9) rows.push(currentHeader);
            else if (range[2] === 'K') rows.push([ticker]);
            else rows.push([ticker, '']);
          }
          return rows;
        } };
      }
      assert.match(address, /^L\d+$/);
      return {
        canEdit: () => true,
        getMergedRanges: () => [],
        isBlank: () => !cells[address],
        setValue(value) {
          pendingAddress = address;
          events.push(['write', address, value]);
        },
      };
    },
  };
  const context = loadAppsScript({
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'stock-test-sheet' }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => events.push(['release']) }) },
    Utilities: { formatDate: () => localDateTime },
    UrlFetchApp: { fetch(url) {
      const ticker = new URL(url).searchParams.get('Symbol');
      events.push(['fetch', ticker]);
      if (headerAfterFetch) currentHeader = headerAfterFetch;
      for (const [address, value] of Object.entries(tickerAfterFetch)) {
        currentTickers[Number(address.slice(1)) - 10] = value;
      }
      return { getResponseCode: () => 200, getContentText: () => JSON.stringify(response(quotes[ticker] ?? [])) };
    } },
    SpreadsheetApp: {
      openById: () => ({ getSheetByName: name => name === 'Stock' ? sheet : null }),
      flush() {
        events.push(['flush']);
        if (flushFailsAt.includes(pendingAddress)) throw new Error('Flush failed');
      },
    },
    Sheets: { Spreadsheets: { get(id, { ranges }) {
      assert.equal(id, 'stock-test-sheet');
      const address = ranges[0].split('!')[1];
      const gridSheet = { properties: { title: 'Stock' } };
      if (cells[address]) gridSheet.data = [{ rowData: [{ values: [cells[address]] }] }];
      return { sheets: [gridSheet] };
    } } },
    console: { log: value => events.push(['log', JSON.parse(value).status]) },
  });
  const report = context.updateStock();
  return { report, events, displayReads, writes: events.filter(([kind]) => kind === 'write') };
}

test('updateStock reads normalized tickers, including a new ticker with a blank price', () => {
  const result = simulateStock({ tickers: [' vcb ', 'VNM', 'FPT', '', 'ABC'], cells: {
    L10: { userEnteredValue: { numberValue: 49500 } },
    L11: { userEnteredValue: { numberValue: 54300 } },
  } });
  assert.equal(result.report.status, 'updated');
  assert.deepEqual(result.writes, [['write', 'L10', 49200], ['write', 'L11', 55200], ['write', 'L12', 45600]]);
  assert.deepEqual(result.events.slice(-3), [['flush'], ['release'], ['log', 'updated']]);
});

test('updateStock selects the previous close when run before the cutoff', () => {
  const result = simulateStock({ localDateTime: '2026-12-03 15:14' });
  assert.deepEqual(result.writes, [['write', 'L10', 49500], ['write', 'L11', 54300]]);
});

test('updateStock skips the cleared ticker and all rows below the new end of the table', () => {
  const result = simulateStock({ tickers: ['VCB', 'VNM', 'FPT'], tickerAfterFetch: { K11: '  ' } });
  assert.deepEqual(result.writes, [['write', 'L10', 49200]]);
  assert.deepEqual(Array.from(result.report.results, row => row.reason), [
    undefined, 'stock_table_ended', 'stock_table_ended',
  ]);
});

test('Stock stops its initial scan at the first blank and rechecks each target in one table read', () => {
  const result = simulateStock({ lastSheetRow: 50000 });
  assert.equal(result.report.updated, 2);
  assert.deepEqual(result.displayReads, ['K9:L108', 'K9:L10', 'K9:L11']);
});

test('Stock checks the header even when the price table has no data rows', () => {
  const headerOnly = simulateStock({ tickers: [] });
  assert.equal(headerOnly.report.reason, 'no_stock_tickers');
  assert.deepEqual(headerOnly.displayReads, ['K9:L9']);

  const emptySheet = simulateStock({ tickers: [], header: ['', ''], lastSheetRow: 0 });
  assert.equal(emptySheet.report.reason, 'unexpected_stock_header');
  assert.deepEqual(emptySheet.displayReads, ['K9:L9']);
});

test('ticker discovery continues across blocks and detects duplicates across the boundary', () => {
  const tickers = [...Array(99).fill('VCB'), 'FPT', ' vcb ', '', 'VNM'];
  const result = simulateStock({ tickers });
  assert.deepEqual(result.displayReads, ['K9:L108', 'K109:K112', 'K9:L109']);
  assert.deepEqual(result.writes, [['write', 'L109', 45600]]);
  assert.equal(result.report.results.length, 101);
  assert.equal(result.report.results[100].reason, 'duplicate_stock_ticker');
});

test('a header edited during a stock lookup blocks the pending write', () => {
  const result = simulateStock({ tickers: ['VCB'], headerAfterFetch: ['Ticker', 'Quantity'] });
  assert.equal(result.report.results[0].reason, 'unexpected_stock_header');
  assert.deepEqual(result.writes, []);
});

test('updateStock accepts a ten-day holiday gap and skips older closes per ticker', () => {
  const result = simulateStock({ localDateTime: '2026-12-14 09:00', quotes: {
    VCB: [stockRow('VCB', '04/12/2026', 49.2)],
    VNM: [stockRow('VNM', '03/12/2026', 55.2)],
  } });
  assert.deepEqual(result.writes, [['write', 'L10', 49200]]);
  assert.equal(result.report.status, 'partial');
  assert.equal(result.report.results[1].effectiveAt, '2026-12-03');
  assert.equal(result.report.results[1].reason, 'stale_stock_close');
});

test('updateStock reports unconfirmed writes for both single and mixed outcomes', () => {
  const single = simulateStock({ tickers: ['VCB'], flushFailsAt: ['L10'] });
  assert.equal(single.report.status, 'unconfirmed');
  assert.equal(single.report.unconfirmed, 1);
  assert.equal(single.report.updated, 0);
  assert.equal(single.report.results[0].status, 'unconfirmed');
  assert.equal(single.writes.length, 1);

  const mixed = simulateStock({ flushFailsAt: ['L10'] });
  assert.equal(mixed.report.status, 'partial');
  assert.equal(mixed.report.updated, 1);
  assert.equal(mixed.report.unconfirmed, 1);
});

test('updateStock continues after errors and protects formulas, spill output and changed tickers', () => {
  const result = simulateStock({
    tickers: ['XYZ', 'VCB', 'VNM', 'FPT', 'AAA'],
    quotes: { ...closeRows, AAA: [stockRow('AAA', '03/12/2026', 7.1)] },
    cells: { L11: { userEnteredValue: { formulaValue: '=1000' } }, L12: { effectiveValue: { stringValue: '' } } },
    tickerAfterFetch: { K13: 'HPG' },
  });
  assert.equal(result.report.status, 'partial');
  assert.deepEqual(Array.from(result.report.results, row => row.reason), [
    'missing_stock_history', 'target_not_numeric_input', 'target_not_numeric_input', 'stock_ticker_changed', undefined,
  ]);
  assert.deepEqual(result.writes, [['write', 'L14', 7100]]);
});

test('updateStock avoids writes and requests for mismatched headers, duplicates and invalid tickers', () => {
  const mismatch = simulateStock({ header: ['Code', 'Price'] });
  assert.equal(mismatch.report.reason, 'unexpected_stock_header');
  assert.deepEqual(mismatch.events, [['release'], ['log', 'skipped']]);

  const duplicate = simulateStock({ tickers: ['VCB', ' vcb ', 'NOT-A-TICKER'] });
  assert.deepEqual(Array.from(duplicate.report.results, row => row.reason), [
    'duplicate_stock_ticker', 'duplicate_stock_ticker', 'invalid_stock_ticker',
  ]);
  assert.deepEqual(duplicate.events, [['release'], ['log', 'skipped']]);
});

test('an unconfirmed price keeps the batch partial even with an already-current reason', () => {
  const context = loadAppsScript();
  const rows = [
    { status: 'updated' },
    { status: 'unconfirmed', reason: 'already_current' },
  ];
  const report = context.summarizeMarketResults(rows);
  assert.equal(report.status, 'partial');
  assert.equal(report.updated, 1);
  assert.equal(report.unconfirmed, 1);
});
