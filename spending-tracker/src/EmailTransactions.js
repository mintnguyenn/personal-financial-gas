/**
 * Map this bank's four-digit card suffixes to sheet tabs using Script Properties.
 * Return null if a card is missing, malformed or ambiguous within the bank.
 */
function getCardTabs(bank, properties) {
  const tabs = new Map();
  for (const [key, tab] of Object.entries(bank.cards)) {
    const suffix = properties[key]?.trim();
    if (!/^\d{4}$/.test(suffix) || tabs.has(suffix)) {
      console.warn(`Check ${key} in Script Properties. Each ${bank.name} card needs a distinct four-digit suffix.`);
      return null;
    }
    tabs.set(suffix, tab);
  }
  return tabs;
}

/**
 * Search Gmail one page at a time and yield { id, body } for each matching email.
 * Both time limits are in milliseconds, as returned by Date.now().
 */
function* findBankEmails(bank, startMs, endMs) {
  // Gmail searches in seconds. Include the whole second that contains startMs.
  const after = Math.floor(startMs / 1000) - 1;
  const before = Math.ceil(endMs / 1000);
  const query = `from:${bank.sender} after:${after} before:${before}`;
  const pageSize = 50;
  let offset = 0;

  while (true) {
    const threads = GmailApp.search(query, offset, pageSize);
    if (threads.length === 0) return;

    // Threads can include replies and messages outside the import window.
    const messages = GmailApp.getMessagesForThreads(threads).flat();
    for (const message of messages) {
      if (!matchesBankEmail(message, bank, startMs, endMs)) continue;
      yield { id: message.getId(), body: message.getPlainBody() };
    }

    if (threads.length < pageSize) return;
    offset += threads.length;
  }
}

/**
 * Add Imported and remove INBOX only for the Gmail message IDs confirmed in Sheets.
 * Other messages in the same conversation keep their labels.
 */
function markMessagesAsImported(messageIds) {
  const { labels } = Gmail.Users.Labels.list("me");
  const imported = labels.find(label => label.name === "Imported");
  if (!imported) throw new Error('Gmail label "Imported" not found.');

  // Gmail accepts up to 1,000 message IDs per batchModify request.
  const batchSize = 1000;
  for (let i = 0; i < messageIds.length; i += batchSize) {
    Gmail.Users.Messages.batchModify({
      ids: messageIds.slice(i, i + batchSize),
      addLabelIds: [imported.id],
      removeLabelIds: ["INBOX"],
    }, "me");
  }
}

/** Return true if the sender and subject match and the email arrived in [startMs, endMs). */
function matchesBankEmail(message, bank, startMs, endMs) {
  const receivedMs = message.getDate().getTime();
  if (receivedMs < startMs || receivedMs >= endMs) return false;
  if (message.getSubject() !== bank.subject) return false;

  // Gmail may return either an address or a display name followed by <address>.
  const from = message.getFrom();
  const address = from.match(/<([^>]+)>/)?.[1] ?? from;
  return address.trim().toLowerCase() === bank.sender;
}

/**
 * Match each email to a tab using the bank's map of card suffixes.
 * Return a map of Gmail IDs to { tab, transaction } and counts of skipped emails.
 */
function parseBankEmails(bank, emails, cardTabs) {
  const transactions = new Map();
  let excluded = 0;
  let unrouted = 0;

  for (const { id, body } of emails) {
    const transaction = parseTransaction(bank, body);
    if (!transaction) {
      excluded++;
      continue;
    }

    const tab = cardTabs.get(transaction.card);
    if (!tab) {
      unrouted++;
      continue;
    }

    transactions.set(id, { tab, transaction });
  }

  return { transactions, excluded, unrouted };
}

/**
 * Parse one plain-text email using the bank's field patterns and date format.
 * Return the transaction or null for incomplete emails and non-debit MSB notifications.
 */
function parseTransaction(bank, body) {
  // Normalize Vietnamese diacritics and whitespace before extracting the bank's fields.
  const text = body.normalize("NFC").replace(/\s+/g, " ").trim();
  const fields = {};
  for (const [name, pattern] of Object.entries(bank.fields)) {
    const value = text.match(pattern)?.[1] ?? "";
    fields[name] = value.trim();
  }

  if (!fields.cardSuffix || !fields.amount || !fields.time || !fields.merchant) {
    console.warn(`Unrecognized ${bank.name} email format.`);
    return null;
  }

  let amount = Number(fields.amount.replace(/,/g, ""));
  if (!Number.isFinite(amount)) return null;

  if (bank.name === "MSB") {
    // MSB reports purchases as negative changes to the card balance.
    if (amount >= 0) return null;
    amount = Math.abs(amount);
  }

  return {
    date: Utilities.parseDate(fields.time, TIME_ZONE, bank.dateFormat),
    card: fields.cardSuffix,
    merchant: fields.merchant,
    amount,
    description: fields.description ?? "",
  };
}
