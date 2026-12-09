// All workflows share one spreadsheet, local timezone and script lock.
// The spreadsheet ID itself lives in Script Properties.
const PORTFOLIO_CONFIG = {
  spreadsheetIdProperty: 'PORTFOLIO_SPREADSHEET_ID',
  timeZone: 'Asia/Ho_Chi_Minh',
  lockTimeoutMs: 1000,
};

const HISTORY_CONFIG = {
  source: {
    sheet: 'Overview',
    range: 'A9:B17',
    headers: ['Asset', 'Value'],
  },
  target: {
    sheet: 'History',
    headerRange: 'A1:I1',
    headers: ['Date', 'Savings', 'Gold', 'Fund', 'Crypto', 'Stock', 'MRVL', 'Foreign Cash', 'Total'],
    // Append these after Total so historical dates and balances keep their columns.
    runHeaders: ['Time', 'Run type'],
  },
};

const DCDS_UPDATE_CONFIG = {
  maxNavAgeDays: 4,
  assetId: 'DCDS',
  currency: 'VND',
  unit: 'FUND_UNIT',
  sourceUrl: 'https://dautu.dragoncapital.com.vn/bang-gia-chung-chi-quy',
  target: {
    sheet: 'Fund',
    allowEmptyPrice: true,
    headerCell: 'A1',
    headerText: 'FUND',
    priceCell: 'F1',
  },
};

const GOLD_UPDATE_CONFIG = {
  assetId: 'DOJI_HTV_9999_RING',
  referenceProduct: 'NHẪN TRÒN 9999 HƯNG THỊNH VƯỢNG',
  sourceUrl: 'https://banggia.doji.vn/gold-price',
  apiUrl: 'https://banggia.doji.vn/api/TablePrice/GetTablePrice',
  decoderBundleUrl: 'https://banggia.doji.vn/chunk-MGKSBPRZ.js',
  decoderKeyProperty: 'DOJI_GOLD_DECODER_HEX',
  fetchBudgetMs: 120000,
  apiRequest: {
    retryDelaysMs: [1000, 3000],
    maxRetryWaitMs: 5000,
    retryLogSource: 'banggia.doji.vn',
  },
  readerBaseUrl: 'https://r.jina.ai/',
  // DOJI fills the prices and update time after the empty tables are displayed.
  readerRequest: {
    headers: {
      'X-No-Cache': 'true',
      'X-Respond-Timing': 'network-idle',
      // The last price block is gold. Its loading placeholder has no third (buy) cell.
      'X-Wait-For-Selector': '.col-tables > .price-block:last-child tbody tr td:nth-child(3)',
    },
    timeoutSeconds: 30,
    // Share one retry between HTTP failures and a partially rendered board.
    maxRetryWaitMs: 60000,
    retryDelaysMs: [5000],
    retryContentReasons: ['gold_table_not_ready', 'gold_section_missing'],
    retryLogSource: 'r.jina.ai',
  },
  maxQuoteAgeHours: 72,
  target: {
    sheet: 'Gold',
    allowEmptyPrice: true,
    headerRow: 9,
    labelColumn: 'K',
    priceColumn: 'L',
    headers: ['Gold type', 'Price'],
    rows: [
      { row: 10, label: 'SJC Gold Bar' },
      { row: 11, label: 'SJC Jewelry' },
      { row: 12, label: 'DOJI' },
      { row: 13, label: 'PNJ' },
      { row: 14, label: 'Tư nhân', discountVndPerTael: 10000000 },
    ],
  },
};

const STOCK_UPDATE_CONFIG = {
  sourceUrl: 'https://cafef.vn/du-lieu/Ajax/PageNew/DataHistory/PriceHistory.ashx',
  // Give CafeF time to publish the daily close after regular trading ends.
  closeCutoff: '15:15',
  // Allow extended market holidays while rejecting old price histories.
  maxCloseAgeDays: 10,
  target: {
    sheet: 'Stock',
    allowEmptyPrice: true,
    headerRow: 9,
    headers: ['Ticker', 'Price'],
    labelColumn: 'K',
    priceColumn: 'L',
  },
};
