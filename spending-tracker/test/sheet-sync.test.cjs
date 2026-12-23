const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  setup, FakeSheet, message, selfSent, start, dayMs, allProperties, headers,
  digiHeaders, onlineHeaders, accountHeaders, tabNames, expectedHeaders, msbBody,
  onlineBody, vibBody, tcbCard, tcbAccount,
} = require("./support.cjs");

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
    assert.deepEqual(sheets[name].rows[0], expectedHeaders(name));
  }
  assert.deepEqual(sheets["MSB mDigi"].formats[2], [["B2:B", "D2:D"], "@"]);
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

test("mDigi rejects the old Category column before writing or labeling", () => {
  const sheet = new FakeSheet("MSB mDigi", [onlineHeaders]);
  const mail = {};
  const { app, msb, updatedIds } = setup({ "MSB mDigi": sheet }, mail);
  mail[msb.sender] = [[message(msb, "new", msbBody)]];
  assert.throws(() => app.importTransactions(), /MSB mDigi.*Amount, Message ID/);
  assert.equal(sheet.writes, 0);
  assert.deepEqual(updatedIds, []);
});

test("MSB Online requires Category in column D before writing or labeling", () => {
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
    const row = [new Date(start), "Manual edit", 42];
    if (name !== "MSB mDigi") row.push("");
    const original = [expectedHeaders(name), [...row, "known"]];
    const sheet = new FakeSheet(oldName, original);
    sheet.maxColumns = original[0].length;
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

test("importTransactions appends only new IDs across the MSB and VIB tabs and repeats without writes", () => {
  const early = new Date(start - dayMs);
  const sheets = {
    "MSB mDigi": new FakeSheet("MSB mDigi", [digiHeaders, [early, "Kept", 100, "a"]]),
    "MSB Online": new FakeSheet("MSB Online", [onlineHeaders, [early, "Earlier", 42, "Shopping", "c"]]),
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
    assert.deepEqual(sheet.rows[0], expectedHeaders(sheet.name));
  }
  assert.deepEqual(sheets["MSB mDigi"].rows.slice(1).map(row => row[3]), ["a", "h", "e"]);
  assert.equal(sheets["MSB mDigi"].rows[1][1], "Kept");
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

test("the first MSB Online transaction needs no dropdown copy or validation lookup", () => {
  const sheet = new FakeSheet("MSB Online", [onlineHeaders]);
  sheet.validations.set("2,4", "Category");
  const mail = {};
  const { app, msb } = setup({ "MSB Online": sheet }, mail);
  mail[msb.sender] = [[message(msb, "first", onlineBody)]];
  app.importTransactions();

  assert.deepEqual(sheet.reads, [{ row: 1, column: 1, height: 1, width: 5 }]);
  assert.deepEqual([...sheet.validations], [["2,4", "Category"]]);
  assert.equal(sheet.rows[1][4], "first");
});

test("only MSB Online inherits the D2 dropdown, leaving totals and selections alone", () => {
  const old = [new Date(start), "Shop", 10, "Food", "old"];
  const digi = new FakeSheet("MSB mDigi", [digiHeaders, [new Date(start), "Shop", 10, "old"]]);
  const online = new FakeSheet("MSB Online", [onlineHeaders, old, ["", "", "=SUM(C2:C2)"]]);
  const vibSheet = new FakeSheet("VIB SuperCard", [headers, old]);
  const sheets = { "MSB mDigi": digi, "MSB Online": online, "VIB SuperCard": vibSheet };
  for (const sheet of Object.values(sheets)) sheet.validations.set("2,4", sheet.name);
  const mail = {};
  const { app, msb, vib } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", onlineBody), message(msb, "b", msbBody), message(msb, "c", onlineBody)]];
  mail[vib.sender] = [[message(vib, "v", vibBody)]];
  app.importTransactions();

  assert.deepEqual([...digi.validations], [["2,4", digi.name]]);
  assert.deepEqual([...online.validations], [["2,4", online.name], ["3,4", online.name], ["4,4", online.name]]);
  assert.deepEqual([...vibSheet.validations], [["2,4", vibSheet.name]]);
  assert.equal(digi.rows[2][3], "b");
  assert.deepEqual(online.rows.slice(1, 4).map(row => row[3]), ["Food", "", ""]);
});

test("a retry after a destination write failure imports only the remaining rows", () => {
  const sheets = { "MSB Online": new FakeSheet("MSB Online", [onlineHeaders]) };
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
  assert.deepEqual(sheets["MSB mDigi"].rows.map(row => row[3]), ["Message ID", "a"]);
  assert.deepEqual(sheets["MSB Online"].rows.map(row => row[4]), ["Message ID", "b"]);
});

test("only new transactions go above the last Total, leaving earlier periods and categories intact", () => {
  const history = [
    onlineHeaders,
    [new Date(start - dayMs), "Earlier", 10, "Shopping", "old"],
    ["November", "Total", "=SUM(C2:C2)"],
    [new Date(start), "Manual edit", 20, "Food", "known"],
  ];
  const total = ["December", "Total", "=SUM(C4:INDEX(C:C,ROW()-1))", "", "", "note"];
  const sheet = new FakeSheet("MSB Online", [...history, total]);
  const mail = {};
  const { app, msb, updatedIds } = setup({ "MSB Online": sheet }, mail);
  mail[msb.sender] = [[
    message(msb, "old", onlineBody),
    message(msb, "late", onlineBody),
    message(msb, "known", onlineBody),
    message(msb, "early", onlineBody.replace("09:30", "08:30")),
  ]];

  app.importTransactions();

  assert.deepEqual(sheet.insertions, [[5, 2]]);
  assert.deepEqual(sheet.formats, [[{ row: 5, column: 1, height: 2, width: 5 }, "normal"]]);
  assert.deepEqual(sheet.rows.slice(0, 4), history);
  assert.deepEqual(sheet.rows.slice(4, 6).map(row => row.slice(1)), [
    ["Cafe", 12345, "", "early"],
    ["Cafe", 12345, "", "late"],
  ]);
  assert.deepEqual(sheet.rows[6], total);
  assert.deepEqual(updatedIds, [["old", "late", "known", "early"]]);

  mail[msb.sender].push([message(msb, "next", onlineBody)]);
  app.importTransactions();
  assert.deepEqual(sheet.insertions, [[5, 2], [7, 1]]);
  assert.equal(sheet.rows[6][4], "next");
  assert.deepEqual(sheet.rows[7], total);
  assert.deepEqual(sheet.rows.slice(0, 4), history);
});

test("an unlabeled SUM stays below new card transactions and earlier totals stay put", () => {
  const total = ["", "", '=SUM(INDIRECT("C4:C"&(ROW()-1)))'];
  const history = [
    digiHeaders,
    [new Date(start - dayMs), "Shop", 10, "old"],
    ["", "", "=SUM(C2:C2)"],
    [new Date(start), "Cafe", 20, "known"],
  ];
  const sheet = new FakeSheet("MSB mDigi", [...history, total]);
  const mail = {};
  const { app, msb } = setup({ "MSB mDigi": sheet }, mail);
  mail[msb.sender] = [[message(msb, "known", msbBody), message(msb, "new", msbBody)]];
  app.importTransactions();

  assert.deepEqual(sheet.insertions, [[5, 1]]);
  assert.deepEqual(sheet.formats, [[{ row: 5, column: 1, height: 1, width: 4 }, "normal"]]);
  assert.deepEqual(sheet.rows.slice(0, 4), history);
  assert.equal(sheet.rows[4][3], "new");
  assert.deepEqual(sheet.rows[5], total);
});

test("a SUM in either account flow column works without a Total label", () => {
  for (const total of [
    ["", "", "=SUM(C2:INDEX(C:C,ROW()-1))"],
    ["", "", "", '=sum(INDIRECT("D2:D"&(ROW()-1)))'],
  ]) {
    const sheet = new FakeSheet("TCB Account 1", [
      accountHeaders, [new Date(start), "Shop", "", 10, 90, "old"], total,
    ]);
    const mail = { me: [[selfSent("new", tcbAccount)]] };
    const { app } = setup({ "TCB Account 1": sheet }, mail, allProperties);
    app.importTransactions();
    assert.deepEqual(sheet.insertions, [[3, 1]]);
    assert.equal(sheet.rows[2][5], "new");
    assert.deepEqual(sheet.rows[3], total);
  }
});

test("regular formulas and sums outside the amount column are not totals", () => {
  const manual = ["", "", "=C2*2", "=SUM(C2:C3)"];
  const sheet = new FakeSheet("VIB SuperCard", [headers, [new Date(start), "Shop", 10, "", "old"], manual]);
  const mail = {};
  const { app, vib } = setup({ "VIB SuperCard": sheet }, mail);
  mail[vib.sender] = [[message(vib, "new", vibBody)]];
  app.importTransactions();
  assert.deepEqual(sheet.insertions, []);
  assert.deepEqual(sheet.formats, []);
  assert.deepEqual(sheet.rows[2], manual);
  assert.equal(sheet.rows[3][4], "new");
});

test("a label retry does not insert another row above Total", () => {
  const total = ["", "Total"];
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
    "MSB mDigi": new FakeSheet("MSB mDigi", [digiHeaders]),
    "VIB SuperCard": new FakeSheet("VIB SuperCard", [["unexpected"]]),
  };
  const mail = {};
  const { app, msb, vib, events } = setup(sheets, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody), message(msb, "b", onlineBody)]];
  mail[vib.sender] = [[message(vib, "c", vibBody)]];

  assert.throws(() => app.importTransactions(), /Unexpected headers.*VIB SuperCard/);
  assert.deepEqual(sheets["MSB mDigi"].rows, [digiHeaders]);
  assert.equal(sheets["MSB Online"], undefined);
  assert.deepEqual(sheets["VIB SuperCard"].rows, [["unexpected"]]);
  assert.deepEqual(events, ["lock", "open", "flush", "unlock"]);
});

test("appending grows the grid only by the number of missing rows", () => {
  const sheet = new FakeSheet("MSB mDigi", [digiHeaders, [new Date(start), "Cafe", 1, "old"]]);
  sheet.maxRows = 3;
  const mail = {};
  const { app, msb } = setup({ "MSB mDigi": sheet }, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody), message(msb, "b", msbBody)]];
  app.importTransactions();
  assert.deepEqual(sheet.extensions, [[3, 1]]);
  assert.deepEqual(sheet.rows.slice(1).map(row => row[3]), ["old", "a", "b"]);
});

test("a partial write above a total only retries the missing transaction", () => {
  const total = ["", "", "=SUM(C2:INDEX(C:C,ROW()-1))"];
  const sheet = new FakeSheet("MSB mDigi", [digiHeaders, [new Date(start), "Cafe", 1, "old"], total]);
  const mail = {};
  const { app, msb, updatedIds } = setup({ "MSB mDigi": sheet }, mail);
  mail[msb.sender] = [[message(msb, "a", msbBody), message(msb, "b", msbBody)]];
  const write = sheet.writeCells;
  sheet.writeCells = function(range, values) {
    write.call(this, { ...range, height: 1 }, [values[0]]);
    throw new Error("interrupted");
  };
  assert.throws(() => app.importTransactions(), /interrupted/);
  assert.deepEqual(updatedIds, []);
  sheet.writeCells = write;
  app.importTransactions();
  assert.deepEqual(sheet.rows.at(-1), total);
  assert.deepEqual(sheet.rows.slice(1).map(row => row[3]).filter(Boolean), ["old", "a", "b"]);
  assert.deepEqual(updatedIds, [["a", "b"]]);
});

test("a sheet error leaves both accepted and unmatched phone notifications untouched", () => {
  const sheet = new FakeSheet("TCB Everyday", [accountHeaders]);
  const mail = { me: [[selfSent("card", tcbCard), selfSent("other", "text")]] };
  const { app, updatedIds, trashedIds } = setup({ "TCB Everyday": sheet }, mail, allProperties);
  assert.throws(() => app.importTransactions(), /Unexpected headers/);
  assert.deepEqual(updatedIds, []);
  assert.deepEqual(trashedIds, []);
});
