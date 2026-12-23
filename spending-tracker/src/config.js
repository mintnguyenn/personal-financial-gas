const TIME_ZONE = Session.getScriptTimeZone();

const SHEET_LAYOUT = {
  headerRow: 1,
  firstColumn: 1,
  dateRange: "A2:A",
  totalLabelColumn: 2,
  totalLabel: "Total",
};

// Column order determines both the header and the order of values written to Sheets.
const CARD_COLUMNS = { date: "Date", merchant: "Merchant", amount: "Amount" };

const CARD_LAYOUT = {
  columns: { ...CARD_COLUMNS, description: "Transaction", messageId: "Message ID" },
  totalFields: ["amount"],
  amountRange: "C2:C",
  textRanges: ["B2:B", "D2:E"],
};

const MSB_MDIGI_LAYOUT = {
  ...CARD_LAYOUT,
  columns: { ...CARD_COLUMNS, messageId: "Message ID" },
  textRanges: ["B2:B", "D2:D"],
};

const MSB_ONLINE_LAYOUT = {
  ...CARD_LAYOUT,
  columns: { ...CARD_COLUMNS, category: "Category", messageId: "Message ID" },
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
  totalFields: ["moneyIn", "moneyOut"],
  amountRange: "C2:E",
  textRanges: ["B2:B", "F2:F"],
};

// Each source is one Gmail search. Tab keys are Script Properties holding card suffixes
// or full account numbers. Resolve the parser functions only when the import runs.
function getEmailSources() {
  return [
    {
      sender: "banking_notify@msb.com.vn",
      subjects: ["Biến động chi tiêu thẻ tín dụng", "Biến động thanh toán thẻ tín dụng"],
      formats: [{
        name: "MSB",
        parse: parseMsbCard,
        tabs: {
          MSB_MDIGI: { name: "MSB mDigi", layout: MSB_MDIGI_LAYOUT, previousName: "Spending" },
          MSB_ONLINE: { name: "MSB Online", layout: MSB_ONLINE_LAYOUT, previousName: "Online" },
        },
      }],
    },

    {
      sender: "info@card.vib.com.vn",
      subjects: ["Thông báo giao dịch thẻ tín dụng"],
      formats: [{
        name: "VIB",
        parse: parseVibCard,
        tabs: {
          VIB_SUPERCARD: { name: "VIB SuperCard", layout: CARD_LAYOUT, previousName: "Others" },
        },
      }],
    },

    {
      sender: "me",
      subjects: ["TCB-Transaction"],
      optional: true,
      trashUnmatched: true,
      formats: [
        {
          name: "TCB Card",
          parse: parseTechcombankCard,
          tabs: {
            TCB_EVERYDAY: { name: "TCB Everyday", layout: CARD_LAYOUT },
            TCB_SPARK: { name: "TCB Spark", layout: CARD_LAYOUT },
          },
        },
        {
          name: "TCB Transfer",
          parse: parseTechcombankTransfer,
          numberPattern: /^\d{5,}$/,
          tabs: {
            TCB_ACCOUNT_1: { name: "TCB Account 1", layout: ACCOUNT_LAYOUT },
            TCB_ACCOUNT_2: { name: "TCB Account 2", layout: ACCOUNT_LAYOUT },
          },
        },
      ],
    },
  ];
}
