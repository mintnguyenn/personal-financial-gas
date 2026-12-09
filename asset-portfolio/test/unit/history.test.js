const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadAppsScript } = require('../support/load-apps-script');

const headers = ['Date', 'Savings', 'Gold', 'Fund', 'Crypto', 'Stock', 'MRVL', 'Foreign Cash', 'Total'];
const headerRangesByWidth = { 9: 'A1:I1', 10: 'A1:J1', 11: 'A1:K1' };
const exampleTable = [
  ['Asset', 'Value'], ['Savings', 0], ['Gold', 20], ['Fund', 30], ['Crypto', 40],
  ['Stock', 50], ['MRVL', 60], ['Foreign Cash', 70], ['TOTAL', 901],
];

function makeWorkbook(options = {}) {
  const writes = [];
  const log = [];
  const events = [];
  const headerChanges = [];
  const headerReads = [];
  let locked = false;
  let capacity = options.capacity ?? 1000;
  let columnCount = options.columnCount ?? 11;
  let runHeaders = options.runHeaders ?? (columnCount < 11 ? ['', ''] : ['Time', 'Run type']);
  const existingRows = options.existingRows ?? 0;
  const table = structuredClone(exampleTable);
  const history = {
    getName: () => 'History',
    getLastRow: () => 1 + existingRows + writes.length,
    getLastColumn() {
      if (options.lastUsedColumn !== undefined) return options.lastUsedColumn;
      if (runHeaders[1]) return 11;
      if (runHeaders[0]) return 10;
      return 9;
    },
    getMaxColumns: () => columnCount,
    insertColumnsAfter(column, count) {
      assert.ok(locked);
      assert.equal(column, columnCount);
      columnCount += count;
      headerChanges.push(['insert', column, count]);
    },
    getMaxRows: () => capacity,
    insertRowsAfter(row, count) {
      assert.equal(row, capacity);
      capacity += count;
    },
    getRange(row, column, height, width) {
      if (row === 'A1:I1') {
        return {
          getColumn: () => 1, getNumColumns: () => 9, getLastColumn: () => 9, getRow: () => 1,
          offset(rowOffset, columnOffset, rows, columns) {
            assert.deepEqual([rowOffset, columnOffset, rows], [0, 0, 1]);
            assert.ok(columns <= columnCount);
            return { getA1Notation: () => headerRangesByWidth[columns] };
          },
        };
      }
      assert.ok(column + width - 1 <= columnCount);
      if (row === 1) {
        assert.deepEqual([column, height, width], [10, 1, 2]);
        return {
          getA1Notation: () => 'J1:K1',
          canEdit: () => !options.headerProtected, isPartOfMerge: () => Boolean(options.headerMerged),
          isBlank: () => runHeaders.every(label => label === ''),
          setValues(batch) {
            assert.ok(locked);
            runHeaders = Array.from(batch[0]);
            headerChanges.push(runHeaders);
          },
        };
      }
      assert.deepEqual([column, height, width], [1, 1, 11]);
      assert.ok(row <= capacity);
      return {
        getA1Notation: () => `A${row}:K${row}`,
        canEdit: () => !options.protected,
        isPartOfMerge: () => Boolean(options.merged),
        isBlank: () => !options.occupied,
        setValues(batch) {
          assert.ok(locked);
          assert.equal(row, existingRows + writes.length + 2);
          assert.equal(batch.length, 1);
          writes.push(Array.from(batch[0]));
        },
      };
    },
  };
  const overview = {
    getRange(address) {
      assert.equal(address, 'A9:B17');
      events.push('overview');
      return { getValues: () => table };
    },
  };
  const sheets = { Overview: overview, History: history };
  const context = loadAppsScript({
    Date: class extends Date { constructor() { super('2026-12-05T17:05:09Z'); } },
    Utilities: {
      formatDate(date, zone, pattern) {
        assert.equal(zone, 'Asia/Ho_Chi_Minh');
        assert.equal(pattern, 'yyyy-MM-dd HH:mm:ss');
        return new Intl.DateTimeFormat('sv-SE', {
          timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
          hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
        }).format(date);
      },
      parseDate(day, zone, pattern) {
        assert.equal(zone, 'Asia/Saigon');
        assert.equal(pattern, 'yyyy-MM-dd');
        return new Date(day + 'T00:00:00+07:00');
      },
    },
    SpreadsheetApp: {
      openById(id) {
        assert.ok(locked);
        assert.equal(id, 'test-sheet');
        return { getSheetByName: name => sheets[name], getSpreadsheetTimeZone: () => 'Asia/Saigon' };
      },
      flush() {
        assert.ok(locked);
        events.push('flush');
        if (options.onFlush) options.onFlush(table);
        if (options.flushError && writes.length) throw new Error('Flush failed');
      },
    },
    Sheets: { Spreadsheets: { get(id, request) {
      assert.equal(id, 'test-sheet');
      let cells;
      const headerWidth = Object.keys(headerRangesByWidth).find(width => {
        return request.ranges[0] === "'History'!" + headerRangesByWidth[width];
      });
      if (headerWidth) {
        assert.ok(request.fields.includes('formattedValue,effectiveValue'));
        const width = Number(headerWidth);
        headerReads.push(width);
        const labels = (options.headers ?? headers).slice();
        while (labels.length < headers.length) labels.push('');
        cells = [...labels, ...runHeaders].slice(0, width).map(label => ({
          formattedValue: label, effectiveValue: { stringValue: label },
        }));
        Object.assign(cells, options.headerOverrides);
      } else if (request.ranges[0] === "'History'!J1:K1") {
        cells = options.headerCells ?? [];
      } else {
        const row = existingRows + writes.length + 2;
        assert.equal(request.ranges[0], `'History'!A${row}:K${row}`);
        cells = options.cells ?? [];
      }
      return { sheets: [{ properties: { title: 'History' }, data: [{ rowData: [{ values: cells }] }] }] };
    } } },
    PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'test-sheet' }) },
    LockService: { getScriptLock: () => ({
      tryLock() {
        assert.equal(locked, false, 'snapshot tried to acquire its own lock again');
        events.push('lock');
        if (options.lockError) throw new Error('Lock service unavailable');
        locked = !options.busy;
        return locked;
      },
      releaseLock() {
        assert.ok(locked);
        locked = false;
        events.push('release');
        if (options.releaseError) throw new Error('Release failed');
      },
    }) },
    console: { log: message => log.push(JSON.parse(message)) },
  });
  function refresh(module, spreadsheetId) {
    assert.ok(locked);
    assert.equal(spreadsheetId, 'test-sheet');
    events.push(module);
    if (module === options.throwIn) throw new Error('Price provider failed');
    return options.reports?.[module] ?? { status: 'updated' };
  }
  context.refreshFundInSpreadsheet = id => refresh('fund', id);
  context.refreshStockInSpreadsheet = id => refresh('stock', id);
  context.runGoldUpdate = id => refresh('gold', id);
  return {
    record: context.recordPortfolioSnapshot, table, writes, headerChanges, headerReads,
    log, events, sheets, isLocked: () => locked,
  };
}

test('each call appends a Vietnam date and fixed Overview values, including zero and the supplied total', () => {
  const book = makeWorkbook({ capacity: 2 });
  assert.equal(book.record().status, 'recorded');
  book.table[2][1] = 21;
  assert.equal(book.record().target, 'History!A3:K3');
  assert.equal(book.writes.length, 2);
  assert.deepEqual(book.headerReads, [11, 11], 'read A:K once per snapshot');
  const [date] = book.writes[0];
  const balances = book.writes[0].slice(1, 9);
  assert.equal(date.toISOString(), '2026-12-05T17:00:00.000Z');
  assert.deepEqual(balances, [0, 20, 30, 40, 50, 60, 70, 901]);
  assert.deepEqual(book.writes[0].slice(9), ['00:05:09', 'Manual']);
  assert.equal(book.writes[1][2], 21);
  assert.deepEqual(book.log.find(report => report.module === 'history'), {
    module: 'history', source: 'Overview', runType: 'Manual', date: '2026-12-06',
    time: '00:05:09', target: 'History!A2:K2', status: 'recorded',
  });
  assert.equal(book.isLocked(), false);
});

test('a triggered snapshot refreshes once, flushes, then reads the recalculated total under one lock', () => {
  const current = { status: 'skipped', reason: 'already_current' };
  const book = makeWorkbook({
    reports: {
      fund: current,
      stock: { status: 'skipped', results: [current, current] },
      gold: { status: 'updated', results: [current, { status: 'updated' }] },
    },
    onFlush(table) { table[8][1] = 999; },
  });
  const report = book.record({ triggerUid: 'test-trigger', hour: 0 });
  assert.equal(report.status, 'recorded');
  assert.deepEqual(book.events, ['lock', 'fund', 'stock', 'gold', 'flush', 'overview', 'flush', 'release']);
  assert.deepEqual(book.log.map(row => row.module), ['fund', 'stock', 'gold', 'history']);
  assert.equal(book.writes[0][8], 999);
  assert.deepEqual(book.writes[0].slice(9), ['00:05:09', 'Time-driven']);
  assert.equal(report.runType, 'Time-driven');
});

test('extend a nine-column History once and append after the existing snapshots', () => {
  const book = makeWorkbook({ columnCount: 9, existingRows: 2 });
  assert.equal(book.record().target, 'History!A4:K4');
  assert.equal(book.record().target, 'History!A5:K5');
  assert.deepEqual(book.headerChanges, [['insert', 9, 2], ['Time', 'Run type']]);
  assert.deepEqual(book.headerReads, [9, 11]);
});

test('validate the base History header before extending an incomplete grid', () => {
  const book = makeWorkbook({ headers: headers.slice(0, -1), columnCount: 9 });
  assert.equal(book.record().reason, 'unexpected_history_header');
  assert.deepEqual(book.headerReads, [9]);
  assert.deepEqual(book.headerChanges, []);
});

test('History checks visible base labels and the underlying text of run labels', () => {
  const hiddenDate = makeWorkbook({ headerOverrides: {
    0: { formattedValue: 'Unexpected', effectiveValue: { stringValue: 'Date' } },
  } });
  assert.equal(hiddenDate.record().reason, 'unexpected_history_header');
  const formattedRunLabel = makeWorkbook({ headerOverrides: {
    9: { formattedValue: 'Time', effectiveValue: { numberValue: 1 } },
  } });
  assert.equal(formattedRunLabel.record().reason, 'unexpected_history_run_columns');
});

test('skip conflicting run headers, occupied columns and ineligible header cells', () => {
  const cases = [
    { runHeaders: ['Other', ''] }, { runHeaders: ['', ''], lastUsedColumn: 11 },
    { runHeaders: ['', ''], headerProtected: true }, { runHeaders: ['', ''], headerMerged: true },
    { runHeaders: ['', ''], headerCells: [{ effectiveValue: { stringValue: '' } }] },
  ];
  for (const options of cases) {
    const book = makeWorkbook(options);
    assert.equal(book.record().reason, 'unexpected_history_run_columns');
    assert.deepEqual(book.writes, []);
    assert.deepEqual(book.headerChanges, []);
  }
});

test('keep a non-clock event distinguishable from a scheduled or manual run', () => {
  const book = makeWorkbook();
  assert.equal(book.record({ triggerUid: 'edit-trigger', range: {} }).runType, 'Trigger');
  assert.equal(book.writes[0][10], 'Trigger');
});

test('incomplete price updates log their module, finish the other updates and skip History', () => {
  const current = { status: 'skipped', reason: 'already_current' };
  const cases = [
    [{ reports: { gold: { status: 'failed', reason: 'invalid_gold_timestamp' } } }, ['gold']],
    [{ reports: { fund: { status: 'skipped', reason: 'stale_nav' }, gold: { status: 'unconfirmed' } } }, ['fund', 'gold']],
    [{ reports: { stock: { status: 'partial' } } }, ['stock']],
    [{ reports: { stock: { status: 'skipped', results: [current, { status: 'skipped', reason: 'stale_stock_close' }] } } }, ['stock']],
    [{ reports: { stock: { status: 'skipped', reason: 'no_stock_tickers' } } }, ['stock']],
    [{ reports: { stock: { status: 'updated', results: [{ status: 'updated' }, { status: 'unconfirmed' }] } } }, ['stock']],
    [{ reports: { gold: { status: 'updated', results: [] } } }, ['gold']],
    [{ throwIn: 'fund' }, ['fund']],
  ];
  for (const [options, expectedModules] of cases) {
    const book = makeWorkbook({ columnCount: 9, ...options });
    const report = book.record({ triggerUid: 'timer', hour: 23 });
    assert.equal(report.status, 'skipped');
    assert.equal(report.reason, 'price_refresh_incomplete');
    assert.deepEqual(Array.from(report.incompleteModules), expectedModules);
    assert.deepEqual(book.events, ['lock', 'fund', 'stock', 'gold', 'release']);
    assert.equal(book.writes.length, 0);
    assert.deepEqual(book.headerChanges, []);
  }
  const busy = makeWorkbook({ busy: true });
  assert.equal(busy.record({ triggerUid: 'timer', hour: 23 }).reason, 'busy');
  assert.equal(busy.log[0].runType, 'Time-driven');
  assert.deepEqual(busy.events, ['lock']);
});

test('skip the whole snapshot on an unexpected schema, blank balance or formula error', () => {
  const cases = [
    [0, 1, 'Value (USD)', 'unexpected_overview_header'],
    [2, 0, 'Old label', 'unexpected_overview_label'],
    [3, 1, '', 'invalid_overview_value'],
    [8, 1, '#REF!', 'invalid_overview_value'],
  ];
  for (const [row, column, value, reason] of cases) {
    const book = makeWorkbook();
    book.table[row][column] = value;
    assert.equal(book.record().reason, reason);
    assert.equal(book.writes.length, 0);
  }
  const book = makeWorkbook();
  delete book.sheets.History;
  assert.equal(book.record().reason, 'missing_snapshot_sheet');
  assert.equal(book.writes.length, 0);
});

test('require the History header, a writable empty row and the shared lock', () => {
  const cases = [
    [{ headers: headers.slice(0, -1) }, 'unexpected_history_header'],
    [{ busy: true }, 'busy'],
    [{ protected: true }, 'history_row_not_editable'],
    [{ merged: true }, 'history_row_not_editable'],
    [{ occupied: true }, 'history_row_occupied'],
    [{ cells: [{ userEnteredValue: { formulaValue: '=""' } }] }, 'history_row_occupied'],
    [{ cells: [{}, {}, { effectiveValue: { stringValue: '' } }] }, 'history_row_occupied'],
  ];
  for (const [options, reason] of cases) {
    const book = makeWorkbook(options);
    assert.equal(book.record().reason, reason);
    assert.equal(book.writes.length, 0);
    assert.equal(book.isLocked(), false);
  }
});

test('an uncertain flush reports the range and releases the lock without appending again', () => {
  const book = makeWorkbook({ flushError: true });
  const result = book.record();
  assert.equal(result.status, 'unconfirmed');
  assert.equal(result.target, 'History!A2:K2');
  assert.equal(book.writes.length, 1);
  assert.equal(book.isLocked(), false);
});

test('scheduled failures distinguish acquiring the lock from running a workflow', () => {
  const event = { triggerUid: 'timer', hour: 23 };
  const setup = makeWorkbook({ lockError: true });
  assert.equal(setup.record(event).reason, 'setup_error');
  assert.deepEqual(setup.events, ['lock']);

  const source = makeWorkbook({ throwIn: 'fund' });
  assert.equal(source.record(event).reason, 'price_refresh_incomplete');
  assert.equal(source.log.find(report => report.module === 'fund').reason, 'workflow_error');
  assert.deepEqual(source.events, ['lock', 'fund', 'stock', 'gold', 'release']);

  const history = makeWorkbook();
  history.sheets.Overview.getRange = () => { throw new Error('Read failed'); };
  assert.equal(history.record(event).reason, 'workflow_error');
  assert.equal(history.isLocked(), false);
  assert.equal(history.writes.length, 0);
});

test('a lock release warning preserves the actual snapshot write result', () => {
  for (const flushError of [false, true]) {
    const book = makeWorkbook({ releaseError: true, flushError });
    const report = book.record({ triggerUid: 'timer', hour: 23 });
    assert.equal(report.status, flushError ? 'unconfirmed' : 'recorded');
    assert.equal(report.warning, 'lock_release_error');
    assert.equal(report.target, 'History!A2:K2');
    assert.equal(book.writes.length, 1);
  }
});
