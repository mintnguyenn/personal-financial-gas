/**
 * Fetch one fresh DOJI quote, falling back to the rendered board if needed.
 * Write the five configured prices once and report how the quote was obtained.
 */
function runGoldUpdate(spreadsheetId) {
  const config = GOLD_UPDATE_CONFIG;
  const deadlineMs = Date.now() + config.fetchBudgetMs;
  let quote;
  let directFailure;
  try {
    const key = PropertiesService.getScriptProperties().getProperty(config.decoderKeyProperty);
    quote = fetchDirectDojiQuote(config, key, deadlineMs);
  } catch (error) {
    directFailure = goldSourceFailure(error, config.apiRequest);
    // Reader only shows the table timestamp. A newer sibling row cannot refresh this ring.
    if (directFailure.status === 'skipped') {
      return directFailure;
    }
  }

  if (directFailure) {
    console.log(JSON.stringify({ module: 'gold', ...directFailure, status: 'fallback' }));
    try {
      quote = fetchReaderGoldQuote(config, deadlineMs);
    } catch (readerError) {
      return { ...goldSourceFailure(readerError, config.readerRequest), directFailure };
    }
    quote.directFailure = directFailure;
  }

  try {
    const report = writeGoldPrices(spreadsheetId, config.target, quote.price);
    return { ...quote, ...report };
  } catch {
    return { ...quote, status: 'failed', reason: 'sheet_check_error' };
  }
}

/**
 * Fetch DOJI's board through Jina using the time left before deadlineMs.
 * Return the fresh ring quote and the attempt number that produced it.
 */
function fetchReaderGoldQuote(config, deadlineMs) {
  const url = config.readerBaseUrl + config.sourceUrl;
  const options = { ...config.readerRequest, deadlineMs };
  return fetchMarketData(url, options, (page, attempts) => {
    const quote = parseDojiGoldQuote(page, config);
    const freshQuote = requireFreshGoldQuote(quote, config);
    return { ...freshQuote, via: 'jina', attempts };
  });
}

/** Report a failed source attempt without including response bodies or key material. */
function goldSourceFailure(error, request) {
  const reason = error.marketDataReason || 'source_error';
  const expired = reason === 'future_gold_quote' || reason === 'stale_gold_quote';
  return {
    requestHost: request.retryLogSource, attempts: error.attempts ?? 0,
    status: expired ? 'skipped' : 'failed', reason, retryAfterMs: error.retryAfterMs,
  };
}

/** Return a quote only if its effective timestamp is inside the configured freshness window. */
function requireFreshGoldQuote(quote, config) {
  const ageMs = Date.now() - Date.parse(quote.effectiveAt);
  if (!Number.isFinite(ageMs)) throw marketDataError('invalid_gold_timestamp');
  if (ageMs < 0) throw marketDataError('future_gold_quote');
  if (ageMs > config.maxQuoteAgeHours * 3600000) throw marketDataError('stale_gold_quote');
  return quote;
}

/**
 * Read the domestic gold table from a rendered DOJI page. Match the product
 * exactly, check the buying column and unit, and return a quote in VND per tael.
 * Throw on a changed layout or an ambiguous row before any sheet access.
 */
function parseDojiGoldQuote(page, config) {
  const rawLines = page.normalize('NFC').split(/\r?\n/);
  const lines = [];
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (line) {
      lines.push(line);
    }
  }
  if (!lines.includes('URL Source: ' + config.sourceUrl)) {
    throw marketDataError('unexpected_gold_source');
  }

  const headings = lines.filter(line => line.startsWith('BẢNG GIÁ VÀNG DOJI'));
  if (headings.length === 0) {
    // A sibling section identifies a DOJI price board that may still be loading.
    const hasOtherTable = lines.some(line =>
      line.startsWith('BẢNG GIÁ BẠC DOJI') || line.startsWith('BẢNG GIÁ THẾ GIỚI'));
    if (hasOtherTable) {
      throw marketDataError('gold_section_missing');
    }
    throw marketDataError('missing_gold_heading');
  }
  if (headings.length > 1) {
    throw marketDataError('duplicate_gold_heading');
  }
  const heading = headings[0];
  const effectiveAt = parseDojiGoldTimestamp(heading);
  const headerIndex = lines.indexOf(heading) + 1;
  const headers = readDojiTableCells(lines[headerIndex]);
  if (headers.join('|') !== 'STT|SẢN PHẨM|MUA VÀO|BÁN RA') {
    throw marketDataError('unexpected_gold_columns');
  }
  const separator = readDojiTableCells(lines[headerIndex + 1]);
  if (separator.length !== 4 || !separator.every(cell => /^:?-{3,}:?$/.test(cell))) {
    throw marketDataError('invalid_gold_table_separator');
  }

  let buyText;
  let index = headerIndex + 2;
  while (lines[index]?.startsWith('|')) {
    const cells = readDojiTableCells(lines[index]);
    if (cells.length !== 4) throw marketDataError('unexpected_gold_columns');
    if (cells[1] === config.referenceProduct) {
      if (buyText !== undefined) throw marketDataError('duplicate_gold_product');
      buyText = cells[2];
    }
    index++;
  }
  // Read the unit attached to this table. The silver table has a different denominator.
  if (lines[index] !== 'Đơn vị: Nghìn VND/chỉ') {
    throw marketDataError('unexpected_gold_unit');
  }
  if (buyText === undefined) {
    throw marketDataError('missing_gold_product');
  }

  const price = parseDojiBuyPrice(buyText);
  return buildDojiGoldQuote(config, price, effectiveAt, config.sourceUrl);
}

/**
 * Build the portfolio quote for either DOJI source. price is already in VND
 * per tael. Each parser supplies its own verified timestamp and source URL.
 */
function buildDojiGoldQuote(config, price, effectiveAt, source) {
  return {
    assetId: config.assetId,
    referenceProduct: config.referenceProduct,
    price,
    currency: 'VND',
    unit: 'TAEL',
    effectiveAt,
    source,
  };
}

/**
 * Convert the buying column from thousands of VND per chi to VND per tael.
 * For example, "13,050" becomes 130500000. Reject malformed or unsafe prices.
 */
function parseDojiBuyPrice(buyText) {
  const priceFormat = /^(?:[1-9]\d*|[1-9]\d{0,2}(?:,\d{3})+)$/;
  if (!priceFormat.test(buyText)) {
    throw marketDataError('invalid_gold_buy');
  }
  const thousandsPerChi = Number(buyText.replace(/,/g, ''));
  return dojiBuyPricePerTael(thousandsPerChi);
}

/** Convert a positive whole number of thousands of VND per chi into VND per tael. */
function dojiBuyPricePerTael(thousandsPerChi) {
  if (!Number.isSafeInteger(thousandsPerChi) || thousandsPerChi <= 0) {
    throw marketDataError('invalid_gold_buy');
  }
  const vndPerTael = thousandsPerChi * 10000;
  if (!Number.isSafeInteger(vndPerTael)) {
    throw marketDataError('invalid_gold_buy');
  }
  return vndPerTael;
}

/**
 * Return the cells of one pipe-delimited row. Keep empty cells in place so a
 * missing buy price cannot shift the sell price into the buying column.
 */
function readDojiTableCells(line) {
  if (!line?.startsWith('|') || !line.endsWith('|')) return [];
  const rowContents = line.slice(1, -1);
  const cells = rowContents.split('|');
  return cells.map(cell => cell.trim());
}

/**
 * Convert the gold table's own update time to ISO format with Vietnam's UTC+7
 * offset. Reject missing times and impossible dates before checking quote age.
 */
function parseDojiGoldTimestamp(heading) {
  if (heading === 'BẢNG GIÁ VÀNG DOJI Cập nhật ngày') {
    throw marketDataError('gold_table_not_ready');
  }
  const match = /^BẢNG GIÁ VÀNG DOJI\s+Cập nhật ([01]\d|2[0-3]):([0-5]\d) ngày (\d{2})\/(\d{2})\/(\d{4})$/.exec(heading);
  if (!match) throw marketDataError('invalid_gold_timestamp');
  const [, hour, minute, day, month, year] = match;
  const date = `${year}-${month}-${day}`;
  if (!Number.isFinite(parseIsoDate(date))) throw marketDataError('invalid_gold_timestamp');
  return `${date}T${hour}:${minute}:00+07:00`;
}

/**
 * Value each row from the DOJI buyback quote in VND per tael, minus its
 * configured discount. Each run starts from the quote. Recheck each row's
 * label and the header before the write. Return the results for all five cells,
 * including individual skips for formulas, changed labels or protected inputs.
 */
function writeGoldPrices(spreadsheetId, layout, buybackPrice) {
  const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
  const sheet = spreadsheet.getSheetByName(layout.sheet);
  if (!sheet) {
    return { status: 'skipped', reason: 'missing_gold_sheet' };
  }

  const results = [];
  for (const holding of layout.rows) {
    const priceCell = `${layout.priceColumn}${holding.row}`;
    const target = `${layout.sheet}!${priceCell}`;
    let outcome;
    try {
      outcome = updateGoldTarget(spreadsheetId, sheet, layout, holding, priceCell, buybackPrice);
    } catch {
      outcome = { status: 'failed', reason: 'sheet_check_error' };
    }
    results.push({ label: holding.label, target, ...outcome });
  }
  return summarizeMarketResults(results);
}

/**
 * Read the current header and the configured row label together. If both match,
 * apply this row's discount to the DOJI buyback quote and write the VND price
 * per tael. Return the cell outcome or a reason for skipping it.
 */
function updateGoldTarget(spreadsheetId, sheet, layout, holding, priceCell, buybackPrice) {
  const table = readPriceTableThroughRow(sheet, layout, holding.row);
  if (!matchesTableHeader(table[0], layout.headers)) {
    return { status: 'skipped', reason: 'unexpected_gold_header' };
  }

  const [label] = table[table.length - 1];
  if (label.trim() !== holding.label) {
    return { status: 'skipped', reason: 'gold_label_changed' };
  }

  const discount = holding.discountVndPerTael ?? 0;
  const price = buybackPrice - discount;
  if (!Number.isSafeInteger(price) || price <= 0) {
    return { status: 'skipped', reason: 'invalid_adjusted_gold_price' };
  }
  const writeResult = writeMarketPrice(spreadsheetId, sheet, layout, priceCell, price);
  return { price, ...writeResult };
}
