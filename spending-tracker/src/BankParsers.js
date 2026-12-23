const MSB_FIELDS = {
  cardSuffix: /Main Card Number\s*:?\s*[xX*0-9-]*(\d{4})(?=\s|$)/,
  amount:     /Changed Amount\s*:?\s*([+-][\d,]+)\s*VND\b/,
  merchant:   /\bContent\s*:?\s*(.*?)\s+Thời gian giao dịch\s+Transaction time/,
  time:       /Transaction time\s*:?\s*(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2})/,
};

// VIB sometimes wraps field values in asterisks in the plain-text body.
const VIB_FIELDS = {
  cardSuffix:  /Số thẻ:\s*[\d*]*(\d{4})\*?(?=\s|$)/,
  amount:      /Giá trị:\s*\*?([\d,]+)\s*VND\b/,
  time:        /Vào lúc:\s*\*?(\d{2}:\d{2}\s+\d{2}\/\d{2}\/\d{4})\*?/,
  merchant:    /\bTại\s+\*?(.*?)\*?(?=\s+Để biết thêm)/,
  description: /Giao dịch:\s*\*?(.*?)\*?(?=\s+Giá trị:)/,
};

/** Accept whole VND amounts with either plain digits or groups of three. */
function parseVnd(value) {
  if (!value || !/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) return null;
  const amount = Number(value.replace(/,/g, ""));
  return Number.isSafeInteger(amount) ? amount : null;
}

/** Skip zero amounts and reverse MSB's signs so payments and refunds reduce spending. */
function parseMsbCard(text) {
  const transaction = parseCardEmail(text, MSB_FIELDS, "dd/MM/yyyy HH:mm");
  if (!transaction || transaction.amount === 0) return null;

  transaction.amount = -transaction.amount;
  return transaction;
}

/** Parse VIB's time-first timestamp and optional transaction description. */
function parseVibCard(text) {
  return parseCardEmail(text, VIB_FIELDS, "HH:mm dd/MM/yyyy");
}

/** Extract a card transaction or return null if the card, amount, time or merchant is missing or invalid. */
function parseCardEmail(text, patterns, dateFormat) {
  const card = patterns.cardSuffix.exec(text)?.[1];
  const amount = parseVnd(patterns.amount.exec(text)?.[1]);
  const time = patterns.time.exec(text)?.[1];
  const merchant = patterns.merchant.exec(text)?.[1].trim();
  if (!card || amount === null || !time || !merchant) return null;

  return {
    card,
    amount,
    merchant,
    date: Utilities.parseDate(time, TIME_ZONE, dateFormat),
    description: patterns.description?.exec(text)?.[1].trim() ?? "",
  };
}

/** Card purchases include the merchant and the transaction time down to the second. */
function parseTechcombankCard(text) {
  const card = text.match(/^- VND [\d,]+ Thẻ \d \.{4} \.{4} (\d{4}) Chi tiêu: - VND ([\d,]+) vào /);
  if (!card) return null;

  const details = text.match(/ vào (\d{2}\/\d{2}\/\d{4}) lúc (\d{2}:\d{2}:\d{2}) tại (.+?) Hạn mức khả dụng tạm tính:/);
  if (!details) return null;

  const [, suffix, value] = card;
  const [, date, time, merchant] = details;
  const amount = parseVnd(value);
  if (!amount) return null;

  return {
    card: suffix,
    amount,
    date: Utilities.parseDate(`${date} ${time}`, TIME_ZONE, "dd/MM/yyyy HH:mm:ss"),
    merchant,
    description: "",
  };
}

/** Account notifications omit the transaction time, so use the email timestamp. */
function parseTechcombankTransfer(text, receivedAt) {
  const transfer = text.match(/^([+-]) VND ([\d,]+) Tài khoản: (\d+) Số dư: VND (-?[\d,]+)(?: (.*))?$/);
  if (!transfer) return null;

  const [, sign, value, account, remaining, description = ""] = transfer;
  const amount = parseVnd(value);
  const balance = parseVnd(remaining);
  if (!amount || balance === null) return null;

  return {
    date: receivedAt,
    account,
    description,
    moneyIn: sign === "+" ? amount : "",
    moneyOut: sign === "-" ? amount : "",
    balance,
  };
}
