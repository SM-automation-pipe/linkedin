import 'dotenv/config';
import { google } from 'googleapis';
import { GoogleGenAI } from '@google/genai';
import { generateStatCardPng } from './card-generator.js';

const spreadsheetId = process.env.GOOGLE_SHEET_ID;
const llmApiKey = process.env.LLM_API_KEY;
const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
const telegramChatId = process.env.TELEGRAM_CHAT_ID;

if (!spreadsheetId || !llmApiKey || !telegramToken || !telegramChatId) {
  console.error('Missing one or more required values in .env');
  process.exit(1);
}

const auth = new google.auth.GoogleAuth({
  keyFile: './google-credentials.json',
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

const res = await sheets.spreadsheets.values.get({
  spreadsheetId,
  range: 'Sheet1!A:G',
});

const rows = res.data.values;
if (!rows || rows.length < 2) {
  console.log('No data rows found.');
  process.exit(0);
}

const [headers, ...dataRows] = rows;
const insights = dataRows.map((row, index) => {
  const entry = { rowNumber: index + 2 };
  headers.forEach((header, colIndex) => {
    entry[header.trim()] = row[colIndex] ?? '';
  });
  return entry;
});

const nextInsight = insights.find(
  (item) => item.Status.toLowerCase() === 'new'
);

if (!nextInsight) {
  console.log('No rows found with Status = "new".');
  process.exit(0);
}

console.log(`Processing ${nextInsight.ID} (row ${nextInsight.rowNumber})...`);

// 1. Ask Gemini for JSON containing both the post and a short card stat
const ai = new GoogleGenAI({ apiKey: llmApiKey });
const prompt = `
You are writing a LinkedIn post in a direct, practical voice (no corporate jargon, no emojis, max 2 relevant hashtags at the very end or none).

Turn the consulting report insight below into:
1. "post": A LinkedIn post (220-320 words).
   - Start with a strong, plain-English hook (1-2 lines).
   - Use short, readable paragraphs (separated by blank lines).
   - Mention the source report by name, and do NOT invent statistics or facts not implied by the insight.
   - Do NOT use cliches like "In today's fast-paced world", "Game-changer", "Unlock", or "Let's dive in".
   - End with one specific question to spark discussion.
2. "cardStat": One punchy takeaway or statistic for an image card (max 15 words, no quotes, no trailing period).

Return ONLY valid JSON with keys "post" and "cardStat".

Source Report: ${nextInsight.Source_Report}
Core Insight: ${nextInsight.Insight}
`.trim();

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);

function isRetryableGeminiError(err) {
  const status = Number(err?.status ?? err?.code ?? err?.error?.code);
  if (RETRYABLE_STATUSES.has(status)) return true;

  const message = String(err?.message ?? '');
  return /\b(429|500|502|503|504|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED)\b/i.test(
    message
  );
}

async function generateWithRetry(ai, params, maxRetries = 3) {
  const delaysMs = [2000, 4000, 8000];

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err) {
      const canRetry = attempt < maxRetries && isRetryableGeminiError(err);
      if (!canRetry) throw err;

      const waitMs = delaysMs[attempt] ?? delaysMs[delaysMs.length - 1];
      console.warn(
        `Gemini temporary error (${err.status ?? err.message}). Retrying in ${waitMs / 1000}s (attempt ${attempt + 1}/${maxRetries})...`
      );
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

const aiResponse = await generateWithRetry(ai, {
  model: 'gemini-3.5-flash-lite',
  contents: prompt,
  config: { responseMimeType: 'application/json' },
});

const { post: draftPost, cardStat } = JSON.parse(aiResponse.text);

// 2. Save Draft_Post (D), Status (E), and Card_Stat (G)
await sheets.spreadsheets.values.update({
  spreadsheetId,
  range: `Sheet1!D${nextInsight.rowNumber}:G${nextInsight.rowNumber}`,
  valueInputOption: 'USER_ENTERED',
  requestBody: {
    values: [[draftPost, 'pending_review', nextInsight.Scheduled_Date || '', cardStat]],
  },
});

// 3. Render PNG stat card and send preview photo first
const pngBuffer = generateStatCardPng({
  stat: cardStat,
  source: nextInsight.Source_Report,
});

const formData = new FormData();
formData.append('chat_id', telegramChatId);
formData.append('caption', `Card preview [${nextInsight.ID} | Row:${nextInsight.rowNumber}]\n${cardStat}\n\n ✏️Reply to this photo to replace the card text.`);
formData.append('photo', new Blob([pngBuffer], { type: 'image/png' }), 'card.png');

await fetch(`https://api.telegram.org/bot${telegramToken}/sendPhoto`, {
  method: 'POST',
  body: formData,
});

// 4. Send the full draft with inline Approve/Skip buttons
const message = [
  `📝 Draft Ready [${nextInsight.ID} | Row:${nextInsight.rowNumber}]`,
  `Source: ${nextInsight.Source_Report}`,
  ``,
  draftPost,
  ``,
  `✏️ Reply directly to this message with your edited text to replace it.`,
].join('\n');

const tgRes = await fetch(
  `https://api.telegram.org/bot${telegramToken}/sendMessage`,
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: telegramChatId,
      text: message,
      reply_markup: {
        inline_keyboard: [
          [
            { text: '✅ Approve & Publish', callback_data: `approve:${nextInsight.rowNumber}` },
            { text: '❌ Skip', callback_data: `skip:${nextInsight.rowNumber}` },
          ],
        ],
      },
    }),
  }
);

if (!tgRes.ok) {
  console.error(`Telegram error (${tgRes.status}):`, await tgRes.text());
  process.exit(1);
}

console.log('Preview card and draft sent to Telegram!');