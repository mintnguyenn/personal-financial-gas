const assert = require('node:assert/strict');
const { test } = require('node:test');
const { runInContext } = require('node:vm');
const { createCipheriv } = require('node:crypto');
const { loadAppsScript } = require('../support/load-apps-script');

const source = 'https://banggia.doji.vn/gold-price';
const product = 'NHẪN TRÒN 9999 HƯNG THỊNH VƯỢNG';
const api = 'https://banggia.doji.vn/api/TablePrice/GetTablePrice';
const fixtureKey = '12'.repeat(32);
const ring = {
  type: 'G', isActive: true, materialName: product, priceDojiBuyIn: 13050,
  priceDojiSellOut: 13550, updateDate: '2026-12-04T04:59:00.1234567Z',
};

function apiBody(rows = [ring]) {
  const iv = Buffer.alloc(16, 7);
  const cipher = createCipheriv('aes-256-cbc', Buffer.from(fixtureKey, 'hex'), iv);
  const bytes = Buffer.concat([iv, cipher.update(JSON.stringify(rows), 'utf8'), cipher.final()]);
  return JSON.stringify({ status: true, data: bytes.toString('base64') });
}

test('setup saves the decoder property only after a real decode and validation', () => {
  const settings = new Map();
  const logs = [];
  let payload = apiBody();
  const bundle = '_k=' + JSON.stringify(fixtureKey.match(/.{8}/g)) + '.join("");decrypt(x){';
  const context = loadAppsScript({
    Date: class extends Date { static now() { return Date.parse('2026-12-05T00:00:00Z'); } },
    UrlFetchApp: { fetch: url => ({
      getResponseCode: () => 200, getContentText: () => url === api ? payload : bundle,
    }) },
    PropertiesService: { getScriptProperties: () => ({ setProperty: (key, value) => settings.set(key, value) }) },
    Utilities: {
      base64Decode: data => Int8Array.from(Buffer.from(data, 'base64')),
      newBlob: bytes => ({ getDataAsString: () => Buffer.from(bytes).toString('utf8') }),
    },
    console: { log: value => logs.push(value) },
  });
  const report = context.setupDojiGold();
  assert.equal(report.price, 130500000);
  assert.equal(settings.get('DOJI_GOLD_DECODER_HEX'), fixtureKey);
  assert.ok(logs.every(line => !line.includes(fixtureKey)));
  settings.clear();
  payload = apiBody([]);
  assert.throws(() => context.setupDojiGold(), { message: 'missing_gold_product' });
  assert.equal(settings.size, 0);
});
const ringRow = `| 3 | ${product} | 13,050 | 13,550 |`;
const goldHeading = 'BẢNG GIÁ VÀNG DOJI Cập nhật 11:59 ngày 04/12/2026';
const header = '| STT | SẢN PHẨM | MUA VÀO | BÁN RA |';
const separator = '| --- | --- | --- | --- |';
const page = [
  'URL Source: ' + source,
  'BẢNG GIÁ BẠC DOJI Cập nhật 12:00 ngày 04/12/2026', header, separator,
  '| 1 | BẠC | 1,737 | 1,807 |', 'Đơn vị: Nghìn VND/lượng',
  goldHeading, header, separator, '| 1 | VÀNG MIẾNG SJC | 13,150 | 13,550 |',
  ringRow, 'Đơn vị: Nghìn VND/chỉ',
].join('\n');

test('DOJI selects the exact ring buyback price, domestic gold timestamp and unit', () => {
  const context = loadAppsScript();
  const config = runInContext('GOLD_UPDATE_CONFIG', context);
  const quote = context.parseDojiGoldQuote(page, config);
  assert.deepEqual({ ...quote }, {
    assetId: config.assetId, referenceProduct: product, price: 130500000,
    currency: 'VND', unit: 'TAEL', effectiveAt: '2026-12-04T11:59:00+07:00', source,
  });
  const replacements = [
    [source, source + '/other', 'unexpected_gold_source'],
    [goldHeading + '\n' + header, goldHeading + '\n' + '| STT | SẢN PHẨM | BÁN RA | MUA VÀO |', 'unexpected_gold_columns'],
    ['Nghìn VND/chỉ', 'Nghìn VND/lượng', 'unexpected_gold_unit'],
    [ringRow, ringRow + '\n' + ringRow, 'duplicate_gold_product'],
    [ringRow, '| 3 | ' + product + ' 18K | 13,050 | 13,550 |', 'missing_gold_product'],
    ['13,050', '', 'invalid_gold_buy'],
    ['13,050', '13.050', 'invalid_gold_buy'],
    [goldHeading, goldHeading.replace('04/12', '31/11'), 'invalid_gold_timestamp'],
  ];
  for (const [from, to, reason] of replacements) {
    assert.throws(() => context.parseDojiGoldQuote(page.replace(from, to), config), { message: reason });
  }
});

function simulateGold({ body = page, responses, decoderKey, labels = {}, headerLabels = ['Gold type', 'Price'], cells = {},
  headerAfterFirstWrite = headerLabels, now = '2026-12-05T12:00:00+07:00' } = {}) {
  const writes = [];
  const urls = [];
  const requests = [];
  const waits = [];
  const logs = [];
  const tableReads = [];
  let sheetOpens = 0;
  const rowLabels = { K10: 'SJC Gold Bar', K11: 'SJC Jewelry', K12: 'DOJI', K13: 'PNJ', K14: 'Tư nhân', ...labels };
  const sheet = {
    getRange(address) {
      const tableRange = /^K9:L(1[0-4])$/.exec(address);
      if (tableRange) {
        return { getDisplayValues() {
          tableReads.push(address);
          const table = [writes.length > 0 ? headerAfterFirstWrite : headerLabels];
          for (let row = 10; row <= Number(tableRange[1]); row++) {
            table.push([rowLabels['K' + row], '']);
          }
          return table;
        } };
      }
      assert.match(address, /^L1[0-4]$/);
      return {
        canEdit: () => true, getMergedRanges: () => [], isBlank: () => !cells[address],
        setValue(value) {
          writes.push([address, value]);
          cells[address] = { userEnteredValue: { numberValue: value } };
        },
      };
    },
  };
  const context = loadAppsScript({
    Date: class extends Date { static now() { return Date.parse(now); } },
    Utilities: {
      sleep: ms => waits.push(ms),
      base64Decode: data => Int8Array.from(Buffer.from(data, 'base64')),
      newBlob: bytes => ({ getDataAsString: () => Buffer.from(bytes).toString('utf8') }),
    },
    UrlFetchApp: { fetch(url, request) {
      const result = responses ? responses[requests.length] : { body };
      urls.push(url);
      requests.push(request);
      return {
        getResponseCode: () => result.status ?? 200,
        getHeaders: () => result.headers ?? {},
        getContentText: () => result.body,
      };
    } },
    SpreadsheetApp: {
      openById(id) {
        sheetOpens++;
        assert.equal(id, 'test-sheet');
        return { getSheetByName: name => name === 'Gold' ? sheet : null };
      },
      flush() {},
    },
    Sheets: { Spreadsheets: { get(id, { ranges }) {
      assert.match(ranges[0], /^'Gold'!L1[0-4]$/);
      const cell = cells[ranges[0].split('!')[1]] || {};
      return { sheets: [{ properties: { title: 'Gold' }, data: [{ rowData: [{ values: [cell] }] }] }] };
    } } },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: name => name === 'PORTFOLIO_SPREADSHEET_ID' ? 'test-sheet' : decoderKey,
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    console: { log: message => logs.push(JSON.parse(message)) },
  });
  const report = context.updateGold();
  return { report, writes, urls, requests, sheetOpens, tableReads, waits, logs };
}

test('one buyback quote values all rows and only Tư nhân gets a discount per tael', () => {
  const cells = {};
  const first = simulateGold({ cells });
  assert.deepEqual(first.urls, ['https://r.jina.ai/' + source]);
  assert.deepEqual(first.writes, [
    ['L10', 130500000], ['L11', 130500000], ['L12', 130500000], ['L13', 130500000], ['L14', 120500000],
  ]);
  assert.equal(first.report.price, 130500000);
  assert.equal(first.report.results[4].price, 120500000);
  assert.equal(first.report.updated, 5);
  assert.equal(first.report.status, 'updated');
  const second = simulateGold({ cells });
  assert.equal(second.writes.length, 0);
  assert.ok(second.report.results.every(row => row.reason === 'already_current'));

  const newBoard = page.replace(ringRow, `| 3 | ${product} | 13,300 | 13,800 |`);
  const next = simulateGold({ body: newBoard, cells });
  assert.equal(next.report.price, 133000000);
  assert.deepEqual(next.writes[4], ['L14', 123000000]);
});

test('Gold requests a fresh rendered board and leaves the sheet alone if it is still loading', () => {
  const loadingBoard = [
    'URL Source: ' + source, 'BẢNG GIÁ VÀNG DOJI Cập nhật ngày',
    header, separator, '|  |', 'Đơn vị: Nghìn VND/chỉ',
  ].join('\n');
  const pending = simulateGold({ body: loadingBoard });
  const [request] = pending.requests;
  assert.equal(request.headers['X-No-Cache'], 'true');
  assert.equal(request.headers['X-Respond-Timing'], 'network-idle');
  assert.equal(request.headers['X-Wait-For-Selector'], '.col-tables > .price-block:last-child tbody tr td:nth-child(3)');
  assert.equal(pending.report.reason, 'gold_table_not_ready');
  assert.equal(pending.report.attempts, 2);
  assert.equal(pending.sheetOpens, 0);
  assert.deepEqual(pending.writes, []);
});

test('Gold retries an incomplete DOJI board and writes only after a verified quote', () => {
  const partial = page.split(goldHeading)[0];
  const result = simulateGold({ responses: [{ body: partial }, { body: page }] });
  assert.equal(result.report.status, 'updated');
  assert.equal(result.urls.length, 2);
  assert.deepEqual(result.waits, [5000]);
  assert.equal(result.sheetOpens, 1);
  assert.equal(result.writes.length, 5);
  assert.equal(result.logs.find(log => log.status === 'retrying').reason, 'gold_section_missing');
});

test('Gold shares one retry between throttling and a missing gold section', () => {
  const partial = page.split(goldHeading)[0];
  const throttled = { status: 429, headers: { 'Retry-After': '30' } };
  const result = simulateGold({ responses: [throttled, { body: partial }] });
  assert.deepEqual(result.waits, [30000]);
  assert.equal(result.urls.length, 2);
  assert.equal(result.logs.find(log => log.status === 'retrying').reason, 'source_http_429');
  assert.equal(result.report.reason, 'gold_section_missing');
  assert.equal(result.report.attempts, 2);
  assert.equal(result.sheetOpens, 0);

  const tooLong = simulateGold({ responses: [{ status: 429, headers: { 'Retry-After': '90' } }] });
  assert.equal(tooLong.report.reason, 'source_http_429');
  assert.equal(tooLong.report.requestHost, 'r.jina.ai');
  assert.equal(tooLong.report.attempts, 1);
  assert.equal(tooLong.report.retryAfterMs, 90000);
  assert.deepEqual(tooLong.waits, []);
  assert.equal(tooLong.sheetOpens, 0);
});

test('Gold reports ambiguous or malformed boards on the first attempt', () => {
  const damagedSeparator = page.replace(goldHeading + '\n' + header + '\n' + separator,
    goldHeading + '\n' + header + '\n| --- | --- | --- |');
  const cases = [
    ['URL Source: ' + source + '\nMarkdown Content:\nUnknown page', 'missing_gold_heading'],
    [page + '\n' + goldHeading, 'duplicate_gold_heading'],
    [damagedSeparator, 'invalid_gold_table_separator'],
  ];
  for (const [body, reason] of cases) {
    const result = simulateGold({ body });
    assert.equal(result.report.reason, reason);
    assert.equal(result.report.attempts, 1);
    assert.equal(result.urls.length, 1);
    assert.equal(result.sheetOpens, 0);
  }
});

test('Gold keeps formulas, spill outputs and changed labels and skips a mismatched header', () => {
  const result = simulateGold({ labels: { K13: 'Other' }, cells: {
    L10: { userEnteredValue: { formulaValue: '=A1' }, effectiveValue: { numberValue: 100 } },
    L11: { effectiveValue: { numberValue: 100 } },
  } });
  assert.equal(result.report.status, 'partial');
  assert.deepEqual(result.writes, [['L12', 130500000], ['L14', 120500000]]);
  const mismatch = simulateGold({ headerLabels: ['Gold type', 'Amount'] });
  assert.equal(mismatch.writes.length, 0);
  assert.ok(mismatch.report.results.every(row => row.reason === 'unexpected_gold_header'));
});

test('Gold checks the header and label in one read for each row, including after a header edit', () => {
  const result = simulateGold({ headerAfterFirstWrite: ['Gold type', 'Qty'] });
  assert.deepEqual(result.tableReads, ['K9:L10', 'K9:L11', 'K9:L12', 'K9:L13', 'K9:L14']);
  assert.deepEqual(result.writes, [['L10', 130500000]]);
  assert.equal(result.report.status, 'partial');
  const skipped = result.report.results.slice(1);
  assert.ok(skipped.every(row => row.reason === 'unexpected_gold_header'));
});

test('a discount that exhausts the buyback price leaves the private price in place', () => {
  const cells = { L14: { userEnteredValue: { numberValue: 125000000 } } };
  const lowQuote = page.replace(ringRow, `| 3 | ${product} | 1,000 | 2,000 |`);
  const result = simulateGold({ cells, body: lowQuote });
  assert.equal(result.report.status, 'partial');
  assert.equal(result.report.results[4].reason, 'invalid_adjusted_gold_price');
  assert.equal(cells.L14.userEnteredValue.numberValue, 125000000);
});

test('Gold rejects stale, future and missing quotes before opening the sheet', () => {
  for (const [options, reason] of [
    [{ now: '2026-12-07T12:00:00+07:00' }, 'stale_gold_quote'],
    [{ now: '2026-12-04T11:58:00+07:00' }, 'future_gold_quote'],
    [{ body: page.replace(ringRow, '') }, 'missing_gold_product'],
  ]) {
    const result = simulateGold(options);
    assert.equal(result.report.reason, reason);
    assert.equal(result.sheetOpens, 0);
    assert.deepEqual(result.writes, []);
  }
  assert.equal(simulateGold({ now: '2026-12-07T11:59:00+07:00' }).report.updated, 5);
});

test('direct encrypted quotes use the active ring buy field and its own timestamp', () => {
  const rows = [
    { ...ring, type: 'S' }, { ...ring, isActive: false },
    { ...ring, materialName: 'Another product', updateDate: '2026-12-05T01:00:00Z' }, ring,
  ];
  const result = simulateGold({ decoderKey: fixtureKey, body: apiBody(rows) });
  assert.deepEqual(result.urls, [api]);
  assert.equal(result.report.source, api);
  assert.equal(result.report.via, 'doji');
  assert.equal(result.report.attempts, 1);
  assert.equal(result.report.effectiveAt, '2026-12-04T04:59:00.123Z');
  assert.equal(result.report.price, 130500000);
  assert.deepEqual(result.writes[4], ['L14', 120500000]);
});

test('DOJI retries twice and can recover on its third call before Reader is needed', () => {
  const result = simulateGold({ decoderKey: fixtureKey, responses: [
    { status: 502 }, { status: 503 }, { body: apiBody() },
  ] });
  assert.deepEqual(result.urls, [api, api, api]);
  assert.deepEqual(result.waits, [1000, 3000]);
  assert.equal(result.report.attempts, 3);
  assert.equal(result.report.updated, 5);
});

test('Gold stops after three transient DOJI failures and two Reader failures', () => {
  const result = simulateGold({ decoderKey: fixtureKey, responses: Array(5).fill({ status: 503 }) });
  const reader = 'https://r.jina.ai/' + source;
  assert.deepEqual(result.urls, [api, api, api, reader, reader]);
  assert.deepEqual(result.waits, [1000, 3000, 5000]);
  assert.equal(result.report.directFailure.attempts, 3);
  assert.equal(result.report.attempts, 2);
  assert.equal(result.sheetOpens, 0);
});

test('permanent direct errors or a long Retry-After switch immediately to the rendered board', () => {
  const cases = [
    [{ status: 404 }, 'source_http_404'],
    [{ status: 429, headers: { 'Retry-After': '60' } }, 'source_http_429'],
    [{ body: 'unknown' }, 'unexpected_doji_envelope'],
    [{ body: JSON.stringify({ status: true, data: 'AA==' }) }, 'invalid_doji_payload'],
    [{ body: apiBody([ring, ring]) }, 'duplicate_gold_product'],
    [{ body: apiBody([{ ...ring, priceDojiBuyIn: null }]) }, 'invalid_gold_buy'],
    [{ body: apiBody([{ ...ring, priceDojiBuyIn: '13050' }]) }, 'invalid_gold_buy'],
    [{ body: apiBody([{ ...ring, priceDojiBuyIn: Number.MAX_SAFE_INTEGER }]) }, 'invalid_gold_buy'],
    [{ body: apiBody([{ ...ring, updateDate: '2026-02-30T12:00:00Z' }]) }, 'invalid_gold_timestamp'],
  ];
  for (const [failure, reason] of cases) {
    const result = simulateGold({ decoderKey: fixtureKey, responses: [failure, { body: page }] });
    assert.deepEqual(result.urls, [api, 'https://r.jina.ai/' + source]);
    assert.deepEqual(result.waits, []);
    assert.equal(result.report.via, 'jina');
    assert.equal(result.report.directFailure.reason, reason);
    assert.equal(result.writes.length, 5);
  }
});

test('Reader cannot override a known stale or future ring timestamp with a board timestamp', () => {
  for (const [updateDate, reason] of [
    ['2026-12-01T00:00:00Z', 'stale_gold_quote'], ['2026-12-06T05:00:00Z', 'future_gold_quote'],
  ]) {
    const result = simulateGold({ decoderKey: fixtureKey, body: apiBody([{ ...ring, updateDate }]) });
    assert.deepEqual(result.urls, [api]);
    assert.equal(result.report.reason, reason);
    assert.equal(result.sheetOpens, 0);
  }
});
