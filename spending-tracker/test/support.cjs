const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const manifest = require("../src/appsscript.json");

const headers = ["Date", "Merchant", "Amount", "Transaction", "Message ID"];
const digiHeaders = ["Date", "Merchant", "Amount", "Message ID"];
const onlineHeaders = ["Date", "Merchant", "Amount", "Category", "Message ID"];
const accountHeaders = ["Date", "Transaction", "Money In", "Money Out", "Balance", "Message ID"];
const tabNames = [
  "MSB mDigi", "MSB Online", "VIB SuperCard", "TCB Everyday", "TCB Spark", "TCB Account 1", "TCB Account 2",
];

function expectedHeaders(name) {
  if (name === "MSB mDigi") return digiHeaders;
  if (name === "MSB Online") return onlineHeaders;
  return name.startsWith("TCB Account") ? accountHeaders : headers;
}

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

const allProperties = {
  ...scriptProperties,
  TCB_EVERYDAY: "0001", TCB_SPARK: "0002",
  TCB_ACCOUNT_1: "1234560001", TCB_ACCOUNT_2: "01234567890001",
};

function message(source, id, body, time = start, overrides = {}) {
  return {
    getFrom: () => `Bank <${source.sender.toUpperCase()}>`,
    getSubject: () => source.subjects[0],
    getId: () => id,
    labels: new Set(["INBOX"]),
    getDate: () => new Date(time),
    getPlainBody: () => body,
    ...overrides,
  };
}

function selfSent(id, body) {
  const source = { sender: "owner@example.com", subjects: ["TCB-Transaction"] };
  return message(source, id, body, start, {
    getTo: () => source.sender,
    isDraft: () => false,
  });
}

function parseLocalDate(text, zone, format) {
  assert.equal(zone, "Asia/Ho_Chi_Minh");
  const [first, second] = text.split(" ");
  const [date, time] = format === "HH:mm dd/MM/yyyy" ? [second, first] : [first, second];
  const [day, month, year] = date.split("/");
  const clock = format === "dd/MM/yyyy HH:mm:ss" ? time : `${time}:00`;
  return new Date(`${year}-${month}-${day}T${clock}+07:00`);
}

const src = path.join(__dirname, "..", "src");
const scripts = fs.readdirSync(src).filter(file => file.endsWith(".js")).map(file => {
  const source = fs.readFileSync(path.join(src, file), "utf8");
  return new vm.Script(source, { filename: file });
});

function runtime(services = {}) {
  const context = vm.createContext({
    console: { log() {}, warn() {} },
    Session: { getScriptTimeZone: () => manifest.timeZone },
    Date: class extends Date {
      static now() { return Date.parse("2026-12-02T01:30:00+07:00"); }
    },
    Utilities: { parseDate: parseLocalDate },
    ...services,
  });
  for (const script of scripts) script.runInContext(context);
  const sources = context.getEmailSources();
  const msb = sources.find(source => source.sender === "banking_notify@msb.com.vn");
  const vib = sources.find(source => source.sender === "info@card.vib.com.vn");
  return { app: context, msb, vib };
}

// The fake sheet stores rows in arrays and records which ranges the importer reads.
class FakeSheet {
  constructor(name, rows = []) {
    this.name = name;
    this.rows = rows.map(row => [...row]);
    this.reads = [];
    this.writes = 0;
    this.insertions = [];
    this.maxRows = 1000;
    this.maxColumns = 26;
    this.extensions = [];
    this.formats = [];
    this.validations = new Map();
  }

  getLastRow() { return this.rows.length; }
  getMaxRows() { return this.maxRows; }
  getMaxColumns() { return this.maxColumns; }
  insertRowsAfter(row, count) {
    assert.equal(row, this.maxRows);
    this.extensions.push([row, count]);
    this.maxRows += count;
  }
  insertRowsBefore(row, count) {
    this.insertions.push([row, count]);
    this.maxRows += count;
    this.rows.splice(row - 1, 0, ...Array.from({ length: count }, () => []));
  }
  setFrozenRows() {}
  getRangeList(ranges) { return { setNumberFormat: format => this.formats.push([[...ranges], format]) }; }
  appendRow(row) { this.rows.push([...row]); }

  getRange(row, column, height = 1, width = 1) {
    if (typeof row === "string") return { setNumberFormat: format => this.formats.push([row, format]) };

    assert.ok(column + width - 1 <= this.maxColumns, "range exceeds the sheet width");
    assert.ok(row + height - 1 <= this.maxRows, "range exceeds the sheet height");
    const range = { row, column, height, width };
    return {
      key: `${row},${column}`,
      getDataValidation: () => {
        this.reads.push(range);
        return this.validations.get(`${row},${column}`) ?? null;
      },
      copyTo: (target, mode, transpose) => {
        assert.equal(mode, "PASTE_DATA_VALIDATION");
        assert.equal(transpose, false);
        this.validations.set(target.key, this.validations.get(`${row},${column}`));
      },
      getDisplayValue: () => String(this.rows[row - 1]?.[column - 1] ?? ""),
      getFormulas: () => this.rows.slice(row - 1, row - 1 + height).map(cells =>
        Array.from({ length: width }, (_, index) => {
          const value = cells[column - 1 + index];
          return typeof value === "string" && value.startsWith("=") ? value : "";
        })
      ),
      getDisplayValues: () => {
        this.reads.push(range);
        const rows = this.rows.slice(row - 1, row - 1 + height);
        return rows.map(cells => {
          return Array.from({ length: width }, (_, i) => String(cells[column - 1 + i] ?? ""));
        });
      },
      setFontWeight: weight => this.formats.push([range, weight]),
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
  const trashedIds = [];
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
      CopyPasteType: { PASTE_DATA_VALIDATION: "PASTE_DATA_VALIDATION" },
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
          list(user, { q, maxResults }) {
            assert.equal(user, "me");
            assert.equal(maxResults, 500);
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
              if (matches.length === maxResults) break;
            }
            return matches.length ? { messages: matches } : {};
          },
          trash(user, id) {
            assert.equal(user, "me");
            const { labels } = messages.get(id);
            labels.delete("INBOX");
            labels.add("TRASH");
            trashedIds.push(id);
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

  return { app, events, msb, vib, updatedIds, trashedIds, searches };
}

module.exports = {
  runtime, setup, FakeSheet, message, selfSent, start, dayMs, end, scriptProperties,
  allProperties, headers, digiHeaders, onlineHeaders, accountHeaders, tabNames,
  expectedHeaders, msbBody, onlineBody, vibBody, tcbCard, tcbAccount,
};
