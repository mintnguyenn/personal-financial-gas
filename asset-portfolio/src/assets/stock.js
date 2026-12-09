/**
 * Prepare the Stock tab and local trading session for this run. Return the
 * workflow's per-ticker report, or a skip reason if the tab is missing.
 */
function refreshStockInSpreadsheet(spreadsheetId) {
  const config = STOCK_UPDATE_CONFIG;
  const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
  const sheet = spreadsheet.getSheetByName(config.target.sheet);
  if (!sheet) {
    return { status: 'skipped', reason: 'missing_stock_sheet' };
  }

  const localDateTime = Utilities.formatDate(new Date(), PORTFOLIO_CONFIG.timeZone, 'yyyy-MM-dd HH:mm');
  const [today, time] = localDateTime.split(' ');
  const session = { today, includeToday: time >= config.closeCutoff };
  const dependencies = {
    session,
    maxCloseAgeDays: config.maxCloseAgeDays,
    /** Return the tickers and their destination cells in the current table. */
    readTargets() {
      return readStockTargets(sheet, config.target);
    },
    /** Read the most recent eligible closing price for one ticker. */
    fetchQuote(ticker) {
      return fetchCafeFStockQuote(ticker, config.sourceUrl, session, fetchMarketText);
    },
    /** Recheck the target row and return the result of writing its price. */
    writePrice(target, price) {
      return writeStockPrice(spreadsheetId, sheet, config.target, target, price);
    },
  };
  return runStockUpdate(dependencies);
}

/**
 * Update the rows of the Stock price table. Each target identifies one ticker
 * and its price cell. updateStock() supplies the functions for reading rows,
 * fetching a quote and writing a price through the dependencies parameter.
 *
 * Return a skip reason if the table cannot be used. Otherwise return a summary
 * with one result per row so the log shows which tickers need attention.
 */
function runStockUpdate(dependencies) {
  const targets = dependencies.readTargets();
  if (!targets) return { status: 'skipped', reason: 'unexpected_stock_header' };
  if (!targets.length) return { status: 'skipped', reason: 'no_stock_tickers' };

  // Count first so a duplicate skips both rows, including the first one in the table.
  const tickerCounts = new Map();
  for (const { ticker } of targets) {
    const previousCount = tickerCounts.get(ticker) ?? 0;
    tickerCounts.set(ticker, previousCount + 1);
  }

  const results = [];
  for (const target of targets) {
    const result = updateStockTarget(target, tickerCounts, dependencies);
    results.push(result);
  }
  return summarizeMarketResults(results);
}

/**
 * Decide whether to write one ticker's closing price. For example, if K10
 * contains VCB, the target is VCB at Stock!L10. tickerCounts tells us how many
 * rows use that symbol. Only a unique ticker proceeds to the price lookup.
 *
 * Check the returned ticker, unit, price and trading date before calling
 * writePrice. Return this row's outcome so the loop can continue with the next row.
 */
function updateStockTarget(target, tickerCounts, dependencies) {
  const entry = { ticker: target.ticker, target: target.address };
  if (!/^[A-Z0-9]{3}$/.test(target.ticker) || !/[A-Z]/.test(target.ticker)) {
    return { ...entry, status: 'skipped', reason: 'invalid_stock_ticker' };
  }
  if (tickerCounts.get(target.ticker) > 1) {
    return { ...entry, status: 'skipped', reason: 'duplicate_stock_ticker' };
  }

  let quote;
  try {
    quote = dependencies.fetchQuote(target.ticker);
  } catch (error) {
    return { ...entry, status: 'failed', reason: error?.marketDataReason || 'source_error' };
  }

  if (quote?.assetId !== target.ticker || quote.currency !== 'VND' || quote.unit !== 'SHARE' ||
      !Number.isSafeInteger(quote.price) || quote.price <= 0) {
    return { ...entry, status: 'failed', reason: 'unexpected_stock_quote' };
  }

  const details = { ...entry, price: quote.price, effectiveAt: quote.effectiveAt };
  const { session, maxCloseAgeDays } = dependencies;
  // A successful request can still return old data. Measure age from the trading date.
  const currentDay = parseIsoDate(session.today);
  const tradingDay = parseIsoDate(quote.effectiveAt);
  const ageInDays = (currentDay - tradingDay) / 86400000;
  const beforeTodaysCutoff = ageInDays === 0 && !session.includeToday;
  if (!Number.isFinite(ageInDays) || ageInDays < 0 || beforeTodaysCutoff) {
    return { ...details, status: 'failed', reason: 'invalid_stock_session_date' };
  }
  if (ageInDays > maxCloseAgeDays) {
    return { ...details, status: 'skipped', reason: 'stale_stock_close' };
  }

  try {
    // A user may have edited the table during the fetch. The Sheets writer rechecks the row.
    const writeResult = dependencies.writePrice(target, quote.price);
    return { ...details, ...writeResult };
  } catch {
    return { ...details, status: 'failed', reason: 'sheet_check_error' };
  }
}

/**
 * Fetch recent price history for one ticker from the CafeF endpoint in source.
 * fetchText downloads the response as text. JSON.parse turns it into the object
 * that parseCafeFStockQuote uses to select a close based on the session cutoff.
 * Return that quote, or throw a source error for updateStockTarget to report.
 */
function fetchCafeFStockQuote(ticker, source, session, fetchText) {
  // Ask for recent sessions so a run before the cutoff can use the previous close.
  const url = `${source}?Symbol=${encodeURIComponent(ticker)}&StartDate=&EndDate=&PageIndex=1&PageSize=5`;
  let payload;
  const response = fetchText(url);
  try {
    payload = JSON.parse(response);
  } catch {
    throw marketDataError('invalid_stock_response');
  }
  return parseCafeFStockQuote(payload, ticker, source, session);
}

/**
 * Turn CafeF history rows into one quote for the newest eligible trading day.
 * session.today is the local date in YYYY-MM-DD form. session.includeToday
 * tells us whether today's close is eligible. Older sessions can be used
 * before the cutoff, on weekends or while waiting for a new row.
 *
 * The returned price is in VND per share and effectiveAt is the trading date.
 * Reject an ambiguous latest session or an invalid close before passing it on.
 */
function parseCafeFStockQuote(payload, ticker, source, session) {
  const rows = payload?.Data?.Data;
  if (payload?.Success !== true || !Array.isArray(rows)) throw marketDataError('invalid_stock_response');
  if (!rows.length) throw marketDataError('missing_stock_history');

  let latest;
  let latestIsDuplicate = false;
  for (const row of rows) {
    if (row?.Symbol !== ticker) throw marketDataError('unexpected_stock_symbol');
    const date = readCafeFTradingDate(row.Ngay, session.today);
    if (date === session.today && !session.includeToday) continue;

    // CafeF can return rows in either order. Only ties on the newest eligible
    // day are ambiguous, so finding a newer day clears an earlier tie.
    if (!latest || date > latest.date) {
      latest = { date, close: row.GiaDongCua };
      latestIsDuplicate = false;
    } else if (date === latest.date) {
      latestIsDuplicate = true;
    }
  }

  if (!latest) throw marketDataError('no_completed_stock_session');
  if (latestIsDuplicate) throw marketDataError('duplicate_stock_session');

  // GiaDongCua is in thousands of VND per share. A close of 49.2 means 49,200 VND.
  const scaledPrice = latest.close * 1000;
  const price = Math.round(scaledPrice);
  if (typeof latest.close !== 'number' || !Number.isSafeInteger(price) || price <= 0 ||
      Math.abs(scaledPrice - price) > 0.000001) {
    throw marketDataError('invalid_stock_close');
  }

  return { assetId: ticker, price, currency: 'VND', unit: 'SHARE', effectiveAt: latest.date, source };
}

/**
 * Convert CafeF's DD/MM/YYYY trading date to an ISO date for comparison.
 * Reject impossible calendar dates and sessions later than the local date.
 */
function readCafeFTradingDate(text, today) {
  const parts = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  if (parts) {
    const [, day, month, year] = parts;
    const date = [year, month, day].join('-');
    if (Number.isFinite(parseIsoDate(date)) && date <= today) return date;
  }
  throw marketDataError('invalid_stock_session_date');
}

/**
 * Build the list of stock rows for the update. For example, VCB in K10 yields
 * { ticker: 'VCB', row: 10, priceCell: 'L10', address: 'Stock!L10' }.
 * Return null for a header mismatch and an empty array for a valid empty table.
 */
function readStockTargets(sheet, target) {
  // Trades can extend far below the price table. Fetch the header and first
  // tickers together, then read only the ticker column if another block is needed.
  const blockSize = 100;
  const lastRow = Math.max(sheet.getLastRow(), target.headerRow);
  const targets = [];
  for (let start = target.headerRow; start <= lastRow; start += blockSize) {
    const end = Math.min(start + blockSize - 1, lastRow);
    const endColumn = start === target.headerRow ? target.priceColumn : target.labelColumn;
    const address = `${target.labelColumn}${start}:${endColumn}${end}`;
    const rows = sheet.getRange(address).getDisplayValues();
    for (const [offset, cells] of rows.entries()) {
      const row = start + offset;
      if (row === target.headerRow) {
        if (!matchesTableHeader(cells, target.headers)) return null;
        continue;
      }
      const ticker = cells[0].trim().toUpperCase();
      if (!ticker) {
        return targets;
      }

      const priceCell = target.priceColumn + row;
      targets.push({ ticker, row, priceCell, address: target.sheet + '!' + priceCell });
    }
  }
  return targets;
}

/**
 * Write a validated close to the row identified when the ticker table was read.
 * A user can edit that table during a price lookup, so recheck the header,
 * table boundary and symbol. If they still match, pass the price to the cell
 * writer. A newly added ticker may have an empty price cell.
 */
function writeStockPrice(spreadsheetId, sheet, layout, target, price) {
  const table = readPriceTableThroughRow(sheet, layout, target.row);
  if (!matchesTableHeader(table[0], layout.headers)) {
    return { status: 'skipped', reason: 'unexpected_stock_header' };
  }

  // A blank above this row moves the end of the table, even if the target still matches.
  for (let index = 1; index < table.length; index++) {
    if (!table[index][0].trim()) {
      return { status: 'skipped', reason: 'stock_table_ended' };
    }
  }
  const lastRow = table[table.length - 1];
  const currentTicker = lastRow[0].trim().toUpperCase();
  if (currentTicker !== target.ticker) {
    return { status: 'skipped', reason: 'stock_ticker_changed' };
  }
  return writeMarketPrice(spreadsheetId, sheet, layout, target.priceCell, price);
}
