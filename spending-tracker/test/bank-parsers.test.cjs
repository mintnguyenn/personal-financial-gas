const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  runtime, start, msbBody, vibBody, tcbCard,
} = require("./support.cjs");

test("bank notifications retain their amount, local time and optional descriptions", () => {
  const { app } = runtime();
  assert.deepEqual({ ...app.parseMsbCard(msbBody) }, {
    date: new Date("2026-12-01T02:30:00Z"),
    card: "0001",
    merchant: "Cafe",
    amount: 12345,
    description: "",
  });
  assert.deepEqual({ ...app.parseVibCard(vibBody) }, {
    date: new Date("2026-12-01T01:00:00Z"),
    card: "5678",
    merchant: "=Shop",
    amount: 30000,
    description: "=Purchase",
  });

  const withoutDescription = vibBody.replace("Giao dịch: *=Purchase*", "");
  assert.equal(app.parseVibCard(withoutDescription).description, "");
  assert.equal(app.parseMsbCard(msbBody.replace("-12,345", "+12,345")).amount, -12345);
  assert.equal(app.parseMsbCard(msbBody.replace("-12,345", "12,345")), null);
  assert.equal(app.parseMsbCard(msbBody.replace("-12,345", "+0")), null);
  assert.equal(app.parseMsbCard(msbBody.replace("-12,345", "0")), null);
});

test("both banks require a card, amount, time and merchant", () => {
  const { app } = runtime();
  for (const field of ["XXXX0001", "-12,345", "09:30", "Cafe"]) {
    assert.equal(app.parseMsbCard(msbBody.replace(field, "")), null, field);
  }
  for (const field of ["12345678", "30,000", "08:00", "*=Shop*"]) {
    assert.equal(app.parseVibCard(vibBody.replace(field, "")), null, field);
  }
  assert.equal(app.parseVibCard(vibBody.replace("*=Shop*", "**")), null);
  assert.equal(app.parseVibCard(vibBody.replace("*=Shop*", "* *")), null);
  assert.equal(app.parseVibCard("unrecognized"), null);
});

test("MSB keeps the last four card digits, including leading zeros", () => {
  const { app } = runtime();
  for (const card of ["0001", "XXXX-0001", "****0001", "12340001"]) {
    const transaction = app.parseMsbCard(msbBody.replace("XXXX0001", card));
    assert.equal(transaction.card, "0001", card);
  }
  assert.equal(app.parseMsbCard(msbBody.replace("XXXX0001", "XXXX001")), null);
});

test("VIB reads plain or masked card suffixes and treats an empty description as blank", () => {
  const { app } = runtime();
  const body = vibBody.replace("*=Purchase*", "**");
  for (const card of ["0001", "*0001*", "****0001", "*12340001*"]) {
    const transaction = app.parseVibCard(body.replace("*12345678*", card));
    assert.equal(transaction.card, "0001", card);
    assert.equal(transaction.description, "");
  }
  assert.equal(app.parseVibCard(body.replace("*12345678*", "001")), null);
});

test("both banks skip amounts that would lose precision or overflow", () => {
  const { app } = runtime();
  for (const digits of ["9007199254740993", "9".repeat(310)]) {
    assert.equal(app.parseMsbCard(msbBody.replace("12,345", digits)), null);
    assert.equal(app.parseVibCard(vibBody.replace("30,000", digits)), null);
  }
});

test("VIB accepts plain digits or comma-separated groups of three", () => {
  const { app } = runtime();
  for (const [text, expected] of [["0", 0], ["30000", 30000], ["1,234,567", 1234567]]) {
    const transaction = app.parseVibCard(vibBody.replace("30,000", text));
    assert.equal(transaction.amount, expected, text);
  }

  for (const amount of [",", ",000", "30,", "30,,000", "12,34", "1234,567"]) {
    assert.equal(app.parseVibCard(vibBody.replace("30,000", amount)), null, amount);
  }
  assert.equal(app.parseVibCard(vibBody.replace("VND", "VNDXYZ")), null);
});

test("all parsers reject malformed grouping and unsafe integers in VND fields", () => {
  const { app } = runtime();
  const card = tcbCard.replace(/\s+/g, " ");
  const transfer = "+ VND 123 Tài khoản: 00001234 Số dư: VND -1,234";
  for (const value of ["12,34", "1,,000", "9007199254740993"]) {
    assert.equal(app.parseMsbCard(msbBody.replace("12,345", value)), null);
    assert.equal(app.parseVibCard(vibBody.replace("30,000", value)), null);
    assert.equal(app.parseTechcombankCard(card.replace("Chi tiêu: - VND 12,345", "Chi tiêu: - VND " + value)), null);
    assert.equal(app.parseTechcombankTransfer(transfer.replace("123 ", value + " "), new Date(start)), null);
    assert.equal(app.parseTechcombankTransfer(transfer.replace("1,234", value), new Date(start)), null);
  }
});

test("Techcombank transfers keep the full account, signed balance and optional note", () => {
  const { app } = runtime();
  const received = new Date(start);
  const body = "+ VND 123 Tài khoản: 00001234 Số dư: VND -1,234";
  assert.deepEqual({ ...app.parseTechcombankTransfer(body, received) }, {
    date: received, account: "00001234", description: "", moneyIn: 123, moneyOut: "", balance: -1234,
  });
  assert.equal(app.parseTechcombankTransfer(body.replace("-1,234", "10,00"), received), null);
});

test("Techcombank card purchases require a debit, merchant and timestamp", () => {
  const { app } = runtime();
  const text = tcbCard.replace(/\s+/g, " ");
  assert.equal(app.parseTechcombankCard(text.replace("Chi tiêu: -", "Chi tiêu: +")), null);
  assert.equal(app.parseTechcombankCard(text.replace("Sample Cafe", "")), null);
  assert.equal(app.parseTechcombankCard(text.replace("21:05:42", "")), null);
});
