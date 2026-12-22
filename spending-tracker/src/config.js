const TIME_ZONE = "Asia/Ho_Chi_Minh";
const IMPORT_DAYS = 7;

// Column order controls both the header and the values written to a new row.
const SHEET_LAYOUT = {
  headerRow: 1,
  firstColumn: 1,
  dateRange: "A2:A",
  totalLabelColumn: 2,
  totalLabel: "Total",
};

const CARD_LAYOUT = {
  columns: {
    date: "Date",
    merchant: "Merchant",
    amount: "Amount",
    description: "Transaction",
    messageId: "Message ID",
  },
  amountRange: "C2:C",
  textRanges: ["B2:B", "D2:E"],
};

// MSB leaves column D for manual categories instead of an email description.
const MSB_LAYOUT = {
  ...CARD_LAYOUT,
  columns: {
    date: "Date",
    merchant: "Merchant",
    amount: "Amount",
    category: "Category",
    messageId: "Message ID",
  },
};

const ACCOUNT_LAYOUT = {
  columns: {
    date: "Date",
    description: "Transaction",
    moneyIn: "Money In",
    moneyOut: "Money Out",
    balance: "Balance",
    messageId: "Message ID",
  },
  amountRange: "C2:E",
  textRanges: ["B2:B", "F2:F"],
};

// Preserve the existing message IDs by renaming each original tab before importing.
const PREVIOUS_TAB_NAMES = {
  "MSB mDigi": "Spending",
  "MSB Online": "Online",
  "VIB SuperCard": "Others",
};

const MSB_FIELDS = {
  cardSuffix: /Main Card Number\s*:?\s*[xX*0-9-]*(\d{4})(?=\s|$)/,
  amount:     /Changed Amount\s*:?\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+))\s*VND\b/,
  merchant:   /\bContent\s*:?\s*(.*?)\s+Thời gian giao dịch\s+Transaction time/,
  time:       /Transaction time\s*:?\s*(\d{2}\/\d{2}\/\d{4}\s+\d{2}:\d{2})/,
};

// VIB sometimes wraps field values in asterisks in the plain-text body.
const VIB_FIELDS = {
  cardSuffix:  /Số thẻ:\s*[\d*]*(\d{4})\*?(?=\s|$)/,
  amount:      /Giá trị:\s*\*?(\d{1,3}(?:,\d{3})+|\d+)\s*VND\b/,
  time:        /Vào lúc:\s*\*?(\d{2}:\d{2}\s+\d{2}\/\d{2}\/\d{4})\*?/,
  merchant:    /\bTại\s+\*?(.*?)\*?(?=\s+Để biết thêm)/,
  description: /Giao dịch:\s*\*?(.*?)\*?(?=\s+Giá trị:)/,
};

// Each entry in tabs maps a Script Property name to a sheet name.
// Store card suffixes (last four digits) and full account numbers as text in Script Properties.
const BANKS = [
  {
    name: "MSB",
    sender: "banking_notify@msb.com.vn",
    subject: "Biến động chi tiêu thẻ tín dụng",
    fields: MSB_FIELDS,
    dateFormat: "dd/MM/yyyy HH:mm",
    layout: MSB_LAYOUT,
    tabs: { MSB_MDIGI: "MSB mDigi", MSB_ONLINE: "MSB Online" },
  },

  {
    name: "VIB",
    sender: "info@card.vib.com.vn",
    subject: "Thông báo giao dịch thẻ tín dụng",
    fields: VIB_FIELDS,
    dateFormat: "HH:mm dd/MM/yyyy",
    layout: CARD_LAYOUT,
    tabs: { VIB_SUPERCARD: "VIB SuperCard" },
  },

  // Both formats share one Gmail search. Only configured cards and accounts are imported.
  {
    name: "TCB Card",
    sender: "me",
    subject: "TCB-Transaction",
    optional: true,
    parse: text => parseTechcombankCard(text),
    layout: CARD_LAYOUT,
    tabs: { TCB_EVERYDAY: "TCB Everyday", TCB_SPARK: "TCB Spark" },
  },

  {
    name: "TCB Transfer",
    sender: "me",
    subject: "TCB-Transaction",
    optional: true,
    parse: (text, receivedAt) => parseTechcombankTransfer(text, receivedAt),
    numberPattern: /^\d{5,}$/, // Reject the former four-digit account suffixes.
    layout: ACCOUNT_LAYOUT,
    tabs: { TCB_ACCOUNT_1: "TCB Account 1", TCB_ACCOUNT_2: "TCB Account 2" },
  },
];
