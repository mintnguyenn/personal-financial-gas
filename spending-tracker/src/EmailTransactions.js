/** Read each mailbox source once. Discard partial results if reading or parsing fails. */
function collectTransactions(properties, startMs, endMs) {
  const batches = new Map();
  const trashIds = [];
  const failedBanks = [];

  for (const source of getEmailSources()) {
    const formats = [];
    let trashUnmatched = source.trashUnmatched;
    for (const format of source.formats) {
      const tabs = getTransactionTabs(format, properties, source.optional);
      if (!tabs) {
        // Invalid card settings must not discard card alerts while transfers still import.
        failedBanks.push(format.name);
        trashUnmatched = false;
      } else if (tabs.size) {
        formats.push({ name: format.name, parse: format.parse, tabs });
      }
    }
    if (!formats.length) continue;

    const names = formats.map(format => format.name);
    let result;
    try {
      const emails = findBankEmails(source, startMs, endMs);
      result = parseBankEmails(formats, emails);
    } catch (error) {
      // The original error may contain private message text.
      console.warn(`${names.join(", ")}: read failed (${error.name}).`);
      failedBanks.push(...names);
      continue;
    }

    let accepted = 0;
    for (const [tab, transactions] of result.batches) {
      batches.set(tab, transactions);
      accepted += transactions.size;
    }
    if (trashUnmatched) trashIds.push(...result.unmatchedIds);
    console.log(`${names.join(", ")}: ${accepted} accepted, ${result.excluded} excluded, ${result.unrouted} unrouted.`);
  }

  return { batches, trashIds, failedBanks };
}

/** Keep suffixes and account numbers as strings, including leading zeros. */
function getTransactionTabs(format, properties, optional) {
  const tabs = new Map();
  const pattern = format.numberPattern ?? /^\d{4}$/;
  for (const [key, tab] of Object.entries(format.tabs)) {
    const number = properties[key]?.trim();
    if (!number && optional) continue;
    if (!number || !pattern.test(number) || tabs.has(number)) {
      console.warn(`Check ${key} in Script Properties. Invalid or duplicate value for ${format.name}.`);
      return null;
    }
    tabs.set(number, tab);
  }
  return tabs;
}

/** Use message IDs throughout so changing one notification never affects its thread. */
function* findBankEmails(source, startMs, endMs) {
  // Gmail searches in seconds. Check the exact millisecond boundaries below.
  const after = Math.floor(startMs / 1000) - 1;
  const before = Math.ceil(endMs / 1000);
  const selfSent = source.sender === "me";
  const from = selfSent ? "from:me to:me" : `from:${source.sender}`;
  const subjects = source.subjects.map(subject => `subject:"${subject}"`);
  const subjectFilter = subjects.length === 1 ? subjects[0] : `{${subjects.join(" ")}}`;
  const { messages = [] } = Gmail.Users.Messages.list("me", {
    q: `${from} ${subjectFilter} -in:drafts in:inbox -label:Imported after:${after} before:${before}`,
    maxResults: 500,
  });
  if (!messages.length) return;

  const sender = selfSent ? Gmail.Users.getProfile("me").emailAddress.toLowerCase() : source.sender;
  for (const { id } of messages) {
    const message = GmailApp.getMessageById(id);
    if (!message) continue;

    const receivedAt = message.getDate();
    if (receivedAt < startMs || receivedAt >= endMs) continue;
    if (!source.subjects.includes(message.getSubject())) continue;
    if (emailAddress(message.getFrom()) !== sender) continue;
    if (selfSent && (emailAddress(message.getTo()) !== sender || message.isDraft())) continue;
    yield { id, body: message.getPlainBody(), receivedAt };
  }
}

// Gmail may return a bare address or a display name followed by <address>.
function emailAddress(header) {
  return (header.match(/<([^>]+)>/)?.[1] ?? header).trim().toLowerCase();
}

/** Group by destination, then by Gmail ID. Only unmatched phone notifications go to Trash. */
function parseBankEmails(formats, emails) {
  const batches = new Map();
  const unmatchedIds = new Set();
  let excluded = 0;
  let unrouted = 0;

  for (const { id, body, receivedAt } of emails) {
    const text = body.normalize("NFC").replace(/\s+/g, " ").trim();
    let transaction;
    let tab;
    for (const format of formats) {
      transaction = format.parse(text, receivedAt);
      if (!transaction) continue;
      tab = format.tabs.get(transaction.card ?? transaction.account);
      break;
    }

    if (!tab) {
      if (transaction) unrouted++;
      else excluded++;
      unmatchedIds.add(id);
      continue;
    }
    if (!batches.has(tab)) batches.set(tab, new Map());
    batches.get(tab).set(id, transaction);
  }

  return { batches, unmatchedIds, excluded, unrouted };
}

/** Update individual messages only after all sheet writes have finished. */
function updateInbox(batches, trashIds) {
  if (batches.size) {
    const { labels } = Gmail.Users.Labels.list("me");
    const imported = labels.find(label => label.name === "Imported");
    if (!imported) throw new Error('Gmail label "Imported" not found.');

    // Include known IDs to finish interrupted imports. Gmail accepts up to 1,000 IDs per call.
    const messageIds = [...batches.values()].flatMap(batch => [...batch.keys()]);
    const batchSize = 1000;
    for (let i = 0; i < messageIds.length; i += batchSize) {
      Gmail.Users.Messages.batchModify({
        ids: messageIds.slice(i, i + batchSize),
        addLabelIds: [imported.id],
        removeLabelIds: ["INBOX"],
      }, "me");
    }
  }

  for (const id of trashIds) Gmail.Users.Messages.trash("me", id);
}
