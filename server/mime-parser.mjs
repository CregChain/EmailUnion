import { stripInvalidText } from '../src/shared/sanitizer.js';

function normalizeCharset(charset = 'utf-8') {
  const c = String(charset || 'utf-8').trim().toLowerCase().replace(/^["']|["']$/g, '');
  if (!c || c === 'utf8' || c === 'utf-8') return 'utf-8';
  if (c === 'gb2312' || c === 'gbk' || c === 'cp936' || c === 'x-gbk' || c === 'gb18030') {
    return 'gb18030';
  }
  if (c === 'big5' || c === 'csbig5') return 'big5';
  if (c === 'latin1' || c === 'iso-8859-1' || c === 'us-ascii' || c === 'ascii') return 'latin1';
  return c;
}

export function decodeBytes(bytes, charset = 'utf-8') {
  const norm = normalizeCharset(charset);
  try {
    const decoder = new TextDecoder(norm, { fatal: false });
    return decoder.decode(bytes);
  } catch {
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    } catch {
      return Buffer.from(bytes).toString('utf8');
    }
  }
}

function decodeQuotedPrintableToBytes(str, underscoreAsSpace = false) {
  const cleaned = String(str || '').replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(cleaned.slice(i + 1, i + 3))) {
      out.push(parseInt(cleaned.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (underscoreAsSpace && ch === '_') {
      out.push(0x20);
    } else {
      out.push(cleaned.charCodeAt(i) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

function isLatin1ByteString(str) {
  return Boolean(str) && !/[^\u0000-\u00ff]/.test(str) && /[\u0080-\u00ff]/.test(str);
}

/**
 * Decodes RFC 2047 encoded header words like =?UTF-8?B?...?= and =?GBK?Q?...?=
 */
export function decodeRfc2047(value) {
  if (!value) return '';
  // Remove whitespace between consecutive encoded words per RFC 2047
  const collapsed = String(value).replace(/\?=\s+=\?/g, '?==?');
  const decoded = collapsed.replace(
    /=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g,
    (_, charset, enc, payload) => {
      try {
        const bytes =
          enc.toUpperCase() === 'B'
            ? Uint8Array.from(Buffer.from(payload, 'base64'))
            : decodeQuotedPrintableToBytes(payload, true);
        return decodeBytes(bytes, charset);
      } catch {
        return payload;
      }
    }
  );
  const finalStr = isLatin1ByteString(decoded)
    ? decodeBytes(Uint8Array.from(Buffer.from(decoded, 'latin1')), 'utf-8')
    : decoded;
  return stripInvalidText(finalStr).trim();
}

export function decodeTransferEncoding(rawBody, transferEncoding = '', charset = 'utf-8') {
  const enc = String(transferEncoding || '').trim().toLowerCase();
  if (enc === 'base64') {
    const compact = String(rawBody || '').replace(/\s+/g, '');
    const bytes = Uint8Array.from(Buffer.from(compact, 'base64'));
    return stripInvalidText(decodeBytes(bytes, charset));
  }
  if (enc === 'quoted-printable') {
    const bytes = decodeQuotedPrintableToBytes(rawBody, false);
    return stripInvalidText(decodeBytes(bytes, charset));
  }
  // 7bit / 8bit / binary: decode raw Latin-1 byte string using declared charset (including UTF-8!)
  const rawStr = String(rawBody || '');
  if (isLatin1ByteString(rawStr)) {
    const bytes = Uint8Array.from(Buffer.from(rawStr, 'latin1'));
    return stripInvalidText(decodeBytes(bytes, charset));
  }
  return stripInvalidText(rawStr);
}

const NAMED_HTML_ENTITIES = {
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
  copy: '©',
  reg: '®',
  trade: '™',
  bull: '•',
  middot: '·',
  laquo: '«',
  raquo: '»',
  times: '×',
  divide: '÷',
  yen: '¥',
  euro: '€',
  pound: '£',
};

export function htmlToPlainText(html) {
  if (!html) return '';
  let text = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\s*(?:div|span)\b[^>]*style\s*=\s*["'][^"']*display\s*:\s*none[^"']*["'][^>]*>[\s\S]{0,600}?<\/\s*(?:div|span)\s*>/gi, '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*(?:p|div|li|tr|h[1-6]|blockquote|section|article)\s*>/gi, '\n\n')
    .replace(/<\s*li\b[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');

  text = text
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
      return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, key)
        ? NAMED_HTML_ENTITIES[key]
        : full;
    });

  return stripInvalidText(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseHeaders(headerBlock) {
  const unfolded = String(headerBlock || '').replace(/\r?\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (headers[name]) {
      headers[name] = `${headers[name]}, ${val}`;
    } else {
      headers[name] = val;
    }
  }
  return headers;
}

function parseContentTypeParams(ctHeader = '') {
  const raw = String(ctHeader || 'text/plain; charset=utf-8');
  const [mimeRaw, ...paramParts] = raw.split(';');
  const mime = mimeRaw.trim().toLowerCase() || 'text/plain';
  let charset = 'utf-8';
  let boundary = '';
  let name = '';

  const joined = paramParts.join(';');
  const charsetMatch = /charset\s*=\s*"?([^";\s]+)"?/i.exec(joined);
  if (charsetMatch) charset = charsetMatch[1];

  const boundaryMatch = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(joined);
  if (boundaryMatch) boundary = boundaryMatch[1] || boundaryMatch[2] || '';

  const nameMatch = /name\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(joined);
  if (nameMatch) name = decodeRfc2047(nameMatch[1] || nameMatch[2] || '');

  return { mime, charset, boundary, name };
}

function parseAddressHeader(rawVal) {
  const decoded = decodeRfc2047(rawVal);
  const emailMatch = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(decoded);
  const email = emailMatch ? emailMatch[0] : '';
  const name = decoded
    .replace(/<[^>]+>/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  return { name: name || email, email };
}

function splitHeaderAndBody(rawStr) {
  const match = /\r?\n\r?\n/.exec(rawStr);
  if (!match) return { headerText: rawStr, bodyText: '' };
  return {
    headerText: rawStr.slice(0, match.index),
    bodyText: rawStr.slice(match.index + match[0].length),
  };
}

function walkMimePart(rawPart, collector) {
  const { headerText, bodyText } = splitHeaderAndBody(rawPart);
  const headers = parseHeaders(headerText);
  const ct = parseContentTypeParams(headers['content-type']);
  const disp = String(headers['content-disposition'] || '');
  const enc = headers['content-transfer-encoding'] || '';
  const contentId = String(headers['content-id'] || '')
    .trim()
    .replace(/^<|>$/g, '')
    .trim();

  if (ct.mime.startsWith('multipart/') && ct.boundary) {
    const marker = `--${ct.boundary}`;
    const chunks = bodyText.split(marker);
    for (let i = 1; i < chunks.length; i++) {
      let chunk = chunks[i];
      if (chunk.startsWith('--')) break; // closing boundary
      chunk = chunk.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      if (chunk.trim()) walkMimePart(chunk, collector);
    }
    return;
  }

  const filenameMatch = /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(disp);
  const filename = filenameMatch
    ? decodeRfc2047(filenameMatch[1] || filenameMatch[2] || '')
    : ct.name;

  const isSafeImage = /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(ct.mime);
  if (isSafeImage) {
    const cidKey = contentId.toLowerCase();
    const shouldInline = Boolean(cidKey) || /inline/i.test(disp) || !/attachment/i.test(disp);
    if (shouldInline) {
      let b64 = '';
      const encLower = String(enc || '').trim().toLowerCase();
      if (encLower === 'base64') {
        b64 = String(bodyText || '').replace(/\s+/g, '');
      } else if (encLower === 'quoted-printable') {
        b64 = Buffer.from(decodeQuotedPrintableToBytes(bodyText, false)).toString('base64');
      } else {
        b64 = Buffer.from(String(bodyText || ''), 'latin1').toString('base64');
      }
      if (
        b64 &&
        b64.length <= 260000 &&
        collector.inlineBytes + b64.length <= 450000
      ) {
        const dataUri = `data:${ct.mime};base64,${b64}`;
        collector.inlineBytes += b64.length;
        if (cidKey) {
          collector.cidMap.set(cidKey, dataUri);
        }
        collector.inlineImages.push({
          src: dataUri,
          alt: filename || '内嵌图片',
          cid: cidKey,
        });
      }
    }
    if (/attachment/i.test(disp) && filename) {
      collector.attachments.push({ name: filename, size: '' });
    }
    return;
  }

  if (/attachment/i.test(disp) || (filename && !ct.mime.startsWith('text/'))) {
    if (filename) {
      collector.attachments.push({ name: filename, size: '' });
    }
    return;
  }

  if (ct.mime === 'text/plain') {
    const decoded = decodeTransferEncoding(bodyText, enc, ct.charset).trim();
    if (decoded) collector.plainParts.push(decoded);
  } else if (ct.mime === 'text/html') {
    const decodedHtml = decodeTransferEncoding(bodyText, enc, ct.charset);
    if (decodedHtml && decodedHtml.trim()) {
      collector.rawHtmlParts.push(decodedHtml);
    }
    const plain = htmlToPlainText(decodedHtml);
    if (plain) collector.htmlParts.push(plain);
  }
}

function resolveCidImages(html, cidMap) {
  const usedCids = new Set();
  if (!html || !cidMap || cidMap.size === 0) {
    return { html, usedCids };
  }
  const resolved = String(html).replace(
    /\bsrc\s*=\s*(["'])cid:([^"']+)\1/gi,
    (full, _quote, rawCid) => {
      let normalized = String(rawCid || '').trim();
      try {
        normalized = decodeURIComponent(normalized);
      } catch {
        // Keep raw if malformed percent sequence
      }
      const key = normalized.replace(/^<|>$/g, '').toLowerCase();
      const dataUri = cidMap.get(key);
      if (!dataUri) return full;
      usedCids.add(key);
      return `src="${dataUri}"`;
    }
  );
  return { html: resolved, usedCids };
}

export function parseRawEmail(rawMessage) {
  const rawStr = Buffer.isBuffer(rawMessage) ? rawMessage.toString('latin1') : String(rawMessage || '');
  const { headerText } = splitHeaderAndBody(rawStr);
  const headers = parseHeaders(headerText);

  const subject = decodeRfc2047(headers.subject || '') || '(无主题)';
  const from = parseAddressHeader(headers.from || '');
  const toList = String(headers.to || '')
    .split(',')
    .map((s) => parseAddressHeader(s).email || parseAddressHeader(s).name)
    .filter(Boolean);
  const date = stripInvalidText(headers.date || '');

  const collector = {
    plainParts: [],
    htmlParts: [],
    rawHtmlParts: [],
    attachments: [],
    cidMap: new Map(),
    inlineImages: [],
    inlineBytes: 0,
  };

  walkMimePart(rawStr, collector);

  const bodyText = (
    collector.plainParts.length ? collector.plainParts.join('\n\n') : collector.htmlParts.join('\n\n')
  ).trim();

  const { html: resolvedHtml, usedCids } = resolveCidImages(
    collector.rawHtmlParts.join('\n<hr />\n'),
    collector.cidMap
  );
  const standaloneImages = collector.inlineImages
    .filter((img) => !img.cid || !usedCids.has(img.cid))
    .map(({ src, alt }) => ({ src, alt }));

  return {
    subject,
    sender: from.name || from.email || '未知发件人',
    senderEmail: from.email,
    recipients: toList,
    date,
    bodyText: stripInvalidText(bodyText),
    bodyHtml: stripInvalidText(resolvedHtml).trim(),
    images: standaloneImages,
    attachments: collector.attachments,
  };
}
