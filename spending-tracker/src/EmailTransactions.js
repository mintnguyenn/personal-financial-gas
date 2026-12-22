/** Match full account numbers or four-digit card suffixes as text, including leading zeros. */
function getTransactionTabs(bank, properties) {
  const tabs = new Map();
  const numberPattern = bank.numberPattern ?? /^\d{4}$/;
  for (const [key, tab] of Object.entries(bank.tabs)) {
    const value = properties[key]?.trim() ?? "";
    if (!value && bank.optional) continue;
    if (!numberPattern.test(value) || tabs.has(value)) {
      console.warn(`Check ${key} in Script Properties. Invalid or duplicate value for ${bank.name}.`);
      return null;
    }
    tabs.set(value, tab);
  }
  return tabs;
}

/**
 * Search individual messages so a new reply never brings archived or imported mail back.
 * Both time limits are in milliseconds, as returned by Date.now().
 */
function* findBankEmails(bank, startMs, endMs) {
  // Gmail searches in seconds. Include the whole second that contains startMs.
  const after = Math.floor(startMs / 1000) - 1;
  const before = Math.ceil(endMs / 1000);
  const selfSent = bank.sender === "me";
  const filter = selfSent ? `from:me to:me subject:"${bank.subject}" -in:drafts` : `from:${bank.sender}`;
  const options = { q: `${filter} in:inbox -label:Imported after:${after} before:${before}` };
  let owner;

  while (true) {
    const { messages = [], nextPageToken } = Gmail.Users.Messages.list("me", options);
    if (selfSent && messages.length && !owner) {
      owner = Gmail.Users.getProfile("me").emailAddress.toLowerCase();
    }

    for (const { id } of messages) {
      const message = GmailApp.getMessageById(id);
      if (!message) continue;
      const receivedAt = message.getDate();
      if (receivedAt < startMs || receivedAt >= endMs) continue;
      if (!matchesBankEmail(message, bank, owner)) continue;
      yield { id, body: message.getPlainBody(), receivedAt };
    }

    if (!nextPageToken) return;
    options.pageToken = nextPageToken;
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

/** Verify the exact sender and subject before reading the body. */
function matchesBankEmail(message, bank, owner) {
  if (message.getSubject() !== bank.subject) return false;

  const from = emailAddress(message.getFrom());
  if (bank.sender !== "me") return from === bank.sender;
  return from === owner && emailAddress(message.getTo()) === owner && !message.isDraft();
}

// Gmail may return a bare address or a display name followed by <address>.
function emailAddress(header) {
  return (header.match(/<([^>]+)>/)?.[1] ?? header).trim().toLowerCase();
}

/** Parse each email once per matching format, stopping at the first recognized transaction. */
function parseBankEmails(formats, emails) {
  const transactions = new Map();
  let excluded = 0;
  let unrouted = 0;

  for (const { id, body, receivedAt } of emails) {
    let transaction;
    let tab;
    for (const { bank, tabs } of formats) {
      transaction = parseTransaction(bank, body, receivedAt);
      if (!transaction) continue;
      tab = tabs.get(transaction.card ?? transaction.account);
      break;
    }

    if (!transaction) excluded++;
    else if (!tab) unrouted++;
    else transactions.set(id, { tab, transaction });
  }

  return { transactions, excluded, unrouted };
}

/** Normalize the email before applying a custom parser or the bank's field patterns. */
function parseTransaction(bank, body, receivedAt) {
  const text = body.normalize("NFC").replace(/\s+/g, " ").trim();
  if (bank.parse) return bank.parse(text, receivedAt);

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

/** Card purchases include the merchant and the transaction time down to the second. */
function parseTechcombankCard(text) {
  const card = text.match(/^- VND [\d,]+ Thẻ \d \.{4} \.{4} (\d{4}) Chi tiêu: - VND (\d{1,3}(?:,\d{3})+|\d+) vào /);
  const details = text.match(/ vào (\d{2}\/\d{2}\/\d{4}) lúc (\d{2}:\d{2}:\d{2}) tại (.+?) Hạn mức khả dụng tạm tính:/);
  if (!card || !details) return null;

  const amount = Number(card[2].replace(/,/g, ""));
  if (!Number.isSafeInteger(amount) || amount <= 0) return null;
  return {
    card: card[1],
    amount,
    date: Utilities.parseDate(`${details[1]} ${details[2]}`, TIME_ZONE, "dd/MM/yyyy HH:mm:ss"),
    merchant: details[3],
    description: "",
  };
}

/** Use the email timestamp because account alerts omit the transaction time. */
function parseTechcombankTransfer(text, receivedAt) {
  const change = text.match(/^([+-]) VND (\d{1,3}(?:,\d{3})+|\d+) Tài khoản: (\d+) Số dư:/);
  const details = text.match(/ Số dư: VND (-?(?:\d{1,3}(?:,\d{3})+|\d+))(?: (.*))?$/);
  if (!change || !details) return null;

  const amount = Number(change[2].replace(/,/g, ""));
  const balance = Number(details[1].replace(/,/g, ""));
  if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(balance)) return null;
  return {
    date: receivedAt,
    account: change[3],
    description: details[2] ?? "",
    moneyIn: change[1] === "+" ? amount : "",
    moneyOut: change[1] === "-" ? amount : "",
    balance,
  };
}
