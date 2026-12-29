import { Resvg } from '@resvg/resvg-js';

const FONT_FAMILY = 'Arial, Liberation Sans, Helvetica, sans-serif';

function normalizeWhitespace(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function formatCardSource(rawSource) {
  const text = normalizeWhitespace(rawSource)
    .replace(/\s*\(Search\)/gi, '')
    .trim();
  if (!text) return '';

  // Extract "McKinsey Insights" from "Article Title (McKinsey Insights)"
  const match = text.match(/\(([^()]+)\)\s*$/);
  return match ? match[1].trim() : text;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Estimate Arial/Liberation Sans widths for SVG text wrapping without Canvas.
function estimateTextWidth(
  text,
  fontSize,
  { letterSpacing = 0, boldMultiplier = 1 } = {}
) {
  let width = 0;
  let charCount = 0;

  for (const char of text) {
    charCount += 1;
    let factor = 0.53;

    if (char === ' ') {
      factor = 0.28;
    } else if ("ilIj|.,:;!'`".includes(char)) {
      factor = 0.27;
    } else if ('frt'.includes(char)) {
      factor = 0.33;
    } else if ('mM@%&'.includes(char)) {
      factor = 0.88;
    } else if (char === 'W') {
      factor = 0.95;
    } else if (char === 'w') {
      factor = 0.74;
    } else if (/[A-Z]/.test(char)) {
      factor = 0.68;
    } else if (/[0-9]/.test(char)) {
      factor = 0.56;
    } else if (char === '—') {
      factor = 1.0;
    }

    width += fontSize * factor * boldMultiplier;
  }

  return width + Math.max(0, charCount - 1) * letterSpacing;
}

// Break a single oversized token (e.g., a long URL) so it fits maxWidth.
function splitLongWord(word, maxWidth, fontSize, boldMultiplier = 1) {
  const chunks = [];
  let current = '';

  for (const char of word) {
    const candidate = current + char;
    if (
      estimateTextWidth(candidate, fontSize, { boldMultiplier }) <= maxWidth ||
      !current
    ) {
      current = candidate;
    } else {
      chunks.push(current);
      current = char;
    }
  }

  if (current) {
    chunks.push(current);
  }

  return chunks;
}

// Wrap text according to estimated pixel width.
function wrapText(text, maxWidth, fontSize, boldMultiplier = 1) {
  const normalized = normalizeWhitespace(text);
  if (!normalized) return [];

  const words = normalized.split(' ');
  const lines = [];
  let currentLine = '';

  for (const word of words) {
    const candidate = currentLine ? `${currentLine} ${word}` : word;

    if (
      estimateTextWidth(candidate, fontSize, { boldMultiplier }) <= maxWidth
    ) {
      currentLine = candidate;
      continue;
    }

    if (currentLine) {
      lines.push(currentLine);
      currentLine = '';
    }

    if (estimateTextWidth(word, fontSize, { boldMultiplier }) <= maxWidth) {
      currentLine = word;
    } else {
      const chunks = splitLongWord(word, maxWidth, fontSize, boldMultiplier);
      lines.push(...chunks.slice(0, -1));
      currentLine = chunks[chunks.length - 1];
    }
  }

  if (currentLine) {
    lines.push(currentLine);
  }

  return lines;
}

// Truncate single-line text with "..." if it exceeds maxWidth (or forceEllipsis is true).
function truncateToWidth(
  text,
  maxWidth,
  fontSize,
  { letterSpacing = 0, boldMultiplier = 1, forceEllipsis = false } = {}
) {
  const normalized = normalizeWhitespace(text);
  if (!normalized && !forceEllipsis) return '';

  if (
    !forceEllipsis &&
    estimateTextWidth(normalized, fontSize, { letterSpacing, boldMultiplier }) <=
    maxWidth
  ) {
    return normalized;
  }

  const ellipsis = '...';
  if (
    estimateTextWidth(ellipsis, fontSize, { letterSpacing, boldMultiplier }) >
    maxWidth
  ) {
    return '';
  }

  const base = normalized.replace(/\.+$/, '').trimEnd();
  const fullWithEllipsis = `${base}${ellipsis}`;

  if (
    estimateTextWidth(fullWithEllipsis, fontSize, {
      letterSpacing,
      boldMultiplier,
    }) <= maxWidth
  ) {
    return fullWithEllipsis;
  }

  const chars = Array.from(base);
  while (chars.length > 0) {
    chars.pop();
    const candidate = `${chars.join('').trimEnd()}${ellipsis}`;
    if (
      estimateTextWidth(candidate, fontSize, {
        letterSpacing,
        boldMultiplier,
      }) <= maxWidth
    ) {
      return candidate;
    }
  }

  return ellipsis;
}

// Calculate the title layout dynamically with a safe truncation fallback.
function createTitleLayout(stat) {
  const safeStat = normalizeWhitespace(stat);

  const leftMargin = 80;
  const maxTitleWidth = 760;

  const contentTop = 80;
  const contentBottom = 465;
  const availableHeight = contentBottom - contentTop;

  const accentHeight = 3;
  const accentGap = 25;

  const maxFontSize = 56;
  const minFontSize = 32;
  const boldMultiplier = 1.06;

  for (let fontSize = maxFontSize; fontSize >= minFontSize; fontSize -= 1) {
    const lineHeight = Math.round(fontSize * 1.32);
    const lines = wrapText(safeStat, maxTitleWidth, fontSize, boldMultiplier);
    const textHeight =
      lines.length > 0 ? fontSize + (lines.length - 1) * lineHeight : 0;
    const totalHeight = accentHeight + accentGap + textHeight;

    if (totalHeight <= availableHeight) {
      return {
        lines,
        fontSize,
        lineHeight,
        leftMargin,
        accentHeight,
        accentGap,
        totalHeight,
        blockTop: Math.round(contentTop + (availableHeight - totalHeight) / 2),
      };
    }
  }

  // Fallback: fit max lines at minFontSize and truncate the final line cleanly.
  const fontSize = minFontSize;
  const lineHeight = Math.round(fontSize * 1.32);
  const maxLines = Math.max(
    1,
    Math.floor((availableHeight - accentHeight - accentGap - fontSize) / lineHeight) + 1
  );

  const fullLines = wrapText(safeStat, maxTitleWidth, fontSize, boldMultiplier);
  const lines = fullLines.slice(0, maxLines);

  if (fullLines.length > maxLines) {
    const lastIndex = lines.length - 1;
    lines[lastIndex] = truncateToWidth(
      lines[lastIndex],
      maxTitleWidth,
      fontSize,
      { boldMultiplier, forceEllipsis: true }
    );
  }

  const textHeight =
    lines.length > 0 ? fontSize + (lines.length - 1) * lineHeight : 0;
  const totalHeight = accentHeight + accentGap + textHeight;

  return {
    lines,
    fontSize,
    lineHeight,
    leftMargin,
    accentHeight,
    accentGap,
    totalHeight,
    blockTop: Math.round(contentTop + (availableHeight - totalHeight) / 2),
  };
}

export function generateStatCardPng({
  stat,
  source = '',
  author = 'Raghav Sharma',
} = {}) {
  // ── DYNAMIC TITLE LAYOUT ──────────────────────────────
  const {
    lines,
    fontSize,
    lineHeight,
    leftMargin,
    accentHeight,
    accentGap,
    blockTop,
  } = createTitleLayout(stat);

  const accentY = blockTop;
  const firstBaseline = blockTop + accentHeight + accentGap + fontSize;

  const textElements =
    lines.length > 0
      ? `<text font-family="${FONT_FAMILY}" font-size="${fontSize}" font-weight="600" fill="#F1F0EC">${lines
        .map(
          (line, i) =>
            `<tspan x="${leftMargin}" y="${firstBaseline + i * lineHeight}">${escapeXml(line)}</tspan>`
        )
        .join('')}</text>`
      : '';

  // ── FOOTER TRUNCATION (NO COLLISION) ──────────────────
  const footerWidth = 1040; // x=80 to x=1120
  const footerGap = 48;

  const authorFontSize = 19;
  const authorLetterSpacing = 0.5;
  const authorBoldMultiplier = 1.06;

  const sourceFontSize = 17;
  const sourceLetterSpacing = 1.2;

  const safeAuthor = truncateToWidth(author, 320, authorFontSize, {
    letterSpacing: authorLetterSpacing,
    boldMultiplier: authorBoldMultiplier,
  });

  const authorWidth = safeAuthor
    ? estimateTextWidth(safeAuthor, authorFontSize, {
      letterSpacing: authorLetterSpacing,
      boldMultiplier: authorBoldMultiplier,
    })
    : 0;

  const maxSourceWidth = safeAuthor
    ? footerWidth - authorWidth - footerGap
    : footerWidth;

  const displaySource = formatCardSource(source);
  const safeSource = truncateToWidth(displaySource, maxSourceWidth, sourceFontSize, {
    letterSpacing: sourceLetterSpacing,
  });

  const sourceElement = safeSource
    ? `<text x="80" y="553" font-family="${FONT_FAMILY}" font-size="${sourceFontSize}" letter-spacing="${sourceLetterSpacing}" fill="#A99C87">${escapeXml(safeSource)}</text>`
    : '';

  const authorElement = safeAuthor
    ? `<text x="1120" y="553" font-family="${FONT_FAMILY}" font-size="${authorFontSize}" font-weight="600" letter-spacing="${authorLetterSpacing}" fill="#E8DDC9" text-anchor="end">${escapeXml(safeAuthor)}</text>`
    : '';

  // ── SVG DESIGN ────────────────────────────────────────
  const svg = `
  <svg width="1200" height="627" viewBox="0 0 1200 627"
       xmlns="http://www.w3.org/2000/svg">

    <defs>
      <!-- Warm, almost-black desert atmosphere -->
      <linearGradient id="background" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#211F19"/>
        <stop offset="55%" stop-color="#171713"/>
        <stop offset="100%" stop-color="#292116"/>
      </linearGradient>

      <!-- Subtle desert sun -->
      <radialGradient id="sun">
        <stop offset="0%" stop-color="#D9B887" stop-opacity="0.22"/>
        <stop offset="65%" stop-color="#B58A58" stop-opacity="0.09"/>
        <stop offset="100%" stop-color="#B58A58" stop-opacity="0"/>
      </radialGradient>

      <!-- Atmospheric dune shading -->
      <linearGradient id="dune" x1="0" y1="0" x2="0.8" y2="1">
        <stop offset="0%" stop-color="#8C704E" stop-opacity="0.24"/>
        <stop offset="100%" stop-color="#4B3B29" stop-opacity="0.03"/>
      </linearGradient>

      <linearGradient id="dune2" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0%" stop-color="#C19A69" stop-opacity="0.04"/>
        <stop offset="100%" stop-color="#C19A69" stop-opacity="0.18"/>
      </linearGradient>
    </defs>

    <!-- Background -->
    <rect width="1200" height="627" fill="url(#background)"/>

    <!-- Architectural sun / planetary form -->
    <circle cx="1010" cy="275" r="240" fill="url(#sun)"/>

    <circle cx="1010" cy="275" r="142"
            fill="none" stroke="#C4A477"
            stroke-width="1" opacity="0.16"/>

    <circle cx="1010" cy="275" r="180"
            fill="none" stroke="#C4A477"
            stroke-width="1" opacity="0.09"/>

    <!-- Fine horizon lines -->
    <path d="M760 360 Q930 325 1200 370"
          fill="none" stroke="#C4A477"
          stroke-width="1" opacity="0.18"/>

    <path d="M805 385 Q1000 345 1200 398"
          fill="none" stroke="#C4A477"
          stroke-width="1" opacity="0.12"/>

    <!-- Abstract overlapping desert dunes -->
    <path d="M650 627
             Q805 490 930 475
             Q1040 463 1200 510
             L1200 627 Z"
          fill="url(#dune)"/>

    <path d="M830 627
             Q950 520 1070 525
             Q1140 530 1200 555
             L1200 627 Z"
          fill="url(#dune2)"/>

    <path d="M710 627
             Q875 550 1010 575
             Q1100 590 1200 615"
          fill="none" stroke="#B99466"
          stroke-width="1" opacity="0.2"/>

    <!-- Dynamically positioned editorial accent -->
    <rect x="${leftMargin}" y="${accentY}"
          width="38" height="${accentHeight}"
          rx="1.5" fill="#C99C67"/>

    <!-- Dynamically positioned title -->
    ${textElements}

    <!-- Subtle divider -->
    <line x1="80" y1="505" x2="1120" y2="505"
          stroke="#82745F" stroke-width="1" opacity="0.38"/>

    <!-- Footer -->
    ${sourceElement}
    ${authorElement}

  </svg>`;

  // ── PNG RENDERING ─────────────────────────────────────
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1200 },
  });

  return resvg.render().asPng();
}