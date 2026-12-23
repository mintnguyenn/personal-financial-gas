/**
 * Import inbox notifications without the Imported label in a rolling window ending now.
 * Trash self-sent TCB-Transaction notifications that match no configured tab.
 * Use the transaction time when available and the email timestamp for account transfers.
 * Skip rows for known Gmail IDs. Once Sheets succeeds, add Imported and remove
 * INBOX on the individual messages for new and previously recorded transactions.
 *
 * If reading or parsing a bank's emails fails, save the other banks' transactions
 * before throwing an error that names the failed banks.
 */
function importTransactions() {
  // Overlap runs so a delayed or missed trigger does not leave a gap.
  const endMs = Date.now();
  const startMs = endMs - 7 * 24 * 60 * 60 * 1000;

  const properties = PropertiesService.getScriptProperties().getProperties();
  const { batches, failedBanks, trashIds } = collectTransactions(properties, startMs, endMs);
  if (batches.size) writeTransactions(batches, properties.SPREADSHEET_ID?.trim());
  updateInbox(batches, trashIds);

  // Save the completed banks before reporting a failed import.
  if (failedBanks.length > 0) {
    throw new Error(`Could not finish reading notifications from ${failedBanks.join(", ")}.`);
  }
}

/** Check all destination tabs under one lock, then write each batch to its tab. */
function writeTransactions(batches, spreadsheetId) {
  if (!spreadsheetId) throw new Error("Missing SPREADSHEET_ID in Script Properties.");
  if (!/^[a-zA-Z0-9_-]+$/.test(spreadsheetId)) {
    throw new Error("Invalid SPREADSHEET_ID. Use the spreadsheet ID.");
  }

  const plans = [];
  const lock = LockService.getScriptLock();
  lock.waitLock(30 * 1000);

  try {
    const spreadsheet = SpreadsheetApp.openById(spreadsheetId);
    for (const [tab, transactions] of batches) {
      plans.push(prepareSheetWrite(spreadsheet, tab, transactions));
    }

    // A bad header on the last tab must stop the import before the first write.
    for (const plan of plans) {
      if (plan.rows.length > 0) appendRows(spreadsheet, plan);
    }
  } finally {
    // Flush partial writes before another run reads IDs. Release the lock even if flush fails.
    try {
      SpreadsheetApp.flush();
    } finally {
      lock.releaseLock();
    }
  }

  for (const { tab, rows, duplicates } of plans) {
    console.log(`${tab.name}: ${rows.length} new rows, ${duplicates} duplicate IDs.`);
  }
}

/** Read only headers and message IDs unless the last row might be a total. */
function prepareSheetWrite(spreadsheet, tab, transactions) {
  const { headerRow, firstColumn } = SHEET_LAYOUT;
  const sheet = spreadsheet.getSheetByName(tab.name);
  const lastRow = sheet?.getLastRow() ?? 0;
  const fields = Object.keys(tab.layout.columns);
  const headers = Object.values(tab.layout.columns);

  if (tab.previousName && lastRow <= headerRow) {
    checkPreviousTab(spreadsheet, tab, headers);
  }
  if (lastRow > 0) {
    const [actual] = sheet.getRange(headerRow, firstColumn, 1, headers.length).getDisplayValues();
    if (headers.some((name, index) => actual[index] !== name)) {
      throw new Error(`Unexpected headers in sheet "${tab.name}". Expected ${headers.join(", ")}.`);
    }
  }

  // Keep the original batch intact so Gmail retries still label previously recorded IDs.
  const pending = new Map(transactions);
  let hasTotal = false;
  if (lastRow > headerRow) {
    const idColumn = firstColumn + fields.indexOf("messageId");
    const ids = sheet.getRange(headerRow + 1, idColumn, lastRow - headerRow, 1).getDisplayValues();
    for (const [id] of ids) {
      pending.delete(id.trim());
      if (!pending.size) break;
    }
    if (pending.size && !ids[ids.length - 1][0].trim()) {
      hasTotal = isTotalRow(sheet, lastRow, fields, tab.layout.totalFields);
    }
  }

  const rows = [];
  for (const [messageId, transaction] of pending) {
    const record = { ...transaction, category: "", messageId };
    rows.push(fields.map(field => {
      const value = record[field];
      // Keep email text beginning with "=" literal in Sheets.
      return typeof value === "string" ? value.replace(/^=/, "'=") : value;
    }));
  }
  const dateIndex = fields.indexOf("date");
  rows.sort((a, b) => a[dateIndex] - b[dateIndex]);

  const duplicates = transactions.size - rows.length;
  return { sheet, tab, lastRow, hasTotal, rows, duplicates, headers };
}

/** A new tab would lose duplicate protection if its IDs still live under the previous name. */
function checkPreviousTab(spreadsheet, tab, headers) {
  const { firstColumn, headerRow } = SHEET_LAYOUT;
  const previous = spreadsheet.getSheetByName(tab.previousName);
  if (!previous || previous.getLastRow() <= headerRow) return;

  // Older tabs may also have Card and Transaction columns.
  const oldWidth = Object.keys(CARD_LAYOUT.columns).length + 1;
  const width = Math.min(previous.getMaxColumns() - firstColumn + 1, oldWidth);
  const [oldHeaders] = previous.getRange(headerRow, firstColumn, 1, width).getDisplayValues();
  if (oldHeaders[1] === "Card") oldHeaders.splice(1, 1);
  if (tab.layout === MSB_MDIGI_LAYOUT && ["Transaction", "Category"].includes(oldHeaders[3])) {
    oldHeaders.splice(3, 1);
  }
  const matches = headers.every((name, index) =>
    oldHeaders[index] === name || (name === "Category" && oldHeaders[index] === "Transaction")
  );
  if (matches) {
    throw new Error(`Rename "${tab.previousName}" to "${tab.name}" before importing to preserve existing message IDs.`);
  }
}

/** Only the last row without a message ID can be the open statement's total. */
function isTotalRow(sheet, row, fields, totalFields) {
  const { firstColumn, totalLabelColumn, totalLabel } = SHEET_LAYOUT;
  const [formulas] = sheet.getRange(row, firstColumn, 1, fields.length).getFormulas();
  if (totalFields.some(field => /\bSUM\s*\(/i.test(formulas[fields.indexOf(field)]))) return true;
  return sheet.getRange(row, totalLabelColumn).getDisplayValue().trim() === totalLabel;
}

function appendRows(spreadsheet, plan) {
  const { headerRow, firstColumn, dateRange } = SHEET_LAYOUT;
  const { tab, lastRow, rows, headers, hasTotal } = plan;
  const { layout } = tab;
  const sheet = plan.sheet ?? spreadsheet.insertSheet(tab.name);

  if (lastRow === 0) {
    sheet.getRange(dateRange).setNumberFormat("dd/MM/yyyy HH:mm");
    sheet.getRange(layout.amountRange).setNumberFormat("#,##0");
    sheet.getRangeList(layout.textRanges).setNumberFormat("@");
    sheet.setFrozenRows(headerRow);
    sheet.appendRow(headers);
  }

  const firstNewRow = hasTotal ? lastRow : Math.max(lastRow, headerRow) + 1;
  if (hasTotal) {
    // Move the entire row, preserving formulas, formatting and notes.
    sheet.insertRowsBefore(lastRow, rows.length);
  } else {
    const maxRows = sheet.getMaxRows();
    const extraRows = firstNewRow + rows.length - 1 - maxRows;
    if (extraRows > 0) sheet.insertRowsAfter(maxRows, extraRows);
  }

  if (layout.columns.category && lastRow > 0) {
    const column = firstColumn + headers.indexOf(layout.columns.category);
    copyCategoryDropdown(sheet, column, firstNewRow, rows.length);
  }

  const destination = sheet.getRange(firstNewRow, firstColumn, rows.length, headers.length);
  // Inserted rows can inherit bold text from the total below.
  if (hasTotal) destination.setFontWeight("normal");
  destination.setValues(rows);
}

/** Copy the chip rule without copying the category selected on the first transaction. */
function copyCategoryDropdown(sheet, column, firstRow, count) {
  const templateRow = SHEET_LAYOUT.headerRow + 1;
  const firstTarget = Math.max(firstRow, templateRow + 1);
  const endRow = firstRow + count;
  if (firstTarget >= endRow) return;

  const template = sheet.getRange(templateRow, column);
  if (!template.getDataValidation()) return;

  // copyTo uses only the top-left cell of its destination.
  for (let row = firstTarget; row < endRow; row++) {
    template.copyTo(sheet.getRange(row, column), SpreadsheetApp.CopyPasteType.PASTE_DATA_VALIDATION, false);
  }
}
