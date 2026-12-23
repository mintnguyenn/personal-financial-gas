const { test } = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const {
  setup, message, selfSent, start, dayMs, end, scriptProperties,
  allProperties, msbBody, onlineBody, vibBody, tcbCard, tcbAccount,
} = require("./support.cjs");

test("Gmail searches once and respects the exact [start, end) window", () => {
  const source = { sender: "bank@example.com", subjects: ["Notification"] };
  const messages = [
    message(source, "too early", msbBody, start - 1),
    message(source, "first", msbBody, start),
    message(source, "too late", msbBody, end),
    message(source, "reply", msbBody, start, { getFrom: () => "another@example.com" }),
    message(source, "other subject", msbBody, start, { getSubject: () => "Re: Notification" }),
    message(source, "last", msbBody, end - 1, { getFrom: () => source.sender }),
  ];
  const after = Math.floor(start / 1000) - 1;
  const before = Math.ceil(end / 1000);
  const { app, searches } = setup({}, { [source.sender]: [messages] });
  const ids = Array.from(app.findBankEmails(source, start, end), email => email.id);
  assert.deepEqual(ids, ["first", "last"]);
  assert.deepEqual(searches, [
    `from:${source.sender} subject:"Notification" -in:drafts in:inbox -label:Imported after:${after} before:${before}`,
  ]);
});

test("self-sent notifications require the mailbox owner on both sides of each message", () => {
  const owner = "owner@example.com";
  const source = { sender: "me", subjects: ["TCB-Transaction"] };
  const notice = (id, overrides = {}) => message(source, id, "text", start, {
    getFrom: () => `Owner <${owner.toUpperCase()}>`,
    getTo: () => owner,
    isDraft: () => false,
    ...overrides,
  });
  const thread = [
    notice("ok"),
    notice("quoted", { getTo: () => `"Owner, Name" <${owner}>` }),
    notice("other sender", { getFrom: () => "other@example.com" }),
    notice("other recipient", { getTo: () => "other@example.com" }),
    notice("other subject", { getSubject: () => "Re: TCB-Transaction" }),
    notice("draft", { isDraft: () => true }),
  ];
  const { app, searches } = setup({}, { me: [thread] });
  const ids = Array.from(app.findBankEmails(source, start, end), email => email.id);
  assert.deepEqual(ids, ["ok", "quoted"]);
  assert.ok(searches[0].startsWith('from:me to:me subject:"TCB-Transaction" -in:drafts in:inbox -label:Imported '));
});

test("a transfer still in the inbox after a label failure retries from its stored ID", () => {
  const sheets = {};
  const mail = { me: [[selfSent("transfer", tcbAccount)]] };
  const { app, updatedIds } = setup(sheets, mail, allProperties);
  const update = app.Gmail.Users.Messages.batchModify;
  app.Gmail.Users.Messages.batchModify = () => { throw new Error("label update failed"); };
  assert.throws(() => app.importTransactions(), /label update failed/);

  app.Gmail.Users.Messages.batchModify = update;
  app.importTransactions();
  const sheet = sheets["TCB Account 1"];
  assert.equal(sheet.writes, 1);
  assert.deepEqual(sheet.reads.at(-1), { row: 2, column: 6, height: 1, width: 1 });
  assert.deepEqual(updatedIds, [["transfer"]]);
});

test("only unmatched self-sent TCB-Transaction messages go to Trash", () => {
  const mail = { me: [[
    selfSent("card", tcbCard),
    selfSent("transfer", tcbAccount),
    selfSent("other-card", tcbCard.replace("0001", "9999")),
    selfSent("other-account", tcbAccount.replace("1234560001", "9999990001")),
    selfSent("unknown", "New notification format"),
    selfSent("unknown", "New notification format"),
    selfSent("offer", "Ưu đãi mới"),
    { ...selfSent("reply", "text"), getSubject: () => "Re: TCB-Transaction" },
    { ...selfSent("other", "text"), getFrom: () => "other@example.com" },
    { ...selfSent("draft", "text"), isDraft: () => true },
    { ...selfSent("imported", "text"), labels: new Set(["INBOX", "Imported"]) },
  ]] };
  const { app, msb, vib, updatedIds, trashedIds } = setup({}, mail, allProperties);
  mail[msb.sender] = [[message(msb, "unrecognized", "text")]];
  mail[vib.sender] = [[message(vib, "other-vib", vibBody.replace("5678", "1234"))]];

  app.importTransactions();
  app.importTransactions();
  assert.deepEqual(trashedIds, ["other-card", "other-account", "unknown", "offer"]);
  assert.deepEqual(updatedIds, [["card", "transfer"]]);
});

test("unrecognized phone notifications go to Trash without opening Sheets or applying Imported", () => {
  const mail = { me: [[
    selfSent("incomplete", tcbCard.replace("21:05:42", "")),
    selfSent("amount", tcbAccount.replace("23,456", "23,45")),
    selfSent("notice", "Thông báo mới"),
  ]] };
  const { app, events, trashedIds } = setup({}, mail, allProperties);
  app.importTransactions();
  assert.deepEqual(trashedIds, ["incomplete", "amount", "notice"]);
  assert.deepEqual(events, []);
});

test("a failed label update postpones Trash until the sheet and Gmail agree", () => {
  const sheets = {};
  const mail = { me: [[selfSent("card", tcbCard), selfSent("other", "unknown")]] };
  const { app, updatedIds, trashedIds } = setup(sheets, mail, allProperties);
  const messages = app.Gmail.Users.Messages;
  const update = messages.batchModify;
  messages.batchModify = () => { throw new Error("label update failed"); };

  assert.throws(() => app.importTransactions(), /label update failed/);
  assert.deepEqual(trashedIds, []);
  messages.batchModify = update;
  app.importTransactions();
  assert.equal(sheets["TCB Everyday"].writes, 1);
  assert.deepEqual(updatedIds, [["card"]]);
  assert.deepEqual(trashedIds, ["other"]);
});

test("a failed Techcombank read leaves unmatched messages for a retry", () => {
  const mail = { me: [[
    selfSent("unmatched", "text"),
    { ...selfSent("failed", tcbCard), getPlainBody() { throw new Error("Read failed"); } },
  ]] };
  const { app, trashedIds } = setup({}, mail, allProperties);
  assert.throws(() => app.importTransactions(), /TCB Card/);
  assert.deepEqual(trashedIds, []);
});

test("Techcombank is optional and supports a single configured card or account", () => {
  const makeMail = () => ({ me: [[selfSent("card", tcbCard), selfSent("transfer", tcbAccount + " " + tcbCard)]] });
  const idle = setup({}, makeMail());
  idle.app.importTransactions();
  assert.ok(idle.searches.every(query => !query.startsWith("from:me ")));
  for (const [key, value, tab, id] of [
    ["TCB_EVERYDAY", "0001", "TCB Everyday", "card"],
    ["TCB_ACCOUNT_2", " 1234560001 ", "TCB Account 2", "transfer"],
  ]) {
    const sheets = {};
    const { app, updatedIds, trashedIds } = setup(sheets, makeMail(), { ...scriptProperties, [key]: value });
    app.importTransactions();
    assert.deepEqual(Object.keys(sheets), [tab]);
    assert.deepEqual(updatedIds, [[id]]);
    assert.deepEqual(trashedIds, [id === "card" ? "transfer" : "card"]);
  }
});

test("Techcombank rejects account suffixes, non-digits and duplicate account numbers", () => {
  for (const invalid of ["0001", "1234X60001", allProperties.TCB_ACCOUNT_2]) {
    const mail = { me: [[selfSent("transfer", tcbAccount)]] };
    const { app, events, trashedIds } = setup({}, mail, { ...allProperties, TCB_ACCOUNT_1: invalid });
    assert.throws(() => app.importTransactions(), /TCB Transfer/);
    assert.deepEqual(events, []);
    assert.deepEqual(trashedIds, []);
  }
});

test("duplicate Techcombank card settings do not block transfers", () => {
  const sheets = {};
  const mail = { me: [[selfSent("card", tcbCard), selfSent("transfer", tcbAccount)]] };
  const { app, updatedIds, trashedIds } = setup(sheets, mail, { ...allProperties, TCB_SPARK: "0001" });
  assert.throws(() => app.importTransactions(), /TCB Card/);
  assert.deepEqual(trashedIds, []);
  assert.deepEqual(Object.keys(sheets), ["TCB Account 1"]);
  assert.deepEqual(updatedIds, [["transfer"]]);
});

test("six-hour runs include today's mail and pick up messages at the cutoff exactly once", () => {
  const sheets = {};
  const mail = {};
  const { app, msb, searches, updatedIds } = setup(sheets, mail);
  const now = app.Date.now();
  const windowStart = now - vm.runInContext("7", app) * dayMs;
  mail[msb.sender] = [[
    message(msb, "before", msbBody, windowStart - 1),
    message(msb, "first", msbBody, windowStart),
    message(msb, "today", msbBody, now - 1),
    message(msb, "cutoff", msbBody, now),
  ]];

  app.importTransactions();

  assert.ok(searches[0].includes(`before:${now / 1000}`));
  assert.deepEqual(updatedIds, [["first", "today"]]);

  app.Date.now = () => now + 6 * 60 * 60 * 1000;
  app.importTransactions();
  assert.deepEqual(updatedIds, [["first", "today"], ["cutoff"]]);
  const rows = sheets["MSB mDigi"].rows.slice(1);
  assert.deepEqual(rows.map(row => row[3]), ["first", "today", "cutoff"]);
  assert.equal(rows[0][0].toISOString(), "2026-12-01T02:30:00.000Z");
});

test("importTransactions leaves Sheets idle when no messages match", () => {
  const { app, events } = setup({});
  app.importTransactions();
  assert.deepEqual(events, []);
});

test("only unimported inbox messages are opened, including in a mixed thread", () => {
  const mail = {};
  const { app, msb, updatedIds, events } = setup({}, mail);
  const fresh = message(msb, "fresh", msbBody);
  mail[msb.sender] = [[
    message(msb, "archived", msbBody, start, { labels: new Set() }),
    message(msb, "returned", msbBody, start, { labels: new Set(["INBOX", "Imported"]) }),
    fresh,
  ]];
  const opened = [];
  const getMessage = app.GmailApp.getMessageById;
  app.GmailApp.getMessageById = id => {
    opened.push(id);
    return getMessage(id);
  };
  app.importTransactions();
  assert.deepEqual(opened, ["fresh"]);
  assert.deepEqual(updatedIds, [["fresh"]]);
  assert.deepEqual([...fresh.labels], ["Imported"]);

  // Moving an imported message back to the inbox must not trigger a second import.
  fresh.labels.add("INBOX");
  events.length = 0;
  app.importTransactions();
  assert.deepEqual(opened, ["fresh"]);
  assert.deepEqual(events, []);
});

test("only imported messages change labels, even in a mixed thread", () => {
  const mail = {};
  const { app, msb, vib, events, updatedIds } = setup({}, mail);
  const mixed = [
    message(msb, "a", msbBody),
    message(msb, "b", onlineBody),
    message(msb, "future", msbBody, start + dayMs),
    message(msb, "invalid", "unrecognized"),
    message(msb, "reply", msbBody, start, { getSubject: () => "Re: Notification" }),
  ];
  const purchase = [message(vib, "c", vibBody)];
  mail[msb.sender] = [
    [message(msb, "zero", msbBody.replace("-12,345", "+0"))],
    mixed,
    [message(msb, "unknown", msbBody.replace("0001", "0000"))],
  ];
  mail[vib.sender] = [[message(vib, "bad", "unrecognized")], purchase];

  app.importTransactions();

  assert.deepEqual(events, ["lock", "open", "flush", "unlock", "labels", "update"]);
  assert.deepEqual(updatedIds, [["a", "b", "c"]]);
});

test("Gmail looks up Imported once and updates at most 1000 message IDs per request", () => {
  const mail = {};
  const { app, msb, vib, events, updatedIds } = setup({}, mail, allProperties);
  const ids = Array.from({ length: 1001 }, (_, i) => String(i));
  mail[msb.sender] = ids.slice(0, 500).map(id => [message(msb, id, msbBody)]);
  mail[vib.sender] = ids.slice(500, 1000).map(id => [message(vib, id, vibBody)]);
  mail.me = [[selfSent(ids[1000], tcbCard)]];

  app.importTransactions();

  assert.deepEqual(events.slice(4), ["labels", "update", "update"]);
  assert.deepEqual(updatedIds.map(batch => batch.length), [1000, 1]);
  assert.deepEqual(updatedIds.flat(), ids);
});

test("equal card suffixes at different banks route independently", () => {
  const sheets = {};
  const mail = {};
  const { app, msb, vib } = setup(sheets, mail, { ...scriptProperties, VIB_SUPERCARD: "0001" });
  mail[msb.sender] = [[message(msb, "1", onlineBody), message(msb, "1", onlineBody)]];
  mail[vib.sender] = [[message(vib, "2", vibBody.replace("12345678", "12340001"))]];
  app.importTransactions();
  assert.equal(sheets["MSB Online"].rows.length, 2);
  assert.equal(sheets["MSB Online"].rows[1][4], "1");
  assert.equal(sheets["VIB SuperCard"].rows[1][4], "2");
});

test("MSB credits, including card repayments, reduce the total and stay deleted after labeling", () => {
  const sheets = {};
  const mail = {};
  const { app, msb, updatedIds, searches } = setup(sheets, mail);
  const payment = { ...msb, subjects: ["Biến động thanh toán thẻ tín dụng"] };
  const credit = msbBody.replace("-12,345", "+2,000");
  mail[msb.sender] = [[
    message(msb, "purchase", msbBody),
    message(payment, "cashback", credit.replace("Cafe", "Cashback")),
    message(payment, "repayment", credit.replace("Cafe", "Card payment")),
    message(payment, "refund", onlineBody.replace("-12,345", "+500")),
    message(payment, "reply", credit, start, { getSubject: () => "Re: Biến động thanh toán thẻ tín dụng" }),
  ]];

  app.importTransactions();

  assert.equal(searches.filter(q => q.startsWith(`from:${msb.sender} `)).length, 1);
  assert.ok(searches[0].includes('{subject:"Biến động chi tiêu thẻ tín dụng" subject:"Biến động thanh toán thẻ tín dụng"}'));
  const rows = sheets["MSB mDigi"].rows;
  assert.deepEqual(rows.slice(1).map(row => row.slice(1)), [
    ["Cafe", 12345, "purchase"],
    ["Cashback", -2000, "cashback"],
    ["Card payment", -2000, "repayment"],
  ]);
  assert.deepEqual(sheets["MSB Online"].rows[1].slice(1), ["Cafe", -500, "", "refund"]);
  assert.deepEqual(updatedIds, [["purchase", "cashback", "repayment", "refund"]]);

  rows.pop();
  app.importTransactions();
  assert.deepEqual(rows.slice(1).map(row => row[3]), ["purchase", "cashback"]);
  assert.equal(updatedIds.length, 1);
});

test("MSB routing follows the current Script Properties and preserves leading zeros", () => {
  const sheets = {};
  const mail = {};
  const properties = { ...scriptProperties, MSB_MDIGI: " 0042 ", MSB_ONLINE: "0001" };
  const { app, msb, updatedIds } = setup(sheets, mail, properties);
  mail[msb.sender] = [[
    message(msb, "online", msbBody),
    message(msb, "spending", msbBody.replace("0001", "0042")),
    message(msb, "unknown", onlineBody),
  ]];

  app.importTransactions();

  assert.equal(sheets["MSB Online"].rows[1][4], "online");
  assert.equal(sheets["MSB mDigi"].rows[1][3], "spending");
  assert.deepEqual(updatedIds, [["online", "spending"]]);
});

test("missing, invalid or duplicate MSB suffixes leave MSB untouched and still import VIB", () => {
  for (const invalid of [undefined, "", "123", "12345", "abcd", " 0001 "]) {
    const sheets = {};
    const mail = {};
    const properties = { ...scriptProperties, MSB_ONLINE: invalid };
    const { app, msb, vib, updatedIds } = setup(sheets, mail, properties);
    mail[msb.sender] = [[message(msb, "msb", msbBody)]];
    mail[vib.sender] = [[message(vib, "vib", vibBody)]];

    assert.throws(() => app.importTransactions(), /notifications from MSB/);
    assert.deepEqual(Object.keys(sheets), ["VIB SuperCard"]);
    assert.deepEqual(updatedIds, [["vib"]]);
  }
});

test("only the configured VIB card is written and labeled", () => {
  const sheets = {};
  const mail = {};
  const properties = { ...scriptProperties, VIB_SUPERCARD: " 0007 " };
  const { app, vib, updatedIds } = setup(sheets, mail, properties);
  mail[vib.sender] = [[
    message(vib, "other-card", vibBody),
    message(vib, "supercard", vibBody.replace("12345678", "12340007")),
  ]];

  app.importTransactions();

  assert.deepEqual(sheets["VIB SuperCard"].rows.slice(1).map(row => row[4]), ["supercard"]);
  assert.deepEqual(updatedIds, [["supercard"]]);
});

test("invalid VIB settings still allow MSB to finish", () => {
  for (const invalid of [undefined, "12ab"]) {
    const sheets = {};
    const mail = {};
    const properties = { ...scriptProperties, VIB_SUPERCARD: invalid };
    const { app, msb, vib, updatedIds } = setup(sheets, mail, properties);
    mail[msb.sender] = [[message(msb, "online", onlineBody)]];
    mail[vib.sender] = [[message(vib, "vib", vibBody)]];

    assert.throws(() => app.importTransactions(), /notifications from VIB/);
    assert.deepEqual(Object.keys(sheets), ["MSB Online"]);
    assert.deepEqual(updatedIds, [["online"]]);
  }
});

test("a Gmail failure for one bank still imports the other and marks the run incomplete", () => {
  const sheets = {};
  const mail = {};
  const { app, msb, vib, updatedIds } = setup(sheets, mail);
  mail[msb.sender] = [
    [message(msb, "partial", msbBody)],
    [message(msb, "failed", msbBody, start, {
      getPlainBody() { throw new Error("private error details"); },
    })],
  ];
  mail[vib.sender] = [[message(vib, "v", vibBody)]];
  assert.throws(() => app.importTransactions(), /notifications from MSB/);
  assert.deepEqual(Object.keys(sheets), ["VIB SuperCard"]);
  assert.equal(sheets["VIB SuperCard"].rows[1][4], "v");
  assert.deepEqual(updatedIds, [["v"]]);
});

test("the importer normalizes decomposed Unicode and multiline notifications", () => {
  const sheets = {};
  const mail = {};
  const { app, msb } = setup(sheets, mail);
  const multiline = msbBody.normalize("NFD").replaceAll(" ", "\n");
  mail[msb.sender] = [[message(msb, "multiline", multiline)]];
  app.importTransactions();
  assert.deepEqual(sheets["MSB mDigi"].rows[1].slice(1), ["Cafe", 12345, "multiline"]);
});
