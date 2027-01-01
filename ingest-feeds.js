import 'dotenv/config';
import { google } from 'googleapis';
import { GoogleGenAI } from '@google/genai';
import Parser from 'rss-parser';

const FEEDS = [
    // Direct editorial RSS feeds (richer summaries)
    {
        name: 'McKinsey Insights',
        url: 'https://www.mckinsey.com/Insights/rss.aspx',
    },
    {
        name: 'Harvard Business Review',
        url: 'https://feeds.harvardbusiness.org/harvardbusiness/',
    },
    {
        name: 'MIT Sloan Management Review',
        url: 'https://sloanreview.mit.edu/feed/',
    },

    // Dynamic search feeds via Google News RSS (past 7 days)
    {
        name: 'BCG Insights (Search)',
        url: 'https://news.google.com/rss/search?q=site:bcg.com+when:7d&hl=en-US&gl=US&ceid=US:en',
    },
    {
        name: 'Bain Insights (Search)',
        url: 'https://news.google.com/rss/search?q=site:bain.com+when:7d&hl=en-US&gl=US&ceid=US:en',
    },
    {
        name: 'Deloitte Insights (Search)',
        url: 'https://news.google.com/rss/search?q=site:deloitte.com/us/en/insights+when:7d&hl=en-US&gl=US&ceid=US:en',
    },
];

const SKIP_KEYWORDS = [
    'podcast',
    'webinar',
    'episode',
    'newsletter',
    'listen now',
    'watch now',
    'register now',
    'press release',
];

const MIN_SCORE = 5;
const MAX_NEW_ROWS_PER_RUN = 2;
const MAX_CANDIDATES_FOR_LLM = 12;

function getEnv(name) {
    const value = process.env[name];
    if (!value) throw new Error(`Missing required environment variable: ${name}`);
    return value;
}

function normalizeUrl(url) {
    return String(url ?? '').trim().replace(/\/+$/, '').toLowerCase();
}

function cleanSnippet(text) {
    return String(text ?? '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 600);
}

function isLowSignal(title, snippet) {
    const haystack = `${title} ${snippet}`.toLowerCase();
    return SKIP_KEYWORDS.some((kw) => haystack.includes(kw));
}

function getNextInsightNumber(ids) {
    let maxNum = 0;
    for (const id of ids) {
        const match = String(id ?? '').match(/INS-(\d+)/i);
        if (match) {
            maxNum = Math.max(maxNum, Number(match[1]));
        }
    }
    return maxNum + 1;
}

async function getSheetsClient() {
    const auth = new google.auth.GoogleAuth({
        keyFile: 'google-credentials.json',
        scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    });
    return google.sheets({ version: 'v4', auth });
}

async function fetchCandidates(existingUrls) {
    const parser = new Parser({ timeout: 15000 });
    const candidates = [];
    const seenUrls = new Set(existingUrls);

    for (const feed of FEEDS) {
        try {
            const parsed = await parser.parseURL(feed.url);
            const items = parsed.items || [];

            for (const item of items.slice(0, 10)) {
                const url = String(item.link ?? '').trim();
                const normalized = normalizeUrl(url);
                if (!normalized || seenUrls.has(normalized)) continue;

                const title = String(item.title ?? '').trim();
                const snippet = cleanSnippet(item.contentSnippet || item.content || item.summary);
                if (!title || snippet.length < 30) continue;
                if (isLowSignal(title, snippet)) continue;

                seenUrls.add(normalized);
                candidates.push({
                    source: feed.name,
                    title,
                    url,
                    snippet,
                });
            }

            console.log(`Fetched ${feed.name}: ${candidates.length} total candidate(s) so far.`);
        } catch (err) {
            console.warn(`Skipping ${feed.name} (${err.message})`);
        }
    }

    return candidates.slice(0, MAX_CANDIDATES_FOR_LLM);
}

async function scoreAndExtract(ai, candidates) {
    const numbered = candidates
        .map(
            (c, i) =>
                `[${i}] Publication: ${c.source}\nTitle: ${c.title}\nSummary: ${c.snippet}\nURL: ${c.url}`
        )
        .join('\n\n---\n\n');

    const prompt = `You are a strict editor picking consulting & business insights for a LinkedIn audience of engineers, product builders, and operators.

Evaluate the candidate articles below and return a JSON array of ONLY the strong items.
Score each candidate from 1 to 10 on LinkedIn retention potential:
- Specific, concrete takeaway or operational shift (not vague "AI is changing leadership" fluff).
- Contrarian, surprising, or immediately actionable angle that makes readers stop scrolling.
- Note: Items labeled "(Search)" come from Google News RSS and only contain a headline and source name. Score them based on the strength, specificity, and relevance of the headline topic—do NOT penalize them for lacking a long summary.
- STRICT ACCURACY: Use ONLY facts and claims explicitly present in the Title or Summary. Do NOT invent percentages or statistics.

For each item you include, return an object with:
- "index": number (matching [i] above)
- "score": number (1-10)
- "sourceReport": string (concise attribution, e.g., "Title (McKinsey Insights)")
- "insight": string (1-3 crisp sentences capturing the core insight strictly from the provided text)

Return ONLY valid JSON: an array of objects sorted from highest score to lowest.

Candidates:
${numbered}`;

    const response = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: prompt,
        config: {
            responseMimeType: 'application/json',
        },
    });

    const text = response.text?.trim() || '[]';
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed;
}

async function main() {
    const spreadsheetId = getEnv('GOOGLE_SHEET_ID');
    const llmApiKey = getEnv('LLM_API_KEY');

    const sheets = await getSheetsClient();
    const ai = new GoogleGenAI({ apiKey: llmApiKey });

    // 1. Read already-seen URLs from Sheet1 (Col H) and Seen tab (Col A)
    const [existingRes, seenRes] = await Promise.all([
        sheets.spreadsheets.values.get({ spreadsheetId, range: 'Sheet1!A2:H' }),
        sheets.spreadsheets.values.get({ spreadsheetId, range: 'Seen!A2:A' }),
    ]);

    const rows = existingRes.data.values || [];
    const existingIds = rows.map((r) => r[0] || '');
    const existingUrls = new Set(
        [
            ...rows.map((r) => r[7] || ''),
            ...(seenRes.data.values || []).map((r) => r[0] || ''),
        ]
            .map(normalizeUrl)
            .filter(Boolean)
    );

    const candidates = await fetchCandidates(existingUrls);
    if (candidates.length === 0) {
        console.log('No new candidate articles found.');
        return;
    }

    const scored = await scoreAndExtract(ai, candidates);
    console.log('Scores:', scored.map((s) => `[${s.index}] ${s.score}/10 - ${candidates[Number(s.index)]?.title}`));
    const seenWinnerIndices = new Set();
    const winners = scored
        .filter((item) => {
            const rawIdx = item?.index;
            const idx =
                rawIdx === '' || rawIdx === null || rawIdx === undefined
                    ? NaN
                    : Number(rawIdx);
            if (
                !Number.isInteger(idx) ||
                idx < 0 ||
                idx >= candidates.length ||
                seenWinnerIndices.has(idx) ||
                Number(item.score) < MIN_SCORE ||
                String(item.insight ?? '').trim().length === 0
            ) {
                return false;
            }
            seenWinnerIndices.add(idx);
            return true;
        })
        .sort((a, b) => Number(b.score) - Number(a.score))
        .slice(0, MAX_NEW_ROWS_PER_RUN);

    // 2. Append winners to Sheet1 first (if any)
    if (winners.length > 0) {
        let nextNum = getNextInsightNumber(existingIds);
        const newRows = winners.map((w) => {
            const candidate = candidates[Number(w.index)];
            const id = `INS-${String(nextNum).padStart(3, '0')}`;
            nextNum += 1;

            const sourceReport = String(
                w.sourceReport || `${candidate.title} (${candidate.source})`
            ).trim();
            const insight = String(w.insight).trim();

            // Columns A..H: ID | Source_Report | Insight | Draft_Post | Status | (F) | Card_Stat | Source_URL
            return [id, sourceReport, insight, '', 'new', '', '', candidate.url];
        });

        await sheets.spreadsheets.values.append({
            spreadsheetId,
            range: 'Sheet1!A:H',
            valueInputOption: 'USER_ENTERED',
            requestBody: { values: newRows },
        });

        for (const r of newRows) {
            console.log(`Added ${r[0]}: ${r[1]} (${r[7]})`);
        }
    } else {
        console.log(`Checked ${candidates.length} candidate(s); none scored >= ${MIN_SCORE}.`);
    }

    // 3. Record ALL evaluated candidates in Seen (runs once, even if winners.length === 0)
    const winnerIndexSet = new Set(winners.map((w) => Number(w.index)));
    const checkedAt = new Date().toISOString();
    const seenRows = candidates.map((c, idx) => [
        c.url,
        winnerIndexSet.has(idx) ? 'accepted' : 'rejected',
        checkedAt,
    ]);

    await sheets.spreadsheets.values.append({
        spreadsheetId,
        range: 'Seen!A:C',
        valueInputOption: 'USER_ENTERED',
        requestBody: { values: seenRows },
    });

    console.log(`Recorded ${seenRows.length} evaluated URL(s) in Seen.`);
    process.exit(0);
}

main().catch((err) => {
    console.error('ingest-feeds failed:', err);
    process.exit(1);
});