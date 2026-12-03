const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str).replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/**
 * Generates a lightweight deterministic key for caching summaries of the same email.
 */
export function buildEmailKey(email) {
  const seed = [
    email?.provider || 'generic',
    (email?.subject || '').trim().slice(0, 120),
    (email?.senderEmail || email?.sender || '').trim().slice(0, 80),
    (email?.bodyText || '').trim().slice(0, 300),
  ].join('|');

  let h1 = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h1 ^= seed.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193);
  }
  return `mail_${(h1 >>> 0).toString(36)}_${seed.length}`;
}

/**
 * Strips non-UTF-8 lone surrogates, Unicode replacement characters,
 * Private Use Area icon-font glyphs (e.g. Outlook Fluent UI □ boxes),
 * and invisible control/zero-width characters.
 */
export function stripInvalidText(str) {
  if (!str) return '';
  const input = String(str);
  let validUtf = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        validUtf += input[i] + input[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    validUtf += input[i];
  }

  return validUtf
    .replace(/[\uE000-\uF8FF\uFFFC\uFFFD]/g, '')
    .replace(/[\u{F0000}-\u{10FFFF}]/gu, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
    .replace(/[\u00AD\u034F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\uFEFF]/g, '');
}

const QUOTE_MARKERS = [
  /^\s*-{4,}\s*原始邮件\s*-{4,}\s*$/m,
  /^\s*-{4,}\s*Original Message\s*-{4,}\s*$/im,
  /^\s*-{2,}\s*Forwarded message\s*-{2,}\s*$/im,
  /^\s*在\s*\d{4}[-/年]\d{1,2}[-/月]\d{1,2}.*?写道[:：]\s*$/m,
  /^\s*On\s+.{5,80}\s+wrote:\s*$/im,
  /^\s*发件人[:：]\s*.+\n\s*发送时间[:：]/m,
  /^\s*From:\s*.+\n\s*(?:Sent|Date):/im,
];

/**
 * Normalizes whitespace and optionally removes quoted reply history.
 */
export function cleanEmailText(text, { stripQuotes = true } = {}) {
  if (!text) return '';
  let normalized = stripInvalidText(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n');

  if (stripQuotes) {
    let earliestIdx = -1;
    for (const pattern of QUOTE_MARKERS) {
      const match = pattern.exec(normalized);
      if (match && match.index > 20) {
        if (earliestIdx === -1 || match.index < earliestIdx) {
          earliestIdx = match.index;
        }
      }
    }
    if (earliestIdx > 0) {
      normalized = normalized.slice(0, earliestIdx);
    }

    // Remove '>' quoted lines while preserving non-quoted content
    const lines = normalized.split('\n');
    const kept = [];
    for (const line of lines) {
      if (/^\s*>+/.test(line)) {
        continue;
      }
      kept.push(line);
    }
    normalized = kept.join('\n');
  }

  return normalized.replace(/\n{3,}/g, '\n\n').trim();
}

export function isSafeLinkUrl(rawUrl) {
  const cleaned = String(rawUrl || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!cleaned) return '';

  if (/^mailto:[^\s<>"']+$/i.test(cleaned)) {
    return cleaned;
  }

  if (!/^https?:\/\//i.test(cleaned)) {
    return '';
  }

  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    return '';
  }
  return '';
}

export function isSafeImageUrl(rawUrl) {
  const cleaned = String(rawUrl || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (!cleaned) return '';

  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.href;
      }
    } catch {
      return '';
    }
    return '';
  }

  const dataMatch = /^data:image\/(png|jpeg|jpg|gif|webp|bmp|avif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(
    cleaned
  );
  if (dataMatch) {
    const mimeSub = dataMatch[1].toLowerCase();
    const b64 = dataMatch[2].replace(/\s+/g, '');
    if (b64) {
      return `data:image/${mimeSub};base64,${b64}`;
    }
  }

  return '';
}

function countChar(str, ch) {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === ch) count++;
  }
  return count;
}

function trimTrailingUrlPunctuation(url) {
  let out = String(url || '');
  const trailingRe = /[.,;:!?，。；：！？、）》」】]+$/;

  while (out.length > 0) {
    const next = out.replace(trailingRe, '');
    if (next !== out) {
      out = next;
      continue;
    }
    if (out.endsWith(')') && countChar(out, ')') > countChar(out, '(')) {
      out = out.slice(0, -1);
      continue;
    }
    if (out.endsWith(']') && countChar(out, ']') > countChar(out, '[')) {
      out = out.slice(0, -1);
      continue;
    }
    break;
  }

  return out;
}

const URL_MATCH_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/gi;

const ENTITY_PATTERNS = [
  {
    type: 'url',
    regex: URL_MATCH_PATTERN,
    className: 'hl-url',
  },
  {
    type: 'money',
    regex: /(?:[¥￥$€£]\s?\d[\d,]*(?:\.\d{1,2})?|\d[\d,]*(?:\.\d{1,2})?\s?(?:元|万元|美元|USD|RMB|CNY|EUR))/g,
    className: 'hl-money',
  },
  {
    type: 'code',
    regex: /(?:(?:验证码|校验码|动态码|提取码|code|OTP|PIN)[：:\s]*[A-Za-z0-9]{4,8})/gi,
    className: 'hl-code',
  },
  {
    type: 'date',
    regex: /(?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:\s*\d{1,2}:\d{2})?|\d{1,2}月\d{1,2}日(?:\s*[上下]午)?(?:\s*\d{1,2}:\d{2})?|(?:今天|明天|后天|本周[一二三四五六日天]|下周[一二三四五六日天]|月底前|本周五前)(?:\s*\d{1,2}:\d{2})?|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,\s*\d{4})?)/gi,
    className: 'hl-date',
  },
];

function renderSafeUrlAnchor(rawText, extraClass = '') {
  const safe = isSafeLinkUrl(rawText);
  if (!safe) return escapeHtml(rawText);
  const cls = extraClass ? `reader-link ${extraClass}` : 'reader-link';
  return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer" class="${cls}">${escapeHtml(rawText)}</a>`;
}

function renderMatchedPlainText(text, patterns) {
  const input = String(text || '');
  if (!input) return '';

  const matches = [];
  for (const spec of patterns) {
    spec.regex.lastIndex = 0;
    let m;
    while ((m = spec.regex.exec(input)) !== null) {
      if (!m[0]) break;
      let val = m[0];
      if (spec.type === 'url') {
        val = trimTrailingUrlPunctuation(val);
        if (!val) continue;
      }
      matches.push({
        type: spec.type,
        start: m.index,
        end: m.index + val.length,
        className: spec.className,
        value: val,
      });
    }
  }

  // Sort by start position, then longest match first, and drop overlapping spans
  matches.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));

  let cursor = 0;
  let out = '';
  for (const item of matches) {
    if (item.start < cursor) continue;
    if (item.start > cursor) {
      out += escapeHtml(input.slice(cursor, item.start));
    }
    if (item.type === 'url') {
      out += renderSafeUrlAnchor(item.value, item.className);
    } else {
      out += `<mark class="${item.className}">${escapeHtml(item.value)}</mark>`;
    }
    cursor = item.end;
  }

  if (cursor < input.length) {
    out += escapeHtml(input.slice(cursor));
  }
  return out;
}

/**
 * Escapes plain text safely and converts http/https URLs into clickable links.
 */
export function linkifyTextToHtml(text) {
  return renderMatchedPlainText(text, [
    {
      type: 'url',
      regex: new RegExp(URL_MATCH_PATTERN.source, 'gi'),
      className: '',
    },
  ]);
}

/**
 * Safely escapes plain text first, linkifies URLs, and highlights key entities with <mark> spans.
 */
export function highlightTextToHtml(text) {
  return renderMatchedPlainText(text, ENTITY_PATTERNS);
}

const FORBIDDEN_HTML_TAGS = new Set([
  'script',
  'style',
  'head',
  'title',
  'meta',
  'link',
  'base',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'template',
  'noscript',
]);

const ALLOWED_HTML_TAGS = new Set([
  'p',
  'div',
  'span',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'blockquote',
  'pre',
  'code',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'sub',
  'sup',
  'small',
  'mark',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'figure',
  'figcaption',
  'center',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
]);

const VOID_ALLOWED_TAGS = new Set(['br', 'hr']);

const BASIC_ENTITY_MAP = {
  nbsp: ' ',
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  zwnj: '',
  zwj: '',
  shy: '',
  lrm: '',
  rlm: '',
  hairsp: ' ',
  thinsp: ' ',
  ensp: ' ',
  emsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '...',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
};

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 ? String.fromCodePoint(cp) : '';
    })
    .replace(/&([a-zA-Z]+);/g, (full, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(BASIC_ENTITY_MAP, key)
        ? BASIC_ENTITY_MAP[key]
        : full;
    });
}

function isTrackingPixelDimensions(widthRaw, heightRaw) {
  const parseDim = (val) => {
    const s = String(val || '').trim();
    if (!/^\d+(?:\.\d+)?(?:px)?$/i.test(s)) return null;
    const n = parseFloat(s);
    return Number.isFinite(n) ? n : null;
  };
  const w = parseDim(widthRaw);
  const h = parseDim(heightRaw);
  if ((w !== null && w <= 0) || (h !== null && h <= 0)) return true;
  if (w !== null && h !== null && w <= 2 && h <= 2) return true;
  return false;
}

function pickSafeImgAttributes({ src, dataSrc, dataOriginal, alt, width, height }) {
  if (isTrackingPixelDimensions(width, height)) return '';

  const candidates = [];
  if (src && !/^cid:/i.test(String(src).trim())) {
    candidates.push(src);
  }
  if (dataSrc) candidates.push(dataSrc);
  if (dataOriginal) candidates.push(dataOriginal);
  if (src && !candidates.includes(src)) candidates.push(src);

  let safeSrc = '';
  for (const cand of candidates) {
    const validated = isSafeImageUrl(cand);
    if (validated) {
      safeSrc = validated;
      break;
    }
  }
  if (!safeSrc) return '';

  const cleanAlt = stripInvalidText(alt || '').trim().slice(0, 160);
  return `<img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(cleanAlt)}" class="reader-img" loading="lazy" referrerpolicy="no-referrer" />`;
}

function renderSafeTextChunk(text, { inLink = false, highlight = true } = {}) {
  const clean = stripInvalidText(text);
  if (!clean) return '';
  if (inLink) return escapeHtml(clean);
  return highlight ? highlightTextToHtml(clean) : linkifyTextToHtml(clean);
}

function isHiddenInlineStyle(styleStr) {
  return /display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all/i.test(String(styleStr || ''));
}

function sanitizeViaDomParser(rawHtml, { showImages, highlight, stripQuotes }) {
  const doc = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  const rootNode = doc.body || doc.documentElement;
  if (!rootNode) return '';

  const isQuoteElement = (el) => {
    const id = String(el.id || '');
    const cls = ` ${String(el.className || '')} `;
    if (id === 'divRplyFwdMsg' || id === 'appendonsend') return true;
    if (/\s(?:gmail_quote|yahoo_quoted|OutlookMessageHeader)\s/.test(cls)) return true;
    if (el.tagName.toLowerCase() === 'blockquote' && String(el.getAttribute('type') || '').toLowerCase() === 'cite') {
      return true;
    }
    return false;
  };

  const serializeNode = (node, ctx = { inLink: false }) => {
    if (!node) return '';
    if (node.nodeType === 3) {
      return renderSafeTextChunk(node.nodeValue || '', {
        inLink: ctx.inLink,
        highlight,
      });
    }
    if (node.nodeType !== 1) return '';

    const tag = String(node.tagName || '').toLowerCase();
    if (FORBIDDEN_HTML_TAGS.has(tag)) return '';
    if (node.hasAttribute('hidden')) return '';
    if (String(node.getAttribute('aria-hidden') || '').toLowerCase() === 'true') return '';
    if (isHiddenInlineStyle(node.getAttribute('style'))) return '';
    if (stripQuotes && isQuoteElement(node)) return '';

    if (tag === 'img') {
      if (!showImages) return '';
      return pickSafeImgAttributes({
        src: node.getAttribute('src'),
        dataSrc: node.getAttribute('data-src'),
        dataOriginal: node.getAttribute('data-original'),
        alt: node.getAttribute('alt'),
        width: node.getAttribute('width'),
        height: node.getAttribute('height'),
      });
    }

    if (tag === 'br') return '<br />';
    if (tag === 'hr') return '<hr />';

    if (tag === 'a') {
      const safeHref = isSafeLinkUrl(node.getAttribute('href'));
      const childInLink = Boolean(safeHref) || ctx.inLink;
      const childrenHtml = Array.from(node.childNodes)
        .map((ch) => serializeNode(ch, { inLink: childInLink }))
        .join('');
      if (!safeHref || ctx.inLink) return childrenHtml;
      if (!childrenHtml.trim()) return '';
      return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer" class="reader-link">${childrenHtml}</a>`;
    }

    const childrenHtml = Array.from(node.childNodes)
      .map((ch) => serializeNode(ch, ctx))
      .join('');

    if (!ALLOWED_HTML_TAGS.has(tag)) {
      return childrenHtml;
    }

    let attrs = '';
    if (tag === 'td' || tag === 'th') {
      const colspan = parseInt(node.getAttribute('colspan') || '', 10);
      const rowspan = parseInt(node.getAttribute('rowspan') || '', 10);
      if (Number.isFinite(colspan) && colspan > 1 && colspan <= 20) attrs += ` colspan="${colspan}"`;
      if (Number.isFinite(rowspan) && rowspan > 1 && rowspan <= 20) attrs += ` rowspan="${rowspan}"`;
    }

    return `<${tag}${attrs}>${childrenHtml}</${tag}>`;
  };

  return Array.from(rootNode.childNodes)
    .map((ch) => serializeNode(ch, { inLink: false }))
    .join('')
    .trim();
}

function parseTagAttributes(attrStr) {
  const attrs = {};
  const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = attrRe.exec(String(attrStr || ''))) !== null) {
    const key = m[1].toLowerCase();
    const rawVal = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtmlEntities(rawVal);
  }
  return attrs;
}

function sanitizeViaTokenFallback(rawHtml, { showImages, highlight, stripQuotes }) {
  let html = String(rawHtml || '').replace(/<!--[\s\S]*?-->/g, '');
  // Strip raw-text forbidden containers cleanly first
  html = html
    .replace(
      /<\s*(script|style|head|title|iframe|frame|frameset|object|embed|applet|svg|math|form|noscript|template)\b[^>]*>[\s\S]*?<\/\s*\1\s*>/gi,
      ''
    )
    .replace(
      /<\s*(?:meta|link|base|input|button|select|textarea)\b[^>]*\/?>/gi,
      ''
    );

  const tokens = html.split(/(<[^>]+>)/g);
  const out = [];
  const linkStack = [];
  const tagStack = [];
  let skipState = null; // { tag, depth }

  const isQuoteAttrs = (tag, attrs) => {
    const id = String(attrs.id || '');
    const cls = ` ${String(attrs.class || '')} `;
    if (id === 'divRplyFwdMsg' || id === 'appendonsend') return true;
    if (/\s(?:gmail_quote|yahoo_quoted|OutlookMessageHeader)\s/.test(cls)) return true;
    if (tag === 'blockquote' && String(attrs.type || '').toLowerCase() === 'cite') return true;
    return false;
  };

  for (const tok of tokens) {
    if (!tok) continue;

    if (!tok.startsWith('<')) {
      if (skipState) continue;
      const decoded = decodeHtmlEntities(tok);
      const inLink = linkStack.some(Boolean);
      const rendered = renderSafeTextChunk(decoded, { inLink, highlight });
      if (rendered) out.push(rendered);
      continue;
    }

    const closeMatch = /^<\/\s*([a-zA-Z0-9:-]+)\s*>$/.exec(tok);
    if (closeMatch) {
      const closeTag = closeMatch[1].toLowerCase();
      if (skipState) {
        if (closeTag === skipState.tag) {
          skipState.depth -= 1;
          if (skipState.depth <= 0) skipState = null;
        }
        continue;
      }

      if (closeTag === 'a') {
        const wasValid = linkStack.pop();
        if (wasValid) out.push('</a>');
        continue;
      }

      if (ALLOWED_HTML_TAGS.has(closeTag)) {
        const lastIdx = tagStack.lastIndexOf(closeTag);
        if (lastIdx >= 0) {
          while (tagStack.length > lastIdx) {
            const popped = tagStack.pop();
            out.push(`</${popped}>`);
          }
        }
      }
      continue;
    }

    const openMatch = /^<\s*([a-zA-Z0-9:-]+)([\s\S]*?)(\/?)\s*>$/.exec(tok);
    if (!openMatch) continue;
    const tag = openMatch[1].toLowerCase();
    const attrStr = openMatch[2] || '';
    const selfClosing =
      openMatch[3] === '/' || VOID_ALLOWED_TAGS.has(tag) || tag === 'img';

    if (skipState) {
      if (!selfClosing && tag === skipState.tag) {
        skipState.depth += 1;
      }
      continue;
    }

    if (FORBIDDEN_HTML_TAGS.has(tag)) continue;

    const attrs = parseTagAttributes(attrStr);
    const isHidden =
      Object.prototype.hasOwnProperty.call(attrs, 'hidden') ||
      String(attrs['aria-hidden'] || '').toLowerCase() === 'true' ||
      isHiddenInlineStyle(attrs.style);
    const isQuote = stripQuotes && isQuoteAttrs(tag, attrs);

    if (isHidden || isQuote) {
      if (!selfClosing) {
        skipState = { tag, depth: 1 };
      }
      continue;
    }

    if (tag === 'img') {
      if (!showImages) continue;
      const imgHtml = pickSafeImgAttributes({
        src: attrs.src,
        dataSrc: attrs['data-src'],
        dataOriginal: attrs['data-original'],
        alt: attrs.alt,
        width: attrs.width,
        height: attrs.height,
      });
      if (imgHtml) out.push(imgHtml);
      continue;
    }

    if (tag === 'br') {
      out.push('<br />');
      continue;
    }
    if (tag === 'hr') {
      out.push('<hr />');
      continue;
    }

    if (tag === 'a') {
      const safeHref = isSafeLinkUrl(attrs.href);
      const alreadyInLink = linkStack.some(Boolean);
      if (safeHref && !alreadyInLink && !selfClosing) {
        linkStack.push(true);
        out.push(`<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer" class="reader-link">`);
      } else if (!selfClosing) {
        linkStack.push(false);
      }
      continue;
    }

    if (ALLOWED_HTML_TAGS.has(tag)) {
      let safeAttr = '';
      if (tag === 'td' || tag === 'th') {
        const colspan = parseInt(attrs.colspan || '', 10);
        const rowspan = parseInt(attrs.rowspan || '', 10);
        if (Number.isFinite(colspan) && colspan > 1 && colspan <= 20) safeAttr += ` colspan="${colspan}"`;
        if (Number.isFinite(rowspan) && rowspan > 1 && rowspan <= 20) safeAttr += ` rowspan="${rowspan}"`;
      }
      out.push(`<${tag}${safeAttr}>`);
      if (selfClosing) {
        out.push(`</${tag}>`);
      } else {
        tagStack.push(tag);
      }
    }
  }

  while (linkStack.length > 0) {
    if (linkStack.pop()) out.push('</a>');
  }
  while (tagStack.length > 0) {
    out.push(`</${tagStack.pop()}>`);
  }

  // Drop empty anchor wrappers (e.g., <a> wrapping only a hidden tracking pixel or hidden image)
  return out
    .join('')
    .replace(/<a\b[^>]*>\s*<\/a>/gi, '')
    .trim();
}

/**
 * Sanitizes raw email HTML for safe display in the Reader pane:
 * preserves safe images (http/https + data:image/(png|jpeg|gif|webp|bmp|avif))
 * and safe clickable links (<a href> + auto-linkified plain URLs), while stripping
 * scripts, inline event handlers, styles, tracking pixels, and dangerous URI schemes.
 */
export function sanitizeEmailHtml(
  rawHtml,
  { showImages = true, highlight = true, stripQuotes = true } = {}
) {
  const input = String(rawHtml || '').trim();
  if (!input) return '';

  if (typeof DOMParser !== 'undefined') {
    return sanitizeViaDomParser(input, { showImages, highlight, stripQuotes });
  }
  return sanitizeViaTokenFallback(input, { showImages, highlight, stripQuotes });
}
