export function encodeNativeMessage(obj) {
  const jsonBuf = Buffer.from(JSON.stringify(obj), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(jsonBuf.length, 0);
  return Buffer.concat([lenBuf, jsonBuf]);
}

export function extractNativeMessages(buffer) {
  const messages = [];
  let offset = 0;

  while (offset + 4 <= buffer.length) {
    const msgLen = buffer.readUInt32LE(offset);
    if (msgLen > 16 * 1024 * 1024) {
      throw new Error(`Invalid native message frame length: ${msgLen}`);
    }
    if (offset + 4 + msgLen > buffer.length) {
      break;
    }
    const jsonStr = buffer.subarray(offset + 4, offset + 4 + msgLen).toString('utf8');
    offset += 4 + msgLen;
    if (jsonStr.trim()) {
      messages.push(JSON.parse(jsonStr));
    }
  }

  return {
    messages,
    remaining: offset > 0 ? buffer.subarray(offset) : buffer,
  };
}

function measureNativeEmailBytes(email) {
  return Buffer.byteLength(
    JSON.stringify({ id: 'nm_0000000000000', ok: true, data: { ok: true, email } }),
    'utf8'
  );
}

/**
 * Ensures an email payload stays well below Chrome's 1 MB Native Messaging frame limit.
 * Preserves remote image URLs and HTML links even when oversized data:image URIs are stripped.
 */
export function fitNativePayloadSize(email, maxBytes = 850000) {
  if (!email || typeof email !== 'object') return email;
  const out = { ...email };

  if (typeof out.bodyText === 'string' && out.bodyText.length > 180000) {
    out.bodyText = `${out.bodyText.slice(0, 180000)}\n\n[正文过长已截断]`;
  }

  if (measureNativeEmailBytes(out) <= maxBytes) {
    return out;
  }

  // First pass: strip large inline data:image/* URIs while keeping remote https:// images & links
  if (Array.isArray(out.images)) {
    out.images = out.images.filter((img) => img && img.src && !/^data:/i.test(img.src));
  }
  if (typeof out.bodyHtml === 'string' && out.bodyHtml) {
    out.bodyHtml = out.bodyHtml.replace(/data:image\/[^"'\s>]+/gi, '');
  }

  if (measureNativeEmailBytes(out) <= maxBytes) {
    return out;
  }

  // Second pass: drop standalone images and trim/clear oversized bodyHtml
  out.images = [];
  if (typeof out.bodyHtml === 'string' && out.bodyHtml.length > 0) {
    const emptyHtmlBytes = measureNativeEmailBytes({ ...out, bodyHtml: '' });
    const room = Math.max(0, maxBytes - emptyHtmlBytes - 2048);
    if (room < 2000) {
      out.bodyHtml = '';
    } else {
      let clipped = out.bodyHtml.slice(0, room);
      const lastTagEnd = clipped.lastIndexOf('>');
      if (lastTagEnd > room * 0.5) {
        clipped = clipped.slice(0, lastTagEnd + 1);
      }
      out.bodyHtml = clipped;
      if (measureNativeEmailBytes(out) > maxBytes) {
        out.bodyHtml = '';
      }
    }
  }

  if (measureNativeEmailBytes(out) > maxBytes && typeof out.bodyText === 'string') {
    const targetLen = Math.max(200, Math.floor(maxBytes * 0.4));
    if (out.bodyText.length > targetLen) {
      out.bodyText = `${out.bodyText.slice(0, targetLen)}\n\n[正文过长已截断]`;
    }
  }

  return out;
}
