import 'dotenv/config';
import fs from 'node:fs';
import { google } from 'googleapis';
import { generateStatCardPng } from './card-generator.js';

const spreadsheetId = process.env.GOOGLE_SHEET_ID;
const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
const telegramChatId = process.env.TELEGRAM_CHAT_ID;
const liToken = process.env.LINKEDIN_ACCESS_TOKEN;
const liAuthor = process.env.LINKEDIN_PERSON_URN;
const LINKEDIN_VERSION = '202608';
const OFFSET_FILE = './.telegram-offset';

const auth = new google.auth.GoogleAuth({
    keyFile: './google-credentials.json',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });

function liHeaders(extra = {}) {
    return {
        Authorization: `Bearer ${liToken}`,
        'LinkedIn-Version': LINKEDIN_VERSION,
        'X-Restli-Protocol-Version': '2.0.0',
        ...extra,
    };
}

async function sendTelegram(text, replyMarkup = undefined) {
    await fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            chat_id: telegramChatId,
            text,
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
    });
}

async function uploadImageToLinkedIn(pngBuffer) {
    // Step 1: Register upload
    const initRes = await fetch(
        'https://api.linkedin.com/rest/images?action=initializeUpload',
        {
            method: 'POST',
            headers: liHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ initializeUploadRequest: { owner: liAuthor } }),
        }
    );
    if (!initRes.ok) {
        throw new Error(`initializeUpload failed (${initRes.status}): ${await initRes.text()}`);
    }
    const { value } = await initRes.json();

    // Step 2: Upload raw PNG bytes
    const putRes = await fetch(value.uploadUrl, {
        method: 'PUT',
        headers: {
            Authorization: `Bearer ${liToken}`,
            'Content-Type': 'image/png',
        },
        body: pngBuffer,
    });
    if (!putRes.ok) {
        throw new Error(`Image PUT failed (${putRes.status}): ${await putRes.text()}`);
    }
    return value.image; // urn:li:image:...
}

async function publishToLinkedIn(text, imageUrn) {
    const postRes = await fetch('https://api.linkedin.com/rest/posts', {
        method: 'POST',
        headers: liHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
            author: liAuthor,
            commentary: text,
            visibility: 'PUBLIC',
            distribution: {
                feedDistribution: 'MAIN_FEED',
                targetEntities: [],
                thirdPartyDistributionChannels: [],
            },
            lifecycleState: 'PUBLISHED',
            content: {
                media: { id: imageUrn },
            },
        }),
    });
    if (!postRes.ok) {
        throw new Error(`Post creation failed (${postRes.status}): ${await postRes.text()}`);
    }
    return postRes.headers.get('x-restli-id');
}

// Read last processed Telegram update ID
let offset = 0;
if (fs.existsSync(OFFSET_FILE)) {
    offset = Number(fs.readFileSync(OFFSET_FILE, 'utf8').trim()) || 0;
}

const tgRes = await fetch(
    `https://api.telegram.org/bot${telegramToken}/getUpdates?offset=${offset}`
);
const tgData = await tgRes.json();
const updates = tgData.result || [];

if (updates.length === 0) {
    console.log('No new Telegram actions.');
    process.exit(0);
}

for (const update of updates) {
    offset = update.update_id + 1;

    // A. Handle Reply-to-Edit
    const msg = update.message;
    if (msg?.reply_to_message?.text && msg.text) {
        const match = msg.reply_to_message.text.match(/Row:(\d+)/);
        if (match && String(msg.chat.id) === String(telegramChatId)) {
            const rowNumber = Number(match[1]);
            const editedText = msg.text.trim();

            await sheets.spreadsheets.values.update({
                spreadsheetId,
                range: `Sheet1!D${rowNumber}:E${rowNumber}`,
                valueInputOption: 'USER_ENTERED',
                requestBody: { values: [[editedText, 'pending_review']] },
            });

            await sendTelegram(
                `✅ Updated Draft [Row:${rowNumber}]\n\n${editedText}\n\n✏️ Reply again to tweak further, or tap Approve below.`,
                {
                    inline_keyboard: [
                        [
                            { text: '✅ Approve & Publish', callback_data: `approve:${rowNumber}` },
                            { text: '❌ Skip', callback_data: `skip:${rowNumber}` },
                        ],
                    ],
                }
            );
            console.log(`Updated row ${rowNumber} and sent fresh Approve button.`);
        }
        continue;
    }

    // A2. Handle Reply-to-Photo (edit Card_Stat in column G)
    if (msg?.reply_to_message?.caption && msg.text) {
        const match = msg.reply_to_message.caption.match(/Row:(\d+)/);
        if (match && String(msg.chat.id) === String(telegramChatId)) {
            const rowNumber = Number(match[1]);
            const newCardStat = msg.text.trim();

            // Update Column G (Card_Stat)
            await sheets.spreadsheets.values.update({
                spreadsheetId,
                range: `Sheet1!G${rowNumber}`,
                valueInputOption: 'USER_ENTERED',
                requestBody: { values: [[newCardStat]] },
            });

            // Fetch Source_Report (Column B) to re-render the preview card
            const srcRes = await sheets.spreadsheets.values.get({
                spreadsheetId,
                range: `Sheet1!B${rowNumber}`,
            });
            const sourceReport = srcRes.data.values?.[0]?.[0] || '';

            const pngBuffer = generateStatCardPng({
                stat: newCardStat,
                source: sourceReport,
            });

            const formData = new FormData();
            formData.append('chat_id', telegramChatId);
            formData.append(
                'caption',
                `✅ Updated card [Row:${rowNumber}]\n${newCardStat}\n\n✏️ Reply again to tweak further.`
            );
            formData.append('photo', new Blob([pngBuffer], { type: 'image/png' }), 'card.png');

            await fetch(`https://api.telegram.org/bot${telegramToken}/sendPhoto`, {
                method: 'POST',
                body: formData,
            });

            console.log(`Updated Card_Stat for row ${rowNumber} and sent new preview.`);
        }
        continue;
    }

    // B. Handle Button Tap (Approve / Skip)
    const cb = update.callback_query;
    if (!cb?.data) continue;

    // Stop the Telegram loading spinner on the button
    await fetch(`https://api.telegram.org/bot${telegramToken}/answerCallbackQuery`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ callback_query_id: cb.id }),
    });

    if (String(cb.message?.chat?.id) !== String(telegramChatId)) continue;

    const [action, rowStr] = cb.data.split(':');
    const rowNumber = Number(rowStr);

    if (action === 'skip') {
        await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `Sheet1!E${rowNumber}`,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [['skipped']] },
        });
        await sendTelegram(`⏭️ Skipped row ${rowNumber}.`);
        console.log(`Skipped row ${rowNumber}.`);
    } else if (action === 'approve') {
        const rowRes = await sheets.spreadsheets.values.get({
            spreadsheetId,
            range: `Sheet1!A${rowNumber}:G${rowNumber}`,
        });
        const row = rowRes.data.values?.[0] || [];
        const status = (row[4] || '').trim().toLowerCase();
        if (status === 'posted' || status === 'skipped') {
            console.log(`Row ${rowNumber} is already "${status}" — skipping duplicate publish.`);
            continue;
        }
        const sourceReport = row[1] || '';
        const draftPost = row[3] || '';
        const cardStat = row[6] || sourceReport;

        const pngBuffer = generateStatCardPng({ stat: cardStat, source: sourceReport });
        const imageUrn = await uploadImageToLinkedIn(pngBuffer);
        const postUrn = await publishToLinkedIn(draftPost, imageUrn);

        await sheets.spreadsheets.values.update({
            spreadsheetId,
            range: `Sheet1!E${rowNumber}`,
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: [['posted']] },
        });

        await sendTelegram(`🚀 Published row ${rowNumber} to LinkedIn!\nPost URN: ${postUrn}`);
        console.log(`Published row ${rowNumber}: ${postUrn}`);
    }
}

fs.writeFileSync(OFFSET_FILE, String(offset), 'utf8');