# Personal Finance with Google Apps Script

A collection of independent Google Apps Script projects for personal finance tracking and automation.

## Projects

1. **[Asset Portfolio](asset-portfolio/)**

   Automatically updates investment prices and records daily portfolio snapshots in Google Sheets.

2. **[Spending Tracker](spending-tracker/)**

   Automatically records credit card transactions from bank email notifications into Google Sheets for expense tracking.

## Technology & Development

Both projects run on **Google Apps Script (V8)**, using Google Sheets for data storage and Apps Script triggers for scheduled execution.

Local development uses:
- **Node.js 24** for running tests.
- **clasp 3** for managing and deploying Apps Script projects.

Each project is independent, with its own Apps Script configuration and source directory.

Run `node --test` from the repository root to execute all tests, or from an individual project directory to test it separately.