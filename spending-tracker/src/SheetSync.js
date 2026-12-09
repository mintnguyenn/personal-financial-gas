/**
 * Import transactions from bank emails received during the selected days (UTC+7).
 * Use the transaction time from the email body for the recorded date.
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

/**
 * Check each bank's card settings before reading its emails in the time window.
 * Return failed bank names and transactions grouped by tab and Gmail ID.
 */
function collectTransactions(startMs, endMs, readEmails, properties) {
  const batches = new Map();
  const failedBanks = [];
  const windowStart = new Date(startMs).toISOString();
  const windowEnd = new Date(endMs).toISOString();

  for (const bank of BANKS) {
    const source = `${bank.name} [${windowStart}, ${windowEnd})`;
    const cardTabs = getCardTabs(bank, properties);
    if (!cardTabs) {
      failedBanks.push(bank.name);
      continue;
    }

    let result;
    try {
      // Finish reading this bank before merging any of its messages into the batch.
      const emails = readEmails(bank, startMs, endMs);
      result = parseBankEmails(bank, emails, cardTabs);
    } catch (error) {
      // The original error can contain private email text.
      console.warn(`${source}: read failed (${error.name}).`);
      failedBanks.push(bank.name);
      continue;
    }

    const { transactions, excluded, unrouted } = result;
    for (const [messageId, entry] of transactions) {
      const { tab, transaction } = entry;
      if (!batches.has(tab)) batches.set(tab, new Map());
      batches.get(tab).set(messageId, transaction);
    }

    console.log(
      `${source}: ${transactions.size} accepted, ${excluded} excluded, ${unrouted} unknown cards.`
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
  const { headerRow, firstColumn, headers, fields } = SHEET_LAYOUT;
  const sheet = spreadsheet.getSheetByName(tab);
  const lastRow = sheet ? sheet.getLastRow() : 0;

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
  if (lastRow > headerRow) {
    const idColumn = firstColumn + fields.indexOf("messageId");
    const ids = sheet.getRange(headerRow + 1, idColumn, lastRow - headerRow, 1).getDisplayValues();
    for (const [id] of ids) {
      pending.delete(id.trim());
      if (pending.size === 0) break;
    }
  }

  const rows = [];
  for (const [messageId, transaction] of pending) {
    // Escape leading equals signs so Sheets treats email text as literal text.
    const record = {
      ...transaction,
      merchant: transaction.merchant.replace(/^=/, "'="),
      description: transaction.description.replace(/^=/, "'="),
      messageId,
    };
    rows.push(fields.map(field => record[field]));
  }
  const dateIndex = fields.indexOf("date");
  rows.sort((a, b) => a[dateIndex] - b[dateIndex]);

  const duplicates = transactions.size - rows.length;
  return { sheet, tab, lastRow, rows, duplicates };
}

/** Initialize an empty tab if needed, then write the new rows below the last occupied row. */
function appendRows(spreadsheet, plan) {
  const { headerRow, firstColumn, headers } = SHEET_LAYOUT;
  const { tab, lastRow, rows } = plan;
  const sheet = plan.sheet || spreadsheet.insertSheet(tab);

  if (lastRow === 0) {
    sheet.getRange(SHEET_LAYOUT.dateRange).setNumberFormat("dd/MM/yyyy HH:mm");
    sheet.getRange(SHEET_LAYOUT.amountRange).setNumberFormat("#,##0");
    sheet.getRangeList(SHEET_LAYOUT.textRanges).setNumberFormat("@");
    sheet.setFrozenRows(headerRow);
    sheet.appendRow(headers);
  }

  // Account for the header just added to a previously empty tab.
  const usedRows = Math.max(lastRow, headerRow);
  const maxRows = sheet.getMaxRows();
  const extraRows = usedRows + rows.length - maxRows;
  if (extraRows > 0) sheet.insertRowsAfter(maxRows, extraRows);

  const destination = sheet.getRange(usedRows + 1, firstColumn, rows.length, headers.length);
  destination.setValues(rows);
}
