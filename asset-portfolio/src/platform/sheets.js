/**
 * Read the header and rows of a market price table in one Sheets request.
 * For example, reading Stock through row 10 returns the display text in K9:L10.
 * The first column identifies the holding and the last column contains its price.
 */
function readPriceTableThroughRow(sheet, layout, lastRow) {
  const firstCell = layout.labelColumn + layout.headerRow;
  const lastCell = layout.priceColumn + lastRow;
  return sheet.getRange(firstCell + ':' + lastCell).getDisplayValues();
}

/**
 * Return true when a row contains exactly the configured labels in order.
 * Ignore surrounding spaces, as a user may leave them in a header cell.
 */
function matchesTableHeader(row, expectedHeaders) {
  if (!row || row.length !== expectedHeaders.length) {
    return false;
  }
  return expectedHeaders.every((label, index) => {
    const cell = row[index];
    return typeof cell === 'string' && cell.trim() === label;
  });
}

/**
 * Write one numeric price after checking edit permission, merged cells and the
 * existing cell contents. When the layout allows it, a verified empty cell
 * can receive its first price.
 *
 * Return 'skipped' with a reason if the cell is unsuitable or already current.
 * Return 'updated' once the pending write is flushed to Sheets. An exception
 * during the write or flush gives 'unconfirmed' because the price may have been saved.
 */
function writeMarketPrice(spreadsheetId, sheet, layout, address, price) {
  const range = sheet.getRange(address);
  if (!range.canEdit()) {
    return { status: 'skipped', reason: 'target_permission_denied' };
  }

  const [mergedRange] = range.getMergedRanges();
  if (mergedRange && (mergedRange.getRow() !== range.getRow() ||
                      mergedRange.getColumn() !== range.getColumn())) {
    return { status: 'skipped', reason: 'target_not_merge_anchor' };
  }

  // An array formula in another cell can produce a value here. Reading both the entered
  // and calculated values also catches a formula result displayed as an empty string.
  const [cell] = readSheetRowCells(spreadsheetId, layout.sheet, address);
  const existingPrice = cell?.userEnteredValue?.numberValue;
  const isEmptyInput = layout.allowEmptyPrice && !hasSheetCellValue(cell) && range.isBlank();
  if (!Number.isFinite(existingPrice) && !isEmptyInput) {
    return { status: 'skipped', reason: 'target_not_numeric_input' };
  }
  if (existingPrice === price) return { status: 'skipped', reason: 'already_current' };

  try {
    range.setValue(price);
    SpreadsheetApp.flush();
    return { status: 'updated' };
  } catch {
    return { status: 'unconfirmed', reason: 'sheet_write_error' };
  }
}

/**
 * Read one row of cell data, such as A2:I2. By default this includes entered
 * and calculated values. A caller checking headers can also request display text.
 * The Sheets API omits trailing empty cells, so a blank row returns an empty array.
 */
function readSheetRowCells(spreadsheetId, sheetName, address, cellFields = 'userEnteredValue,effectiveValue') {
  const grid = Sheets.Spreadsheets.get(spreadsheetId, {
    ranges: [`'${sheetName}'!${address}`],
    fields: `sheets(properties(title),data(rowData(values(${cellFields}))))`,
  });
  const sheet = grid.sheets?.[0];
  if (sheet?.properties?.title !== sheetName) {
    throw new Error('Unexpected sheet in GridData');
  }
  return sheet.data?.[0]?.rowData?.[0]?.values ?? [];
}

/**
 * Return true if Sheets reports an entered or calculated value for this cell.
 * A formula returning an empty string occupies the cell even when it looks blank.
 */
function hasSheetCellValue(cell) {
  return Boolean(cell?.userEnteredValue || cell?.effectiveValue);
}
