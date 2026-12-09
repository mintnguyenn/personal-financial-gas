const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const manifest = require("../src/appsscript.json");

const headers = ["Date", "Card", "Merchant", "Amount", "Transaction", "Message ID"];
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
  return new Date(`${year}-${month}-${day}T${time}:00+07:00`);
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
    getDate: () => new Date(time),
    getPlainBody: () => body,
    ...overrides,
  };
}

test("Gmail pagination filters mixed threads and respects [start, end)", () => {
  const source = { sender: "bank@example.com", subject: "Notification" };
  const threads = Array.from({ length: 51 }, (_, i) => [message(source, String(i), msbBody)]);
  threads[0].push(
    message(source, "too early", msbBody, start - 1),
    message(source, "too late", msbBody, end),
    message(source, "reply", msbBody, start, { getFrom: () => "another@example.com" }),
    message(source, "other subject", msbBody, start, { getSubject: () => "Re: Notification" })
  );
  threads[50].push(message(source, "last", msbBody, end - 1, { getFrom: () => source.sender }));

  const after = Math.floor(start / 1000) - 1;
  const before = Math.ceil(end / 1000);
  const offsets = [];
  const gmail = {
    search(query, offset, count) {
      assert.equal(query, `from:${source.sender} after:${after} before:${before}`);
      offsets.push(offset);
      return threads.slice(offset, offset + count);
    },
    getMessagesForThreads: page => page,
  };
  const { app } = runtime({ GmailApp: gmail });
  const ids = Array.from(app.findBankEmails(source, start, end), email => email.id);
  assert.deepEqual(ids, [...threads.map((_, i) => String(i)), "last"]);
  assert.deepEqual(offsets, [0, 50]);
});

// The fake sheet stores rows in arrays and records which ranges the importer reads.
class FakeSheet {
  constructor(name, rows = []) {
    this.name = name;
    this.rows = rows.map(row => [...row]);
    this.reads = [];
    this.writes = 0;
  }

  getName() { return this.name; }
  getLastRow() { return this.rows.length; }
  getMaxRows() { return 1000; }
  setFrozenRows() {}
  getRangeList() { return { setNumberFormat() {} }; }
  appendRow(row) { this.rows.push([...row]); }

  getRange(row, column, height = 1, width = 1) {
    if (typeof row === "string") return { setNumberFormat() {} };

    const range = { row, column, height, width };
    return {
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
      assert.ok(["Spending", "Online", "Others"].includes(name), `Unexpected tab lookup: ${name}`);
      return sheets[name];
    },
    insertSheet(name) {
      sheets[name] = new FakeSheet(name);
      return sheets[name];
    },
  };

  const events = [];
  const updatedIds = [];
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
    GmailApp: {
      search(query, offset, count) {
        const [from] = query.split(" ");
        const sender = from.replace("from:", "");
        return (mail[sender] || []).slice(offset, offset + count);
      },
      getMessagesForThreads: threads => threads,
    },
    Gmail: {
      Users: {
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
          batchModify(request, user) {
            assert.equal(user, "me");
            assert.deepEqual([...request.addLabelIds], ["Label_42"]);
            assert.deepEqual([...request.removeLabelIds], ["INBOX"]);
            events.push("update");
            updatedIds.push([...request.ids]);
          },
        },
      },
    },
  });

  return { app, events, msb, vib, updatedIds };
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

  const rows = sheets.Spending.rows.slice(1);
  assert.deepEqual(rows.map(row => row[5]), ["first", "last"]);
  assert.equal(rows[0][0].toISOString(), "2026-12-01T02:30:00.000Z");
});

test("importTransactions leaves Sheets idle when no messages match", () => {
  const { app, events } = setup({});
  app.importTransactions();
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
  assert.equal(sheets.Others.writes, 1);

  app.Gmail.Users.Labels.list = list;
  app.importTransactions();
  assert.equal(sheets.Others.writes, 1);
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
  assert.equal(sheets.Spending.writes, 1);

  app.Gmail.Users.Messages.batchModify = update;
  app.importTransactions();
  assert.deepEqual(updatedIds, [["a"]]);
  assert.equal(sheets.Spending.writes, 1);
});

test("equal card suffixes at different banks route independently", () => {
  const { app } = runtime();
  const { batches } = app.collectTransactions(start, end, bank => {
    if (bank.name === "MSB") {
      return [{ id: "1", body: onlineBody }, { id: "1", body: onlineBody }];
    }
    return [{ id: "2", body: vibBody.replace("12345678", "12340001") }];
  }, { ...scriptProperties, VIB_SUPERCARD: "0001" });
  assert.deepEqual(Array.from(batches.keys()), ["Online", "Others"]);
  assert.equal(batches.get("Online").size, 1);
  assert.equal(batches.get("Others").get("2").card, "0001");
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

  assert.equal(sheets.Online.rows[1][1], "0001");
  assert.equal(sheets.Spending.rows[1][1], "0042");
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
    assert.deepEqual(Object.keys(sheets), ["Others"]);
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

  assert.deepEqual(sheets.Others.rows.slice(1).map(row => row[1]), ["0007"]);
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
    assert.deepEqual(Object.keys(sheets), ["Online"]);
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
  assert.deepEqual(Object.keys(sheets), ["Others"]);
  assert.equal(sheets.Others.rows[1][5], "v");
  assert.deepEqual(updatedIds, [["v"]]);
});

test("importTransactions appends only new IDs across all three tabs and repeats without writes", () => {
  const early = new Date(start - dayMs);
  const sheets = {
    Spending: new FakeSheet("Spending", [headers, [early, "0001", "Kept", 100, "", "a"]]),
    Online: new FakeSheet("Online", [headers, [early, "0002", "Earlier", 42, "", "c"]]),
    Others: new FakeSheet("Others", [headers, [early, "5678", "Old", 80, "Old details", "b"]]),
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
    assert.deepEqual(sheet.rows[0], headers);
  }
  assert.deepEqual(sheets.Spending.rows.slice(1).map(row => row[5]), ["a", "h", "e"]);
  assert.equal(sheets.Spending.rows[1][2], "Kept");
  assert.deepEqual(sheets.Online.rows.slice(1).map(row => row[5]), ["c", "f"]);
  assert.deepEqual(sheets.Others.rows.slice(1).map(row => row.slice(2)), [
    ["Old", 80, "Old details", "b"],
    ["=Shop", 30000, "=Purchase", "g"],
  ]);

  const writeCounts = () => Object.values(sheets).map(sheet => sheet.writes);
  const firstRun = writeCounts();
  app.importTransactions();
  assert.deepEqual(writeCounts(), firstRun);
  const expectedRun = ["lock", "open", "flush", "unlock", "labels", "update"];
  assert.deepEqual(events, [...expectedRun, ...expectedRun]);
});

test("a retry after a destination write failure imports only the remaining rows", () => {
  const sheets = { Online: new FakeSheet("Online", [headers]) };
  const mail = {};
  const { app, msb, events } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody), message(msb, "b", onlineBody)]];

  const writeCells = sheets.Online.writeCells;
  sheets.Online.writeCells = range => {
    assert.equal(range.row, 2);
    assert.equal(range.column, 1);
    throw new Error("write interrupted");
  };
  assert.throws(() => app.importTransactions(), /write interrupted/);
  assert.deepEqual(events, ["lock", "open", "flush", "unlock"]);

  sheets.Online.writeCells = writeCells;
  app.importTransactions();
  assert.deepEqual(sheets.Spending.rows.map(row => row[5]), ["Message ID", "a"]);
  assert.deepEqual(sheets.Online.rows.map(row => row[5]), ["Message ID", "b"]);
});

test("existing VIB IDs leave manual edits and formulas untouched", () => {
  const original = [
    headers,
    [new Date(start), "5678", "My shop", 10, "Groceries", "a", "note"],
    [new Date(start), "5678", "Cafe", 20, "=LOWER(C3)", " b ", "manual"],
  ];
  const sheet = new FakeSheet("Others", original);
  const mail = {};
  const { app, vib } = setup({ Others: sheet }, mail);
  mail[vib.sender] = [[message(vib, "a", vibBody), message(vib, "b", vibBody)]];

  app.importTransactions();

  assert.deepEqual(sheet.rows, original);
  assert.equal(sheet.writes, 0);
  assert.deepEqual(sheet.reads, [
    { row: 1, column: 1, height: 1, width: 6 },
    { row: 2, column: 6, height: 2, width: 1 },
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
  assert.equal(sheets.Spending.rows.length, 2);
});

test("a bad header in the last destination prevents all writes and tab creation", () => {
  const sheets = {
    Spending: new FakeSheet("Spending", [headers]),
    Others: new FakeSheet("Others", [["unexpected"]]),
  };
  const mail = {};
  const { app, msb, vib, events } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody), message(msb, "b", onlineBody)]];
  mail[vib.sender] = [[message(vib, "c", vibBody)]];

  assert.throws(() => app.importTransactions(), /Unexpected headers.*Others/);
  assert.deepEqual(sheets.Spending.rows, [headers]);
  assert.equal(sheets.Online, undefined);
  assert.deepEqual(sheets.Others.rows, [["unexpected"]]);
  assert.deepEqual(events, ["lock", "open", "flush", "unlock"]);
});
