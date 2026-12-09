const TIME_ZONE = "Asia/Ho_Chi_Minh";
const IMPORT_DAYS = 7;

// Column order is shared by the header, row values and message ID lookup.
const TRANSACTION_COLUMNS = {
  date: "Date",
  card: "Card",
  merchant: "Merchant",
  amount: "Amount",
  description: "Transaction",
  messageId: "Message ID",
};

// New tabs start at A1. Keep the format ranges aligned with the columns above.
const SHEET_LAYOUT = {
  headerRow: 1,
  firstColumn: 1,
  fields: Object.keys(TRANSACTION_COLUMNS),
  headers: Object.values(TRANSACTION_COLUMNS),
  dateRange: "A2:A",
  amountRange: "D2:D",
  textRanges: ["B2:C", "E2:F"],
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

// The keys in each bank's cards map are Script Property names. Values are tab names.
// Store the last four digits as text, including leading zeros, in Script Properties.
const BANKS = [
  {
    name: "MSB",
    sender: "banking_notify@msb.com.vn",
    subject: "Biến động chi tiêu thẻ tín dụng",
    fields: MSB_FIELDS,
    dateFormat: "dd/MM/yyyy HH:mm",
    cards: { MSB_MDIGI: "Spending", MSB_ONLINE: "Online" },
  },
  {
    name: "VIB",
    sender: "info@card.vib.com.vn",
    subject: "Thông báo giao dịch thẻ tín dụng",
    fields: VIB_FIELDS,
    dateFormat: "HH:mm dd/MM/yyyy",
    cards: { VIB_SUPERCARD: "Others" },
  },
];
