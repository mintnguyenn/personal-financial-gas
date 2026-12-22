/**
 * Import inbox notifications without the Imported label for the selected days (UTC+7).
 * Use the transaction time when available and the email timestamp for account transfers.
 * Skip rows for known Gmail IDs. Once Sheets succeeds, add Imported and remove
 * INBOX on the individual messages for new and previously recorded transactions.
 *
 * If reading or parsing a bank's emails fails, save the other banks' transactions
 * before throwing an error that names the failed banks.
 */
function importTransactions() {
  const today = Utilities.formatDate(new Date(), TIME_ZONE, "dd/MM/yyyy");
  const endMs = Utilities.parseDate(today, TIME_ZONE, "dd/MM/yyyy").getTime();
  // Vietnam uses UTC+7 year-round, so consecutive midnights are 24 hours apart.
  const startMs = endMs - IMPORT_DAYS * 24 * 60 * 60 * 1000;

  const properties = PropertiesService.getScriptProperties().getProperties();
  const { batches, failedBanks } = collectTransactions(startMs, endMs, findBankEmails, properties);
  if (batches.size > 0) {
    writeTransactions(batches, properties.SPREADSHEET_ID?.trim());

    // Include stored IDs so a retry can finish a failed Gmail update.
    const messageIds = [...batches.values()].flatMap(batch => [...batch.keys()]);
    markMessagesAsImported(messageIds);
  }

  // Save the completed banks before reporting a failed import.
  if (failedBanks.length > 0) {
    throw new Error(`Could not finish reading notifications from ${failedBanks.join(", ")}.`);
  }
}

/** Read each sender and subject once, even when multiple formats share the same emails. */
function collectTransactions(startMs, endMs, readEmails, properties) {
  const batches = new Map();
  const failedBanks = [];
  const sources = new Map();

  for (const bank of BANKS) {
    const tabs = getTransactionTabs(bank, properties);
    if (!tabs) {
      failedBanks.push(bank.name);
      continue;
    }
    if (!tabs.size) continue;

    const key = `${bank.sender}|${bank.subject}`;
    if (!sources.has(key)) sources.set(key, []);
    sources.get(key).push({ bank, tabs });
  }

  const windowStart = new Date(startMs).toISOString();
  const windowEnd = new Date(endMs).toISOString();
  for (const formats of sources.values()) {
    const names = formats.map(({ bank }) => bank.name);
    const source = `${names.join(", ")} [${windowStart}, ${windowEnd})`;
    let result;
    try {
      const emails = readEmails(formats[0].bank, startMs, endMs);
      result = parseBankEmails(formats, emails);
    } catch (error) {
      // The original error can contain private email text.
      console.warn(`${source}: read failed (${error.name}).`);
      failedBanks.push(...names);
      continue;
    }

    const { transactions, excluded, unrouted } = result;
    for (const [messageId, { tab, transaction }] of transactions) {
      if (!batches.has(tab)) batches.set(tab, new Map());
      batches.get(tab).set(messageId, transaction);
    }

    console.log(
      `${source}: ${transactions.size} accepted, ${excluded} excluded, ${unrouted} unrouted.`
    );
  }

  return { batches, failedBanks };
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
      plans.push(prepareRows(spreadsheet, tab, transactions));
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
    console.log(`${tab}: ${rows.length} new rows, ${duplicates} duplicate IDs.`);
  }
}

/** Check the tab's headers and prepare a batch of new rows sorted by transaction time. */
function prepareRows(spreadsheet, tab, transactions) {
  const { headerRow, firstColumn } = SHEET_LAYOUT;
  const { layout } = BANKS.find(bank => Object.values(bank.tabs).includes(tab));
  const fields = Object.keys(layout.columns);
  const headers = Object.values(layout.columns);
  const sheet = spreadsheet.getSheetByName(tab);
  const lastRow = sheet ? sheet.getLastRow() : 0;

  // A new tab cannot deduplicate transactions already logged under the old name.
  const previous = PREVIOUS_TAB_NAMES[tab];
  if (previous && lastRow <= headerRow) {
    const oldSheet = spreadsheet.getSheetByName(previous);
    if (oldSheet && oldSheet.getLastRow() > headerRow) {
      const [oldHeaders] = oldSheet.getRange(headerRow, firstColumn, 1, headers.length + 1).getDisplayValues();
      // The original tab may still have its Card column during the rename.
      if (oldHeaders[1] === "Card") oldHeaders.splice(1, 1);
      const matches = headers.every((name, index) =>
        oldHeaders[index] === name || (name === "Category" && oldHeaders[index] === "Transaction")
      );
      if (matches) {
        throw new Error(`Rename "${previous}" to "${tab}" before importing to preserve existing message IDs.`);
      }
    }
  }

  if (lastRow > 0) {
    const headerRange = sheet.getRange(headerRow, firstColumn, 1, headers.length);
    const [actual] = headerRange.getDisplayValues();
    const valid = headers.every((name, index) => actual[index] === name);
    if (!valid) {
      const expected = headers.join(", ");
      throw new Error(`Unexpected headers in sheet "${sheet.getName()}". Expected ${expected}.`);
    }
  }

  const pending = new Map(transactions);
  let hasTotal = false;
  if (lastRow > headerRow) {
    const idColumn = firstColumn + fields.indexOf("messageId");
    const ids = sheet.getRange(headerRow + 1, idColumn, lastRow - headerRow, 1).getDisplayValues();
    for (const [id] of ids) {
      pending.delete(id.trim());
      if (pending.size === 0) break;
    }

    // A transaction named "Total" still has a message ID. Earlier totals close past periods.
    if (pending.size && !ids[ids.length - 1][0].trim()) {
      const label = sheet.getRange(lastRow, SHEET_LAYOUT.totalLabelColumn).getDisplayValue();
      hasTotal = label.trim() === SHEET_LAYOUT.totalLabel;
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
  return { sheet, tab, lastRow, hasTotal, rows, duplicates, layout, headers };
}

/** Append a batch above the final Total row, or below the last occupied row if there is no total. */
function appendRows(spreadsheet, plan) {
  const { headerRow, firstColumn } = SHEET_LAYOUT;
  const { tab, lastRow, rows, layout, headers } = plan;
  const sheet = plan.sheet || spreadsheet.insertSheet(tab);

  if (lastRow === 0) {
    sheet.getRange(SHEET_LAYOUT.dateRange).setNumberFormat("dd/MM/yyyy HH:mm");
    sheet.getRange(layout.amountRange).setNumberFormat("#,##0");
    sheet.getRangeList(layout.textRanges).setNumberFormat("@");
    sheet.setFrozenRows(headerRow);
    sheet.appendRow(headers);
  }

  let firstNewRow;
  if (plan.hasTotal) {
    // Move the whole row so Sheets keeps the user's formulas, notes and formatting.
    sheet.insertRowsBefore(lastRow, rows.length);
    firstNewRow = lastRow;
  } else {
    const usedRows = Math.max(lastRow, headerRow);
    const maxRows = sheet.getMaxRows();
    const extraRows = usedRows + rows.length - maxRows;
    if (extraRows > 0) sheet.insertRowsAfter(maxRows, extraRows);
    firstNewRow = usedRows + 1;
  }

  const destination = sheet.getRange(firstNewRow, firstColumn, rows.length, headers.length);
  destination.setValues(rows);
}
