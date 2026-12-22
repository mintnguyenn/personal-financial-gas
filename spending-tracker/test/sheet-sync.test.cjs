const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const manifest = require("../src/appsscript.json");

const headers = ["Date", "Merchant", "Amount", "Transaction", "Message ID"];
const msbHeaders = ["Date", "Merchant", "Amount", "Category", "Message ID"];
const accountHeaders = ["Date", "Transaction", "Money In", "Money Out", "Balance", "Message ID"];
const tabNames = [
  "MSB mDigi", "MSB Online", "VIB SuperCard", "TCB Everyday", "TCB Spark", "TCB Account 1", "TCB Account 2",
];
const start = Date.parse("2026-12-01T00:00:00Z") + 250;
const dayMs = 24 * 60 * 60 * 1000;
const end = start + dayMs;

const scriptProperties = {
  SPREADSHEET_ID: " example ",
  MSB_MDIGI: "0001",
  MSB_ONLINE: "0002",
  VIB_SUPERCARD: "5678",
};

const msbBody = [
  "Main Card Number: XXXX0001",
  "Changed Amount: -12,345 VND",
  "Content: Cafe",
  "Thời gian giao dịch Transaction time: 01/12/2026 09:30",
].join(" ");
const onlineBody = msbBody.replace("0001", "0002");
const vibBody = [
  "Số thẻ: *12345678*",
  "Giao dịch: *=Purchase*",
  "Giá trị: *30,000 VND*",
  "Vào lúc: *08:00 01/12/2026*",
  "Tại *=Shop* Để biết thêm",
].join(" ");

function parseLocalDate(text, zone, format) {
  assert.equal(zone, "Asia/Ho_Chi_Minh");
  if (format === "dd/MM/yyyy") text += " 00:00";
  const [first, second] = text.split(" ");
  const [date, time] = format === "HH:mm dd/MM/yyyy" ? [second, first] : [first, second];
  const [day, month, year] = date.split("/");
  const clock = format === "dd/MM/yyyy HH:mm:ss" ? time : `${time}:00`;
  return new Date(`${year}-${month}-${day}T${clock}+07:00`);
}

function runtime(services = {}) {
  const context = vm.createContext({
    console: { log() {}, warn() {} },
    Session: { getScriptTimeZone: () => manifest.timeZone },
    Date: class extends Date {
      constructor(value = "2026-12-02T01:30:00+07:00") {
        super(value);
      }
    },
    Utilities: {
      parseDate: parseLocalDate,
      formatDate(date, zone, format) {
        assert.equal(format, "dd/MM/yyyy");
        return date.toLocaleDateString("en-GB", { timeZone: zone });
      },
    },
    ...services,
  });
  const src = path.join(__dirname, "..", "src");
  const scripts = fs.readdirSync(src).filter(name => name.endsWith(".js"));
  for (const file of scripts) {
    const source = fs.readFileSync(path.join(src, file), "utf8");
    vm.runInContext(source, context, { filename: file });
  }

  const banks = vm.runInContext("BANKS", context);
  const msb = banks.find(bank => bank.name === "MSB");
  const vib = banks.find(bank => bank.name === "VIB");
  return { app: context, msb, vib };
}

test("bank notifications retain their amount, local time and optional descriptions", () => {
  const { app, msb, vib } = runtime();
  const multilineBody = msbBody.normalize("NFD").replaceAll(" ", "\n");
  assert.deepEqual({ ...app.parseTransaction(msb, multilineBody) }, {
    date: new Date("2026-12-01T02:30:00Z"),
    card: "0001",
    merchant: "Cafe",
    amount: 12345,
    description: "",
  });
  assert.deepEqual({ ...app.parseTransaction(vib, vibBody) }, {
    date: new Date("2026-12-01T01:00:00Z"),
    card: "5678",
    merchant: "=Shop",
    amount: 30000,
    description: "=Purchase",
  });

  const withoutDescription = vibBody.replace("Giao dịch: *=Purchase*", "");
  assert.equal(app.parseTransaction(vib, withoutDescription).description, "");
  assert.equal(app.parseTransaction(msb, msbBody.replace("-12,345", "+12,345")), null);
  assert.equal(app.parseTransaction(msb, msbBody.replace("-12,345", "0")), null);
});

test("both banks require a card, amount, time and merchant", () => {
  const { app, msb, vib } = runtime();
  for (const field of ["XXXX0001", "-12,345", "09:30", "Cafe"]) {
    assert.equal(app.parseTransaction(msb, msbBody.replace(field, "")), null, field);
  }
  for (const field of ["12345678", "30,000", "08:00", "*=Shop*"]) {
    assert.equal(app.parseTransaction(vib, vibBody.replace(field, "")), null, field);
  }
  assert.equal(app.parseTransaction(vib, vibBody.replace("*=Shop*", "**")), null);
  assert.equal(app.parseTransaction(vib, vibBody.replace("*=Shop*", "* *")), null);
  assert.equal(app.parseTransaction(vib, "unrecognized"), null);
});

test("MSB keeps the last four card digits, including leading zeros", () => {
  const { app, msb } = runtime();
  for (const card of ["0001", "XXXX-0001", "****0001", "12340001"]) {
    const transaction = app.parseTransaction(msb, msbBody.replace("XXXX0001", card));
    assert.equal(transaction.card, "0001", card);
  }
  assert.equal(app.parseTransaction(msb, msbBody.replace("XXXX0001", "XXXX001")), null);
});

test("VIB reads plain or masked card suffixes and treats an empty description as blank", () => {
  const { app, vib } = runtime();
  const body = vibBody.replace("*=Purchase*", "**");
  for (const card of ["0001", "*0001*", "****0001", "*12340001*"]) {
    const transaction = app.parseTransaction(vib, body.replace("*12345678*", card));
    assert.equal(transaction.card, "0001", card);
    assert.equal(transaction.description, "");
  }
  assert.equal(app.parseTransaction(vib, body.replace("*12345678*", "001")), null);
});

test("both banks skip amounts that overflow a JavaScript number", () => {
  const { app, msb, vib } = runtime();
  const digits = "9".repeat(310);
  assert.equal(app.parseTransaction(msb, msbBody.replace("12,345", digits)), null);
  assert.equal(app.parseTransaction(vib, vibBody.replace("30,000", digits)), null);
});

test("VIB accepts plain digits or comma-separated groups of three", () => {
  const { app, vib } = runtime();
  for (const [text, expected] of [["0", 0], ["30000", 30000], ["1,234,567", 1234567]]) {
    const transaction = app.parseTransaction(vib, vibBody.replace("30,000", text));
    assert.equal(transaction.amount, expected, text);
  }

  for (const amount of [",", ",000", "30,", "30,,000", "12,34", "1234,567"]) {
    assert.equal(app.parseTransaction(vib, vibBody.replace("30,000", amount)), null, amount);
  }
  assert.equal(app.parseTransaction(vib, vibBody.replace("VND", "VNDXYZ")), null);
});

function message(source, id, body, time = start, overrides = {}) {
  return {
    getFrom: () => `Bank <${source.sender.toUpperCase()}>`,
    getSubject: () => source.subject,
    getId: () => id,
    labels: new Set(["INBOX"]),
    getDate: () => new Date(time),
    getPlainBody: () => body,
    ...overrides,
  };
}

test("Gmail follows page tokens and respects the exact [start, end) window", () => {
  const source = { sender: "bank@example.com", subject: "Notification" };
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
  const tokens = [];
  const { app } = runtime({
    GmailApp: { getMessageById: id => messages.find(m => m.getId() === id) },
    Gmail: { Users: { Messages: {
      list(user, { q, pageToken }) {
        assert.equal(user, "me");
        assert.equal(q, `from:${source.sender} in:inbox -label:Imported after:${after} before:${before}`);
        tokens.push(pageToken);
        if (!pageToken) return { messages: [{ id: "too early" }, { id: "first" }], nextPageToken: "next" };
        assert.equal(pageToken, "next");
        return { messages: messages.slice(2).map(m => ({ id: m.getId() })) };
      },
    } } },
  });
  const ids = Array.from(app.findBankEmails(source, start, end), email => email.id);
  assert.deepEqual(ids, ["first", "last"]);
  assert.deepEqual(tokens, [undefined, "next"]);
});

test("self-sent notifications require the mailbox owner on both sides of each message", () => {
  const owner = "owner@example.com";
  const source = { sender: "me", subject: "TCB-Transaction" };
  const notice = (id, overrides = {}) => message(source, id, "text", start, {
    getFrom: () => `Owner <${owner.toUpperCase()}>`,
    getTo: () => owner,
    isDraft: () => false,
    ...overrides,
  });
  const thread = [
    notice("ok"),
    notice("other sender", { getFrom: () => "other@example.com" }),
    notice("other recipient", { getTo: () => "other@example.com" }),
    notice("other subject", { getSubject: () => "Re: TCB-Transaction" }),
    notice("draft", { isDraft: () => true }),
  ];
  const { app, searches } = setup({}, { me: [thread] });
  const ids = Array.from(app.findBankEmails(source, start, end), email => email.id);
  assert.deepEqual(ids, ["ok"]);
  assert.ok(searches[0].startsWith('from:me to:me subject:"TCB-Transaction" -in:drafts in:inbox -label:Imported '));
});

const tcbCard = [
  "- VND 12,345",
  "Thẻ 4 .... .... 0001",
  "Chi tiêu: - VND 12,345 vào 30/11/2026 lúc 21:05:42 tại Sample Cafe",
  "Hạn mức khả dụng tạm tính: VND 999,999",
].join("\n\n");

const tcbAccount = [
  "- VND 23,456",
  "Tài khoản: 1234560001",
  "Số dư: VND 100,000",
  "Sample transfer",
].join("\n");

function selfSent(id, body) {
  const source = { sender: "owner@example.com", subject: "TCB-Transaction" };
  return message(source, id, body, start, {
    getTo: () => source.sender,
    isDraft: () => false,
  });
}

const allProperties = {
  ...scriptProperties,
  TCB_EVERYDAY: "0001", TCB_SPARK: "0002",
  TCB_ACCOUNT_1: "1234560001", TCB_ACCOUNT_2: "01234567890001",
};

test("one import routes seven sources, reads Techcombank once and retries without duplicate rows", () => {
  const sheets = {};
  const mail = {};
  const { app, msb, vib, searches, updatedIds } = setup(sheets, mail, allProperties);
  mail[msb.sender] = [[message(msb, "m1", msbBody), message(msb, "m2", onlineBody)]];
  mail[vib.sender] = [[message(vib, "v", vibBody)]];
  mail.me = [[
    selfSent("c1", tcbCard.normalize("NFD")),
    selfSent("c2", tcbCard.replace("0001", "0002").replace("Sample Cafe", "=Cafe")),
    selfSent("a1", tcbAccount.normalize("NFD")),
    selfSent("a2", tcbAccount.replace("-", "+").replace("1234560001", "01234567890001")
      .replace("Sample transfer", "=Deposit").replace("100,000", "0")),
    selfSent("other", tcbAccount.replace("0001", "9999")),
  ]];
  app.importTransactions();
  assert.equal(searches.filter(query => query.startsWith("from:me ")).length, 1);
  assert.deepEqual(Object.keys(sheets).sort(), [...tabNames].sort());
  for (const name of tabNames) {
    const expected = name.startsWith("MSB") ? msbHeaders : name.startsWith("TCB Account") ? accountHeaders : headers;
    assert.deepEqual(sheets[name].rows[0], expected);
  }
  assert.deepEqual(sheets["TCB Everyday"].rows[1], [
    new Date("2026-11-30T14:05:42Z"), "Sample Cafe", 12345, "", "c1",
  ]);
  assert.deepEqual(sheets["TCB Spark"].rows[1].slice(1), ["=Cafe", 12345, "", "c2"]);
  assert.deepEqual(sheets["TCB Account 1"].rows[1], [
    new Date(start), "Sample transfer", "", 23456, 100000, "a1",
  ]);
  assert.deepEqual(sheets["TCB Account 2"].rows[1], [
    new Date(start), "=Deposit", 23456, "", 0, "a2",
  ]);
  assert.deepEqual(sheets["TCB Everyday"].formats, [
    ["A2:A", "dd/MM/yyyy HH:mm"], ["C2:C", "#,##0"], [["B2:B", "D2:E"], "@"],
  ]);
  assert.deepEqual(sheets["TCB Account 1"].formats, [
    ["A2:A", "dd/MM/yyyy HH:mm"], ["C2:E", "#,##0"], [["B2:B", "F2:F"], "@"],
  ]);
  assert.deepEqual(updatedIds, [["m1", "m2", "v", "c1", "c2", "a1", "a2"]]);

  app.importTransactions();
  for (const sheet of Object.values(sheets)) assert.equal(sheet.writes, 1);
  assert.equal(updatedIds.length, 1);
  assert.deepEqual(sheets["TCB Account 1"].reads, []);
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

test("invalid amounts, incomplete notifications and unknown accounts are never labeled", () => {
  const mail = { me: [[
    selfSent("credit", tcbCard.replace("Chi tiêu: -", "Chi tiêu: +")),
    selfSent("merchant", tcbCard.replace("Sample Cafe", "")),
    selfSent("time", tcbCard.replace("21:05:42", "")),
    selfSent("amount", tcbAccount.replace("23,456", "23,45")),
    selfSent("balance", tcbAccount.replace("100,000", "10,00")),
    selfSent("unknown", tcbAccount.replace("1234560001", "9999990001")),
  ]] };
  const { app, events } = setup({}, mail, allProperties);
  app.importTransactions();
  assert.deepEqual(events, []);
});

test("Techcombank is optional and supports a single configured card or account", () => {
  const mail = { me: [[selfSent("card", tcbCard), selfSent("transfer", tcbAccount + " " + tcbCard)]] };
  const idle = setup({}, mail);
  idle.app.importTransactions();
  assert.ok(idle.searches.every(query => !query.startsWith("from:me ")));
  for (const [key, value, tab, id] of [
    ["TCB_EVERYDAY", "0001", "TCB Everyday", "card"],
    ["TCB_ACCOUNT_2", " 1234560001 ", "TCB Account 2", "transfer"],
  ]) {
    const sheets = {};
    const { app, updatedIds } = setup(sheets, mail, { ...scriptProperties, [key]: value });
    app.importTransactions();
    assert.deepEqual(Object.keys(sheets), [tab]);
    assert.deepEqual(updatedIds, [[id]]);
  }
});

test("Techcombank rejects account suffixes, non-digits and duplicate account numbers", () => {
  for (const invalid of ["0001", "1234X60001", allProperties.TCB_ACCOUNT_2]) {
    const mail = { me: [[selfSent("transfer", tcbAccount)]] };
    const { app, events } = setup({}, mail, { ...allProperties, TCB_ACCOUNT_1: invalid });
    assert.throws(() => app.importTransactions(), /TCB Transfer/);
    assert.deepEqual(events, []);
  }
});

test("duplicate Techcombank card settings do not block transfers", () => {
  const sheets = {};
  const mail = { me: [[selfSent("card", tcbCard), selfSent("transfer", tcbAccount)]] };
  const { app, updatedIds } = setup(sheets, mail, { ...allProperties, TCB_SPARK: "0001" });
  assert.throws(() => app.importTransactions(), /TCB Card/);
  assert.deepEqual(Object.keys(sheets), ["TCB Account 1"]);
  assert.deepEqual(updatedIds, [["transfer"]]);
});

test("a card layout in an account tab stops the whole batch before writes", () => {
  const sheets = { "TCB Account 1": new FakeSheet("TCB Account 1", [headers]) };
  const mail = { me: [[selfSent("card", tcbCard), selfSent("transfer", tcbAccount)]] };
  const { app, updatedIds } = setup(sheets, mail, allProperties);
  assert.throws(() => app.importTransactions(), /Unexpected headers.*TCB Account 1/);
  assert.deepEqual(Object.keys(sheets), ["TCB Account 1"]);
  assert.deepEqual(updatedIds, []);
});

test("tabs awaiting manual removal of column B are left intact", () => {
  for (const [tab, column, current, body] of [
    ["TCB Everyday", "Card", headers, tcbCard],
    ["TCB Account 1", "Account", accountHeaders, tcbAccount],
  ]) {
    const original = [["Date", column, ...current.slice(1)]];
    const sheet = new FakeSheet(tab, original);
    const mail = { me: [[selfSent("pending", body)]] };
    const { app, updatedIds } = setup({ [tab]: sheet }, mail, allProperties);
    assert.throws(() => app.importTransactions(), /Unexpected headers/);
    assert.deepEqual(sheet.rows, original);
    assert.deepEqual(updatedIds, []);
  }
});

test("MSB requires Category in column D before writing or labeling", () => {
  const sheets = { "MSB Online": new FakeSheet("MSB Online", [headers]) };
  const mail = {};
  const { app, msb, updatedIds } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "new", onlineBody)]];
  assert.throws(() => app.importTransactions(), /MSB Online.*Category/);
  assert.deepEqual(sheets["MSB Online"].rows, [headers]);
  assert.deepEqual(updatedIds, []);
});

test("a previous tab with the Card column still prevents a duplicate import", () => {
  const oldHeaders = ["Date", "Card", ...headers.slice(1)];
  const original = [oldHeaders, [new Date(start), "0001", "Cafe", 42, "", "known"]];
  const sheets = { Spending: new FakeSheet("Spending", original) };
  const mail = {};
  const { app, msb, updatedIds } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "known", msbBody)]];
  assert.throws(() => app.importTransactions(), /Rename/);
  assert.deepEqual(Object.keys(sheets), ["Spending"]);
  assert.deepEqual(sheets.Spending.rows, original);
  assert.deepEqual(updatedIds, []);
});

test("old tab names stop an import until the existing IDs move with their tab", () => {
  for (const [oldName, name, body] of [
    ["Spending", "MSB mDigi", msbBody], ["Online", "MSB Online", onlineBody], ["Others", "VIB SuperCard", vibBody],
  ]) {
    const original = [body === vibBody ? headers : msbHeaders, [new Date(start), "Manual edit", 42, "", "known"]];
    const sheet = new FakeSheet(oldName, original);
    const sheets = { [oldName]: sheet };
    const mail = {};
    const { app, msb, vib, updatedIds } = setup(sheets, mail);
    const bank = body === vibBody ? vib : msb;
    mail[bank.sender] = [[message(bank, "known", body)]];
    assert.throws(() => app.importTransactions(), /Rename/);
    assert.deepEqual(Object.keys(sheets), [oldName]);
    assert.deepEqual(updatedIds, []);

    delete sheets[oldName];
    sheet.name = name;
    sheets[name] = sheet;
    app.importTransactions();
    assert.deepEqual(sheet.rows, original);
    assert.equal(sheet.writes, 0);
    assert.deepEqual(updatedIds, [["known"]]);
  }
});

// The fake sheet stores rows in arrays and records which ranges the importer reads.
class FakeSheet {
  constructor(name, rows = []) {
    this.name = name;
    this.rows = rows.map(row => [...row]);
    this.reads = [];
    this.writes = 0;
    this.insertions = [];
    this.formats = [];
  }

  getName() { return this.name; }
  getLastRow() { return this.rows.length; }
  getMaxRows() { return 1000; }
  insertRowsBefore(row, count) {
    this.insertions.push([row, count]);
    this.rows.splice(row - 1, 0, ...Array.from({ length: count }, () => []));
  }
  setFrozenRows() {}
  getRangeList(ranges) { return { setNumberFormat: format => this.formats.push([[...ranges], format]) }; }
  appendRow(row) { this.rows.push([...row]); }

  getRange(row, column, height = 1, width = 1) {
    if (typeof row === "string") return { setNumberFormat: format => this.formats.push([row, format]) };

    const range = { row, column, height, width };
    return {
      getDisplayValue: () => String(this.rows[row - 1]?.[column - 1] ?? ""),
      getDisplayValues: () => {
        this.reads.push(range);
        const rows = this.rows.slice(row - 1, row - 1 + height);
        return rows.map(cells => {
          return Array.from({ length: width }, (_, i) => String(cells[column - 1 + i] ?? ""));
        });
      },
      setValues: values => this.writeCells(range, values),
    };
  }

  writeCells(range, values) {
    assert.equal(values.length, range.height);
    for (const [rowOffset, cells] of values.entries()) {
      assert.equal(cells.length, range.width);
      const targetRow = range.row - 1 + rowOffset;
      this.rows[targetRow] ??= [];
      for (const [columnOffset, value] of cells.entries()) {
        const targetColumn = range.column - 1 + columnOffset;
        this.rows[targetRow][targetColumn] = storedCellValue(value);
      }
    }
    this.writes++;
  }
}

function storedCellValue(value) {
  if (typeof value !== "string") return value;
  assert.ok(!value.startsWith("="), "unexpected formula write");
  return value.replace(/^'=/, "=");
}

function setup(sheets, mail = {}, properties = scriptProperties) {
  const spreadsheet = {
    getSheetByName(name) {
      assert.ok([...tabNames, "Spending", "Online", "Others"].includes(name), `Unexpected tab lookup: ${name}`);
      return sheets[name];
    },
    insertSheet(name) {
      sheets[name] = new FakeSheet(name);
      return sheets[name];
    },
  };

  const events = [];
  const updatedIds = [];
  const searches = [];
  const messages = new Map();
  const lock = {
    waitLock: () => events.push("lock"),
    releaseLock: () => events.push("unlock"),
  };
  const { app, msb, vib } = runtime({
    PropertiesService: {
      getScriptProperties: () => ({ getProperties: () => ({ ...properties }) }),
    },
    SpreadsheetApp: {
      openById(id) {
        assert.equal(id, "example");
        events.push("open");
        return spreadsheet;
      },
      flush: () => events.push("flush"),
    },
    LockService: { getScriptLock: () => lock },
    GmailApp: { getMessageById: id => messages.get(id) },
    Gmail: {
      Users: {
        getProfile: () => ({ emailAddress: "owner@example.com" }),
        Labels: {
          list(user) {
            assert.equal(user, "me");
            events.push("labels");
            return { labels: [
              { name: "Inbox", id: "INBOX" },
              { name: "Imported", id: "Label_42" },
            ] };
          },
        },
        Messages: {
          list(user, { q }) {
            assert.equal(user, "me");
            searches.push(q);
            const sender = q.match(/from:(\S+)/)[1];
            const matches = [];
            for (const item of (mail[sender] ?? []).flat()) {
              const id = item.getId();
              const message = messages.get(id) ?? item;
              if (q.includes("in:inbox") && !message.labels.has("INBOX")) continue;
              if (q.includes("-label:Imported") && message.labels.has("Imported")) continue;
              messages.set(id, message);
              matches.push({ id });
            }
            return matches.length ? { messages: matches } : {};
          },
          batchModify(request, user) {
            assert.equal(user, "me");
            assert.deepEqual([...request.addLabelIds], ["Label_42"]);
            assert.deepEqual([...request.removeLabelIds], ["INBOX"]);
            events.push("update");
            updatedIds.push([...request.ids]);
            for (const id of request.ids) {
              const { labels } = messages.get(id);
              labels.add("Imported");
              labels.delete("INBOX");
            }
          },
        },
      },
    },
  });

  return { app, events, msb, vib, updatedIds, searches };
}

test("importTransactions selects complete days in Vietnam for the configured import window", () => {
  const sheets = {};
  const mail = {};
  const { app, msb } = setup(sheets, mail);
  const today = Date.parse("2026-12-02T00:00:00+07:00");
  const windowStart = today - vm.runInContext("IMPORT_DAYS", app) * dayMs;
  mail[msb.sender] = [[
    message(msb, "before", msbBody, windowStart - 1),
    message(msb, "first", msbBody, windowStart),
    message(msb, "last", msbBody, today - 1),
    message(msb, "today", msbBody, today),
  ]];

  app.importTransactions();

  const rows = sheets["MSB mDigi"].rows.slice(1);
  assert.deepEqual(rows.map(row => row[4]), ["first", "last"]);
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
    message(msb, "today", msbBody, start + dayMs),
    message(msb, "invalid", "unrecognized"),
    message(msb, "reply", msbBody, start, { getSubject: () => "Re: Notification" }),
  ];
  const purchase = [message(vib, "c", vibBody)];
  mail[msb.sender] = [
    [message(msb, "credit", msbBody.replace("-12,345", "+12,345"))],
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
  const { app, msb, vib, events, updatedIds } = setup({}, mail);
  const ids = Array.from({ length: 1001 }, (_, i) => String(i));
  mail[msb.sender] = ids.slice(0, 500).map(id => [message(msb, id, msbBody)]);
  mail[vib.sender] = ids.slice(500).map(id => [message(vib, id, vibBody)]);

  app.importTransactions();

  assert.deepEqual(events.slice(4), ["labels", "update", "update"]);
  assert.deepEqual(updatedIds.map(batch => batch.length), [1000, 1]);
  assert.deepEqual(updatedIds.flat(), ids);
});

test("a missing Imported label leaves messages in the inbox and a retry skips stored IDs", () => {
  const sheets = {};
  const mail = {};
  const { app, vib, updatedIds } = setup(sheets, mail);
  mail[vib.sender] = [[message(vib, "v", vibBody)]];
  const list = app.Gmail.Users.Labels.list;
  app.Gmail.Users.Labels.list = () => ({ labels: [] });

  assert.throws(() => app.importTransactions(), /Imported/);
  assert.deepEqual(updatedIds, []);
  assert.equal(sheets["VIB SuperCard"].writes, 1);

  app.Gmail.Users.Labels.list = list;
  app.importTransactions();
  assert.equal(sheets["VIB SuperCard"].writes, 1);
  assert.deepEqual(updatedIds, [["v"]]);
});

test("a retry after a Gmail update failure changes labels without another sheet write", () => {
  const sheets = {};
  const mail = {};
  const { app, msb, updatedIds } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody)]];
  const update = app.Gmail.Users.Messages.batchModify;
  app.Gmail.Users.Messages.batchModify = () => { throw new Error("label update failed"); };

  assert.throws(() => app.importTransactions(), /label update failed/);
  assert.equal(sheets["MSB mDigi"].writes, 1);

  app.Gmail.Users.Messages.batchModify = update;
  app.importTransactions();
  assert.deepEqual(updatedIds, [["a"]]);
  assert.equal(sheets["MSB mDigi"].writes, 1);
});

test("equal card suffixes at different banks route independently", () => {
  const { app } = runtime();
  const { batches } = app.collectTransactions(start, end, bank => {
    if (bank.name === "MSB") {
      return [{ id: "1", body: onlineBody }, { id: "1", body: onlineBody }];
    }
    return [{ id: "2", body: vibBody.replace("12345678", "12340001") }];
  }, { ...scriptProperties, VIB_SUPERCARD: "0001" });
  assert.deepEqual(Array.from(batches.keys()), ["MSB Online", "VIB SuperCard"]);
  assert.equal(batches.get("MSB Online").size, 1);
  assert.equal(batches.get("VIB SuperCard").get("2").card, "0001");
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
  assert.equal(sheets["MSB mDigi"].rows[1][4], "spending");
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

test("importTransactions appends only new IDs across the MSB and VIB tabs and repeats without writes", () => {
  const early = new Date(start - dayMs);
  const sheets = {
    "MSB mDigi": new FakeSheet("MSB mDigi", [msbHeaders, [early, "Kept", 100, "Subscriptions", "a"]]),
    "MSB Online": new FakeSheet("MSB Online", [msbHeaders, [early, "Earlier", 42, "Shopping", "c"]]),
    "VIB SuperCard": new FakeSheet("VIB SuperCard", [headers, [early, "Old", 80, "Old details", "b"]]),
  };
  const mail = {};
  const { app, msb, vib, events } = setup(sheets, mail);
  mail[msb.sender] = [[
    message(msb, "a", msbBody),
    message(msb, "e", msbBody),
    message(msb, "h", msbBody.replace("09:30", "07:00")),
    message(msb, "f", onlineBody),
    message(msb, "skip", msbBody.replace("0001", "0000")),
  ]];
  mail[vib.sender] = [[
    message(vib, "b", vibBody),
    message(vib, "g", vibBody),
    message(vib, "g", vibBody),
  ]];

  app.importTransactions();
  for (const sheet of Object.values(sheets)) {
    assert.deepEqual(sheet.rows[0], sheet.name.startsWith("MSB") ? msbHeaders : headers);
  }
  assert.deepEqual(sheets["MSB mDigi"].rows.slice(1).map(row => row[4]), ["a", "h", "e"]);
  assert.equal(sheets["MSB mDigi"].rows[1][1], "Kept");
  assert.deepEqual(sheets["MSB mDigi"].rows.slice(1).map(row => row[3]), ["Subscriptions", "", ""]);
  assert.deepEqual(sheets["MSB Online"].rows.slice(1).map(row => row[3]), ["Shopping", ""]);
  assert.deepEqual(sheets["MSB Online"].rows.slice(1).map(row => row[4]), ["c", "f"]);
  assert.deepEqual(sheets["VIB SuperCard"].rows.slice(1).map(row => row.slice(1)), [
    ["Old", 80, "Old details", "b"],
    ["=Shop", 30000, "=Purchase", "g"],
  ]);

  const writeCounts = () => Object.values(sheets).map(sheet => sheet.writes);
  const firstRun = writeCounts();
  app.importTransactions();
  assert.deepEqual(writeCounts(), firstRun);
  const expectedRun = ["lock", "open", "flush", "unlock", "labels", "update"];
  assert.deepEqual(events, expectedRun);
});

test("a retry after a destination write failure imports only the remaining rows", () => {
  const sheets = { "MSB Online": new FakeSheet("MSB Online", [msbHeaders]) };
  const mail = {};
  const { app, msb, events } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody), message(msb, "b", onlineBody)]];

  const writeCells = sheets["MSB Online"].writeCells;
  sheets["MSB Online"].writeCells = range => {
    assert.equal(range.row, 2);
    assert.equal(range.column, 1);
    throw new Error("write interrupted");
  };
  assert.throws(() => app.importTransactions(), /write interrupted/);
  assert.deepEqual(events, ["lock", "open", "flush", "unlock"]);

  sheets["MSB Online"].writeCells = writeCells;
  app.importTransactions();
  assert.deepEqual(sheets["MSB mDigi"].rows.map(row => row[4]), ["Message ID", "a"]);
  assert.deepEqual(sheets["MSB Online"].rows.map(row => row[4]), ["Message ID", "b"]);
});

test("only new transactions go above the last Total, leaving earlier periods and categories intact", () => {
  const history = [
    msbHeaders,
    [new Date(start - dayMs), "Earlier", 10, "Shopping", "old"],
    ["November", "Total", "=SUM(C2:C2)"],
    [new Date(start), "Manual edit", 20, "Food", "known"],
  ];
  const total = ["December", "Total", "=SUM(C4:INDEX(C:C,ROW()-1))", "", "", "note"];
  const sheet = new FakeSheet("MSB mDigi", [...history, total]);
  const mail = {};
  const { app, msb, updatedIds } = setup({ "MSB mDigi": sheet }, mail);
  mail[msb.sender] = [[
    message(msb, "old", msbBody),
    message(msb, "late", msbBody),
    message(msb, "known", msbBody),
    message(msb, "early", msbBody.replace("09:30", "08:30")),
  ]];

  app.importTransactions();

  assert.deepEqual(sheet.insertions, [[5, 2]]);
  assert.deepEqual(sheet.rows.slice(0, 4), history);
  assert.deepEqual(sheet.rows.slice(4, 6).map(row => row.slice(1)), [
    ["Cafe", 12345, "", "early"],
    ["Cafe", 12345, "", "late"],
  ]);
  assert.deepEqual(sheet.rows[6], total);
  assert.deepEqual(updatedIds, [["old", "late", "known", "early"]]);

  mail[msb.sender].push([message(msb, "next", msbBody)]);
  app.importTransactions();
  assert.deepEqual(sheet.insertions, [[5, 2], [7, 1]]);
  assert.equal(sheet.rows[6][4], "next");
  assert.deepEqual(sheet.rows[7], total);
  assert.deepEqual(sheet.rows.slice(0, 4), history);
});

test("a label retry does not insert another row above Total", () => {
  const total = ["", "Total", "=SUM(C2:INDEX(C:C,ROW()-1))"];
  const sheet = new FakeSheet("VIB SuperCard", [headers, [new Date(start), "Shop", 10, "", "old"], total]);
  const mail = {};
  const { app, vib } = setup({ "VIB SuperCard": sheet }, mail);
  mail[vib.sender] = [[message(vib, "new", vibBody)]];
  const update = app.Gmail.Users.Messages.batchModify;
  app.Gmail.Users.Messages.batchModify = () => { throw new Error("label update failed"); };
  assert.throws(() => app.importTransactions(), /label update failed/);
  app.Gmail.Users.Messages.batchModify = update;
  app.importTransactions();

  assert.deepEqual(sheet.insertions, [[3, 1]]);
  assert.equal(sheet.writes, 1);
  assert.equal(sheet.rows[2][4], "new");
  assert.deepEqual(sheet.rows[3], total);
});

test("a merchant named Total or an earlier subtotal does not change the append position", () => {
  const history = [
    headers,
    ["November", "Total", "=SUM(C1:C1)"],
    [new Date(start), "Total", 50, "", "known"],
  ];
  const sheet = new FakeSheet("VIB SuperCard", history);
  const mail = {};
  const { app, vib } = setup({ "VIB SuperCard": sheet }, mail);
  mail[vib.sender] = [[message(vib, "new", vibBody)]];
  app.importTransactions();
  assert.deepEqual(sheet.insertions, []);
  assert.deepEqual(sheet.rows.slice(0, 3), history);
  assert.equal(sheet.rows[3][4], "new");
});

test("existing VIB IDs leave manual edits and formulas untouched", () => {
  const original = [
    headers,
    [new Date(start), "My shop", 10, "Groceries", "a", "note"],
    [new Date(start), "Cafe", 20, "=LOWER(B3)", " b ", "manual"],
  ];
  const sheet = new FakeSheet("VIB SuperCard", original);
  const mail = {};
  const { app, vib } = setup({ "VIB SuperCard": sheet }, mail);
  mail[vib.sender] = [[message(vib, "a", vibBody), message(vib, "b", vibBody)]];

  app.importTransactions();

  assert.deepEqual(sheet.rows, original);
  assert.equal(sheet.writes, 0);
  assert.deepEqual(sheet.reads, [
    { row: 1, column: 1, height: 1, width: 5 },
    { row: 2, column: 5, height: 2, width: 1 },
  ]);
});

test("the lock is released if flush fails and a retry rechecks persisted IDs", () => {
  const sheets = {};
  const mail = {};
  const { app, msb, events } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody)]];
  const flush = app.SpreadsheetApp.flush;
  app.SpreadsheetApp.flush = () => { throw new Error("uncertain flush"); };

  assert.throws(() => app.importTransactions(), /uncertain flush/);
  assert.deepEqual(events, ["lock", "open", "unlock"]);

  app.SpreadsheetApp.flush = flush;
  app.importTransactions();
  assert.equal(sheets["MSB mDigi"].rows.length, 2);
});

test("a bad header in the last destination prevents all writes and tab creation", () => {
  const sheets = {
    "MSB mDigi": new FakeSheet("MSB mDigi", [msbHeaders]),
    "VIB SuperCard": new FakeSheet("VIB SuperCard", [["unexpected"]]),
  };
  const mail = {};
  const { app, msb, vib, events } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody), message(msb, "b", onlineBody)]];
  mail[vib.sender] = [[message(vib, "c", vibBody)]];

  assert.throws(() => app.importTransactions(), /Unexpected headers.*VIB SuperCard/);
  assert.deepEqual(sheets["MSB mDigi"].rows, [msbHeaders]);
  assert.equal(sheets["MSB Online"], undefined);
  assert.deepEqual(sheets["VIB SuperCard"].rows, [["unexpected"]]);
  assert.deepEqual(events, ["lock", "open", "flush", "unlock"]);
});
