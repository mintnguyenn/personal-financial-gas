/**
 * Connect the locked spreadsheet to the DCDS workflow. The workflow calls
 * these methods when it needs a quote, the local date or a write to the NAV cell.
 */
function refreshFundInSpreadsheet(spreadsheetId) {
  const config = DCDS_UPDATE_CONFIG;
  const dependencies = {
    /** Read the latest DCDS quote from the configured source. */
    fetchQuote() {
      const html = fetchMarketText(config.sourceUrl);
      return parseDragonCapitalDcdsQuote(html, config.sourceUrl);
    },
    /** Return today's date in the timezone used for NAV validation. */
    today() {
      return Utilities.formatDate(new Date(), PORTFOLIO_CONFIG.timeZone, 'yyyy-MM-dd');
    },
    /** Write the validated NAV and return the cell's update status. */
    writePrice(price) {
      return writeFundNav(spreadsheetId, config.target, price);
    },
  };
  return runDcdsUpdate(config, dependencies);
}

/**
 * Coordinate one DCDS update. updateFund() supplies the price lookup, today's
 * local date and the Sheets writer. config defines the expected fund and target.
 * Validate the quote before writing its numeric NAV. Return the write outcome
 * or the reason the update stopped, for the Apps Script execution log.
 */
function runDcdsUpdate(config, dependencies) {
  let quote;
  try {
    quote = dependencies.fetchQuote();
  } catch (error) {
    return { status: 'failed', reason: error.marketDataReason || 'source_error' };
  }

  const validationIssue = validateDcdsNav(quote, config, dependencies.today());
  if (validationIssue) {
    return { status: 'skipped', reason: validationIssue };
  }

  const details = {
    target: `${config.target.sheet}!${config.target.priceCell}`,
    price: quote.price,
    currency: quote.currency,
    unit: quote.unit,
    effectiveAt: quote.effectiveAt,
  };

  try {
    const writeResult = dependencies.writePrice(quote.price);
    return { ...details, ...writeResult };
  } catch {
    return { ...details, status: 'failed', reason: 'sheet_check_error' };
  }
}

/**
 * Check a parsed DCDS quote against the configured fund, currency, unit,
 * source and maximum age in calendar days. today is the local YYYY-MM-DD date.
 * Return null when the NAV can be written, or a reason such as 'stale_nav'
 * for runDcdsUpdate to include in its skipped report.
 */
function validateDcdsNav(quote, config, today) {
  if (!quote || quote.assetId !== config.assetId || quote.currency !== config.currency ||
      quote.unit !== config.unit || quote.source !== config.sourceUrl) {
    return 'unexpected_quote';
  }
  if (!Number.isFinite(quote.price) || quote.price <= 0) return 'invalid_price';

  const effectiveDay = parseIsoDate(quote.effectiveAt);
  const currentDay = parseIsoDate(today);
  if (!Number.isFinite(effectiveDay) || !Number.isFinite(currentDay)) return 'invalid_nav_date';

  const ageInDays = (currentDay - effectiveDay) / 86400000;
  if (ageInDays < 0) return 'future_nav';
  if (ageInDays > config.maxNavAgeDays) return 'stale_nav';
  return null;
}

/**
 * Extract exactly one DCDS quote from Dragon Capital's HTML price tables.
 * Match the fund, NAV per unit and valuation date by their column headings.
 * Return the numeric NAV in VND, the date in YYYY-MM-DD form and the source URL.
 * Throw a source error if the matching row is missing, malformed or ambiguous.
 */
function parseDragonCapitalDcdsQuote(html, source) {
  const page = html.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const tables = page.match(/<table\b[^>]*>[\s\S]*?<\/table\s*>/gi) ?? [];
  const quotes = [];

  for (const table of tables) {
    // Locate the NAV per fund unit and its valuation date by their published column labels.
    const headers = readFundTableCells(table, 'th');
    const fundIndex = headers.indexOf('Quỹ');
    const navIndex = headers.indexOf('NAV/CCQ mới nhất');
    const dateIndex = headers.indexOf('Ngày định giá');
    if ([fundIndex, navIndex, dateIndex].includes(-1)) continue;

    const rows = table.match(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi) ?? [];
    for (const row of rows) {
      const cells = readFundTableCells(row, 'td');
      // The fund cell may contain a name after the ticker. Match DCDS as a whole word.
      if (!/^DCDS(?:\s|$)/.test(cells[fundIndex] ?? '')) continue;

      quotes.push(parseDcdsNavRow(cells[navIndex], cells[dateIndex], source));
    }
  }

  // Multiple matching rows make the published NAV ambiguous.
  if (quotes.length === 0) {
    throw marketDataError('missing_dcds_row');
  }
  if (quotes.length > 1) {
    throw marketDataError('ambiguous_dcds_row');
  }
  return quotes[0];
}

/**
 * Normalize the two cells from a matching DCDS row. For example, a NAV of
 * "87.646,68 ₫" on "03/12/2026" becomes 87646.68 VND on "2026-12-03".
 */
function parseDcdsNavRow(navText, dateText, source) {
  const nav = /^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{1,2}))?\s*(?:₫|đ|VND|VNĐ)$/i.exec(navText);
  const date = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(dateText);
  if (!nav || !date) {
    throw marketDataError('invalid_dcds_row');
  }

  const integerPart = nav[1].replace(/\./g, '');
  const fraction = nav[2] ?? '0';
  const [, day, month, year] = date;
  return {
    assetId: 'DCDS',
    price: Number(integerPart + '.' + fraction),
    currency: 'VND',
    unit: 'FUND_UNIT',
    effectiveAt: [year, month, day].join('-'),
    source,
  };
}

/**
 * Return the text of matching cells in their original column order. The caller
 * passes 'th' to read table headings or 'td' to read the values in a fund row.
 * Strip nested markup and normalize spaces, Vietnamese text and currency symbols
 * so a heading or price can be matched even when the HTML contains extra formatting.
 */
function readFundTableCells(html, tagName) {
  const cells = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}\\s*>`, 'gi');
  const values = [];
  for (const match of html.matchAll(cells)) {
    const plainText = match[1].replace(/<[^>]*>/g, ' ');
    const decodedText = plainText
      .replace(/&nbsp;|&#160;|&#xA0;/gi, ' ')
      .replace(/&#8363;|&#x20ab;/gi, '₫');
    const normalizedText = decodedText.normalize('NFC').replace(/\s+/g, ' ');
    values.push(normalizedText.trim());
  }
  return values;
}

/**
 * Write a validated NAV to the fund price cell identified by target.
 * Check the tab and its identifying label first (currently FUND in Fund!A1).
 * Return a skip reason for a layout mismatch, or the outcome of writing the NAV.
 */
function writeFundNav(spreadsheetId, target, price) {
  const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName(target.sheet);
  if (!sheet) return { status: 'skipped', reason: 'missing_fund_sheet' };
  if (sheet.getRange(target.headerCell).getDisplayValue().trim() !== target.headerText) {
    return { status: 'skipped', reason: 'unexpected_fund_header' };
  }

  return writeMarketPrice(spreadsheetId, sheet, target, target.priceCell, price);
}
