import 'dotenv/config';
import { google } from 'googleapis';

const spreadsheetId = process.env.GOOGLE_SHEET_ID;
if (!spreadsheetId) {
  console.error('Missing GOOGLE_SHEET_ID in .env');
  process.exit(1);
}

// Authenticate with the downloaded Service Account JSON key
const auth = new google.auth.GoogleAuth({
  keyFile: './google-credentials.json',
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

const sheets = google.sheets({ version: 'v4', auth });

// Change "Sheet1" if your tab at the bottom of Google Sheets has a different name
const range = 'Sheet1!A:F';

const res = await sheets.spreadsheets.values.get({
  spreadsheetId,
  range,
});

const rows = res.data.values;
if (!rows || rows.length < 2) {
  console.log('No data rows found in the sheet.');
  process.exit(0);
}

const [headers, ...dataRows] = rows;

// Convert rows into readable objects and include the actual Sheet row number (for updating later)
const insights = dataRows.map((row, index) => {
  const entry = { rowNumber: index + 2 };
  headers.forEach((header, colIndex) => {
    entry[header.trim()] = row[colIndex] ?? '';
  });
  return entry;
});

// Grab the first row with Status === "new"
const nextInsight = insights.find(
  (item) => item.Status.toLowerCase() === 'new'
);

if (!nextInsight) {
  console.log('No rows found with Status = "new".');
  process.exit(0);
}

console.log('Next insight to process:\n', nextInsight);