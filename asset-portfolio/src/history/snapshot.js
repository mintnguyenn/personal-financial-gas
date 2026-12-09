/**
 * Identify an editor run or a clock event, including one fired at hour zero.
 * Other trigger events can also have a triggerUid, so use a generic label
 * when the event does not include the clock's hour.
 */
function getSnapshotRunType(event) {
  if (!event) {
    return 'Manual';
  }
  if (event.triggerUid && event.hour != null) {
    return 'Time-driven';
  }
  return 'Trigger';
}

/**
 * Under the snapshot's lock, refresh every enabled price before reading
 * Overview. Return the names of any incomplete modules so the execution log
 * explains a missing History row. Each module logs its own detailed reason.
 */
function refreshAndCaptureSnapshot(spreadsheetId, runType) {
  const reports = runPriceUpdates(spreadsheetId);
  const incompleteModules = [];
  for (const report of Object.values(reports)) {
    if (!isPriceRefreshConfirmed(report)) {
      incompleteModules.push(report.module);
    }
  }
  if (incompleteModules.length > 0) {
    return { status: 'skipped', reason: 'price_refresh_incomplete', incompleteModules };
  }
  return capturePortfolioSnapshot(spreadsheetId, runType);
}

/**
 * Capture the seven category balances and the portfolio total in one read.
 * The entry point holds the script lock until the History write is flushed.
 * Save runType next to the local capture time and return the destination
 * and timestamp in the report. Balances stay out of logs.
 */
function capturePortfolioSnapshot(spreadsheetId, runType) {
  const config = HISTORY_CONFIG;
  const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
  const overview = spreadsheet.getSheetByName(config.source.sheet);
  const history = spreadsheet.getSheetByName(config.target.sheet);
  if (!overview || !history) {
    return { status: 'skipped', reason: 'missing_snapshot_sheet' };
  }
  SpreadsheetApp.flush();
  const table = overview.getRange(config.source.range).getValues();
  const snapshot = readSnapshotValues(table, config);
  if (snapshot.reason) {
    return { status: 'skipped', ...snapshot };
  }
  const header = prepareHistoryHeader(spreadsheetId, history, config.target);
  if (header.reason) {
    return header;
  }

  const capturedAt = new Date();
  const localTimestamp = Utilities.formatDate(capturedAt, PORTFOLIO_CONFIG.timeZone, 'yyyy-MM-dd HH:mm:ss');
  const [day, time] = localTimestamp.split(' ');
  // Store a native date that displays the Vietnam calendar day in the destination spreadsheet.
  const dateCell = Utilities.parseDate(day, spreadsheet.getSpreadsheetTimeZone(), 'yyyy-MM-dd');
  const values = [dateCell, ...snapshot.values, time, runType];
  return appendSnapshotRow(spreadsheetId, history, header.firstColumn, values, { date: day, time });
}

/**
 * Read the History headers together. An older grid may end at Total, so
 * only request columns that exist. Return the first column for the append,
 * or a report if the base headers or the two run headers cannot be verified.
 */
function prepareHistoryHeader(spreadsheetId, sheet, layout) {
  const baseHeader = sheet.getRange(layout.headerRange);
  const firstColumn = baseHeader.getColumn();
  const baseWidth = baseHeader.getNumColumns();
  const headerWidth = baseWidth + layout.runHeaders.length;
  const capacity = sheet.getMaxColumns();
  const availableWidth = Math.min(headerWidth, capacity - firstColumn + 1);
  const header = baseHeader.offset(0, 0, 1, availableWidth);
  const address = header.getA1Notation();
  const cells = readSheetRowCells(spreadsheetId, sheet.getName(), address, 'formattedValue,effectiveValue');

  // The original table is identified by its visible headings. The two run
  // columns must contain the actual text labels written by the snapshot code.
  const baseLabels = cells.slice(0, baseWidth).map(cell => cell.formattedValue);
  if (!matchesTableHeader(baseLabels, layout.headers)) {
    return { status: 'skipped', reason: 'unexpected_history_header' };
  }
  const hasRunHeaders = layout.runHeaders.every((label, index) => {
    const cell = cells[baseWidth + index];
    return cell?.effectiveValue?.stringValue === label;
  });
  if (hasRunHeaders) {
    return { firstColumn };
  }

  try {
    if (!initializeHistoryRunHeaders(spreadsheetId, sheet, baseHeader, layout.runHeaders)) {
      return { status: 'skipped', reason: 'unexpected_history_run_columns' };
    }
  } catch {
    // A header write may already have succeeded. The next run rechecks the labels.
    return { status: 'failed', reason: 'history_run_header_error' };
  }
  return { firstColumn };
}

/**
 * Add the run labels immediately after Total on an older History sheet.
 * Return false if existing data, a merge or a protection blocks the change.
 */
function initializeHistoryRunHeaders(spreadsheetId, sheet, baseHeader, runHeaders) {
  const firstRunColumn = baseHeader.getLastColumn() + 1;
  if (sheet.getLastColumn() >= firstRunColumn) {
    return false;
  }
  const capacity = sheet.getMaxColumns();
  const missingColumns = firstRunColumn + runHeaders.length - 1 - capacity;
  if (missingColumns > 0) {
    sheet.insertColumnsAfter(capacity, missingColumns);
  }

  const header = sheet.getRange(baseHeader.getRow(), firstRunColumn, 1, runHeaders.length);
  if (historyWriteIssue(spreadsheetId, sheet.getName(), header, header.getA1Notation())) {
    return false;
  }
  header.setValues([runHeaders]);
  SpreadsheetApp.flush();
  return true;
}

/**
 * Read the already calculated VND values from the Overview table in History
 * column order. Return a reason instead of a partial snapshot if a label or a
 * number is missing. Zero is a valid balance for a category.
 */
function readSnapshotValues(table, config) {
  const [labelHeader, valueHeader] = config.source.headers;
  const [header, ...rows] = table;
  if (!header || header[0] !== labelHeader || header[1] !== valueHeader) {
    return { reason: 'unexpected_overview_header' };
  }

  const categories = config.target.headers.slice(1);
  if (rows.length !== categories.length) {
    return { reason: 'unexpected_overview_layout' };
  }
  const values = [];
  for (const [index, category] of categories.entries()) {
    const [label, value] = rows[index];
    // Overview uses TOTAL and History uses Total for the same portfolio value.
    if (typeof label !== 'string' || label.trim().toLowerCase() !== category.toLowerCase()) {
      return { reason: 'unexpected_overview_label', category };
    }
    if (!Number.isFinite(value)) {
      return { reason: 'invalid_overview_value', category };
    }
    values.push(value);
  }
  return { values };
}

/**
 * Append the date, eight VND amounts, capture time and run type. Write the
 * whole row at once and preserve earlier snapshots, even on the same day.
 */
function appendSnapshotRow(spreadsheetId, sheet, firstColumn, values, timestamp) {
  const nextRow = sheet.getLastRow() + 1;
  if (nextRow > sheet.getMaxRows()) {
    sheet.insertRowsAfter(nextRow - 1, 1);
  }
  const range = sheet.getRange(nextRow, firstColumn, 1, values.length);
  const address = range.getA1Notation();
  const sheetName = sheet.getName();
  const details = { ...timestamp, target: sheetName + '!' + address };
  const reason = historyWriteIssue(spreadsheetId, sheetName, range, address);
  if (reason) {
    return { ...details, status: 'skipped', reason };
  }

  try {
    range.setValues([values]);
    SpreadsheetApp.flush();
    return { ...details, status: 'recorded' };
  } catch {
    return { ...details, status: 'unconfirmed', reason: 'snapshot_write_error' };
  }
}

/**
 * Return the reason a History range cannot receive a header or snapshot, or
 * null if it is writable and empty. Check the underlying cell data last so
 * even an array formula displaying an empty string is treated as occupied.
 */
function historyWriteIssue(spreadsheetId, sheetName, range, address) {
  if (!range.canEdit() || range.isPartOfMerge()) {
    return 'history_row_not_editable';
  }
  if (!range.isBlank()) {
    return 'history_row_occupied';
  }
  const cells = readSheetRowCells(spreadsheetId, sheetName, address);
  if (cells.some(hasSheetCellValue)) {
    return 'history_row_occupied';
  }
  return null;
}
