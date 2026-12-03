import net from 'node:net';
import tls from 'node:tls';
import { decodeRfc2047, parseHeaders, parseRawEmail } from './mime-parser.mjs';

function quoteImapString(str) {
  return `"${String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const CERT_ERROR_REASONS = {
  CERT_HAS_EXPIRED: '证书已过期',
  CERT_NOT_YET_VALID: '证书尚未生效',
  DEPTH_ZERO_SELF_SIGNED_CERT: '自签名证书',
  SELF_SIGNED_CERT_IN_CHAIN: '证书链中包含自签名证书',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '无法验证证书签名',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: '找不到受信任的证书颁发机构',
  UNABLE_TO_GET_ISSUER_CERT: '找不到证书颁发机构',
  CERT_UNTRUSTED: '证书不受信任',
  CERT_REVOKED: '证书已被吊销',
  ERR_TLS_CERT_ALTNAME_INVALID: '证书域名与服务器地址不匹配',
  ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED: '证书签名算法不受支持',
};

export function describeCertError(code = '') {
  const key = String(code || '').toUpperCase();
  if (CERT_ERROR_REASONS[key]) return CERT_ERROR_REASONS[key];
  if (!key) return '证书校验失败';
  return `证书校验失败（${key}）`;
}

/**
 * Reads the peer certificate and the verification verdict of a TLS socket.
 * The socket must be created with `rejectUnauthorized: false` for this to report anything
 * useful — otherwise the connection is destroyed before this can run.
 */
export function inspectPeerCertificate(socket, host = '') {
  let cert = {};
  try {
    cert = socket?.getPeerCertificate?.() || {};
  } catch {
    cert = {};
  }

  const errorCode = socket?.authorizationError ? String(socket.authorizationError) : '';
  const authorized = socket?.authorized !== false;
  const subject = typeof cert.subject === 'object' ? cert.subject : {};
  const issuer = typeof cert.issuer === 'object' ? cert.issuer : {};

  return {
    authorized,
    error: errorCode,
    reason: authorized ? '' : describeCertError(errorCode),
    host,
    subject: [subject.CN, subject.O].filter(Boolean).join(' / ') || '',
    issuer: [issuer.CN, issuer.O].filter(Boolean).join(' / ') || '',
    validFrom: cert.valid_from || '',
    validTo: cert.valid_to || '',
    fingerprint256: cert.fingerprint256 || cert.fingerprint || '',
    selfSigned: /SELF_SIGNED/i.test(errorCode),
  };
}

class ImapConnection {
  constructor({ host, port = 993, useTls = true, timeoutMs = 15000, allowInvalidCert = false }) {
    this.host = host;
    this.port = Number(port) || 993;
    this.useTls = useTls && this.port !== 143;
    this.timeoutMs = timeoutMs;
    this.allowInvalidCert = Boolean(allowInvalidCert);
    this.certInfo = null;
    this.socket = null;
    this.tagSeq = 0;
    this.buffer = Buffer.alloc(0);
    this.pending = null;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn, value) => {
        if (settled) return;
        settled = true;
        fn(value);
      };

      const onError = (err) =>
        settle(
          reject,
          new Error(`无法连接 IMAP 服务器 ${this.host}:${this.port} (${err.message})`)
        );
      const opts = { host: this.host, port: this.port, servername: this.host };

      // `rejectUnauthorized: false` lets us complete the handshake and inspect the certificate;
      // we enforce the verdict ourselves below (and only bypass it when the user opted in).
      this.socket = this.useTls
        ? tls.connect({ ...opts, rejectUnauthorized: false })
        : net.connect(opts);
      this.socket.setTimeout(this.timeoutMs);

      this.socket.once('error', onError);
      this.socket.once('timeout', () => {
        this.destroy();
        settle(reject, new Error('IMAP 连接超时'));
      });

      if (this.useTls) {
        this.socket.once('secureConnect', () => {
          const info = inspectPeerCertificate(this.socket, this.host);
          this.certInfo = info;
          if (info.authorized || this.allowInvalidCert) return;

          const err = new Error(
            `服务器证书不受信任：${info.reason}。可在账号设置中勾选「信任无效证书」后重试。`
          );
          err.code = 'CERT_INVALID';
          err.cert = info;
          this.destroy();
          settle(reject, err);
        });
      }

      this.socket.on('data', (chunk) => {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        this.processBuffer();
      });

      this.waitForGreeting().then(
        () => {
          this.socket.removeListener('error', onError);
          settle(resolve);
        },
        (err) => settle(reject, err)
      );
    });
  }

  waitForGreeting() {
    return new Promise((resolve, reject) => {
      this.pending = {
        tag: null,
        rawLines: [],
        resolve,
        reject,
      };
    });
  }

  processBuffer() {
    while (this.pending && this.buffer.length > 0) {
      // Check if currently waiting for literal bytes
      if (this.pending.literalRemaining > 0) {
        if (this.buffer.length < this.pending.literalRemaining) {
          return;
        }
        const litBuf = this.buffer.subarray(0, this.pending.literalRemaining);
        this.buffer = this.buffer.subarray(this.pending.literalRemaining);
        this.pending.currentBlock = Buffer.concat([this.pending.currentBlock || Buffer.alloc(0), litBuf]);
        this.pending.literalRemaining = 0;
        continue;
      }

      const nlIdx = this.buffer.indexOf('\r\n');
      if (nlIdx < 0) return;

      const lineBuf = this.buffer.subarray(0, nlIdx);
      this.buffer = this.buffer.subarray(nlIdx + 2);
      const lineStr = lineBuf.toString('latin1');

      // Greeting mode (tag === null)
      if (this.pending.tag === null) {
        const p = this.pending;
        this.pending = null;
        if (/^\*\s+(?:OK|PREAUTH)/i.test(lineStr)) {
          p.resolve(lineStr);
        } else {
          p.reject(new Error(`IMAP 服务端拒绝连接: ${lineStr}`));
        }
        return;
      }

      // Check for {size} literal suffix
      const litMatch = /\{(\d+)\}$/.exec(lineStr);
      if (litMatch) {
        this.pending.currentBlock = Buffer.concat([
          this.pending.currentBlock || Buffer.alloc(0),
          lineBuf,
          Buffer.from('\r\n'),
        ]);
        this.pending.literalRemaining = parseInt(litMatch[1], 10);
        continue;
      }

      if (this.pending.currentBlock && this.pending.currentBlock.length > 0) {
        const fullBlock = Buffer.concat([this.pending.currentBlock, lineBuf]);
        this.pending.rawLines.push(fullBlock);
        this.pending.currentBlock = null;
      } else {
        this.pending.rawLines.push(lineBuf);
      }

      const tagPrefix = `${this.pending.tag} `;
      if (lineStr.startsWith(tagPrefix)) {
        const statusLine = lineStr.slice(tagPrefix.length);
        const p = this.pending;
        this.pending = null;
        if (/^OK\b/i.test(statusLine)) {
          p.resolve({ status: 'OK', line: statusLine, blocks: p.rawLines });
        } else {
          p.reject(new Error(statusLine || 'IMAP 命令执行失败'));
        }
        return;
      }
    }
  }

  command(cmd) {
    return new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new Error('IMAP 连接已断开'));
        return;
      }
      this.tagSeq += 1;
      const tag = `A${String(this.tagSeq).padStart(4, '0')}`;
      this.pending = {
        tag,
        rawLines: [],
        currentBlock: null,
        literalRemaining: 0,
        resolve,
        reject,
      };
      this.socket.write(`${tag} ${cmd}\r\n`);
    });
  }

  async login(email, password) {
    try {
      await this.command(`LOGIN ${quoteImapString(email)} ${quoteImapString(password)}`);
    } catch (err) {
      throw new Error(`邮箱账号或授权码验证失败: ${err.message}`);
    }

    // NetEase 163/126/Yeah requires RFC 2971 ID command before SELECT
    try {
      await this.command('ID ("name" "EmailUnion" "version" "1.0.8" "vendor" "EmailUnion")');
    } catch {
      // Ignore on servers that do not implement RFC 2971 ID
    }
  }

  async logout() {
    try {
      if (this.socket && !this.socket.destroyed) {
        await this.command('LOGOUT');
      }
    } catch {
      // Ignore logout errors
    } finally {
      this.destroy();
    }
  }

  destroy() {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
  }
}

async function withImapClient(cfg, handler) {
  if (!cfg?.host || !cfg?.email || !cfg?.password) {
    throw new Error('请填写完整的 IMAP 服务器地址、邮箱账号与授权码');
  }
  const client = new ImapConnection({
    host: cfg.host.trim(),
    port: Number(cfg.port) || 993,
    allowInvalidCert: Boolean(cfg.allowInvalidCert),
  });
  await client.connect();
  try {
    await client.login(cfg.email.trim(), cfg.password);
    return await handler(client);
  } finally {
    await client.logout();
  }
}

function parseListResponses(blocks) {
  const folders = [];
  for (const buf of blocks) {
    const line = buf.toString('utf8');
    const m = /^\*\s+LIST\s+\(([^)]*)\)\s+(?:"[^"]*"|NIL)\s+(.+)$/i.exec(line);
    if (!m) continue;
    const flags = m[1];
    let name = m[2].trim();
    if (name.startsWith('"') && name.endsWith('"')) {
      name = name.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    folders.push({ name, flags });
  }
  return folders;
}

function extractLiteralPayload(blockBuf) {
  const raw = blockBuf.toString('latin1');
  const m = /\{(\d+)\}\r\n/.exec(raw);
  if (!m) return '';
  const start = m.index + m[0].length;
  const byteLen = parseInt(m[1], 10);
  return blockBuf.subarray(start, start + byteLen).toString('latin1');
}

export async function testImapConnection(cfg) {
  return withImapClient(cfg, async (client) => {
    const res = await client.command('LIST "" "*"');
    const folders = parseListResponses(res.blocks);
    return { ok: true, folderCount: folders.length };
  });
}

export async function listImapFolders(cfg) {
  return withImapClient(cfg, async (client) => {
    const res = await client.command('LIST "" "*"');
    return parseListResponses(res.blocks).map((f) => f.name);
  });
}

export async function listImapMessages(cfg, { folder = 'INBOX', limit = 30, offset = 0 } = {}) {
  return withImapClient(cfg, async (client) => {
    await client.command(`SELECT ${quoteImapString(folder)}`);
    const searchRes = await client.command('UID SEARCH ALL');
    const uids = [];
    for (const b of searchRes.blocks) {
      const line = b.toString('latin1');
      if (line.startsWith('* SEARCH')) {
        const nums = line.slice(8).trim().split(/\s+/).filter((n) => /^\d+$/.test(n));
        uids.push(...nums);
      }
    }

    const total = uids.length;
    if (!total) {
      return { items: [], total: 0, hasMore: false, nextOffset: 0 };
    }

    const safeLimit = Math.min(Math.max(1, Number(limit) || 30), 200);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const orderedUids = [...uids].reverse(); // newest UID first
    const pageUids = orderedUids.slice(safeOffset, safeOffset + safeLimit);
    if (!pageUids.length) {
      return { items: [], total, hasMore: false, nextOffset: safeOffset };
    }

    const items = [];
    // Chunk UID FETCH in batches of 50 so IMAP command lines never exceed server limits
    for (let i = 0; i < pageUids.length; i += 50) {
      const uidSet = pageUids.slice(i, i + 50).join(',');
      const fetchRes = await client.command(
        `UID FETCH ${uidSet} (UID FLAGS INTERNALDATE BODY.PEEK[HEADER.FIELDS (SUBJECT FROM TO DATE)])`
      );

      for (const block of fetchRes.blocks) {
        const text = block.toString('latin1');
        if (!/^\*\s+\d+\s+FETCH/i.test(text)) continue;

        const uidMatch = /\bUID\s+(\d+)/i.exec(text);
        const flagsMatch = /\bFLAGS\s+\(([^)]*)\)/i.exec(text);
        const internalDateMatch = /\bINTERNALDATE\s+"([^"]+)"/i.exec(text);
        const headerRaw = extractLiteralPayload(block);
        const headers = parseHeaders(headerRaw);

        const subject = decodeRfc2047(headers.subject || '') || '(无主题)';
        const fromDecoded = decodeRfc2047(headers.from || '');
        const emailMatch = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(fromDecoded);
        const sender =
          fromDecoded
            .replace(/<[^>]+>/g, '')
            .trim()
            .replace(/^["']+|["']+$/g, '')
            .trim() ||
          emailMatch?.[0] ||
          '未知发件人';

        const flags = flagsMatch ? flagsMatch[1] : '';
        const unread = !/\\Seen/i.test(flags);
        const starred = /\\Flagged/i.test(flags);
        const dateStr = headers.date || internalDateMatch?.[1] || '';

        items.push({
          id: uidMatch ? uidMatch[1] : String(items.length + 1),
          uid: uidMatch ? uidMatch[1] : '',
          folder,
          subject,
          sender,
          senderEmail: emailMatch ? emailMatch[0] : '',
          snippet: '',
          date: dateStr.slice(0, 32),
          unread,
          starred,
          hasAttachment: false,
        });
      }
    }

    // Sort newest UID first
    items.sort((a, b) => Number(b.uid || 0) - Number(a.uid || 0));
    const nextOffset = safeOffset + pageUids.length;
    return {
      items,
      total,
      hasMore: nextOffset < total,
      nextOffset,
    };
  });
}

export async function getImapMessage(cfg, { folder = 'INBOX', uid }) {
  if (!uid) throw new Error('缺少邮件 UID');
  return withImapClient(cfg, async (client) => {
    await client.command(`SELECT ${quoteImapString(folder)}`);
    const fetchRes = await client.command(`UID FETCH ${uid} (UID FLAGS BODY.PEEK[])`);
    for (const block of fetchRes.blocks) {
      const head = block.toString('latin1', 0, 120);
      if (!/^\*\s+\d+\s+FETCH/i.test(head)) continue;
      const rawBody = extractLiteralPayload(block);
      if (!rawBody) continue;
      const parsed = parseRawEmail(rawBody);
      return {
        uid: String(uid),
        folder,
        ...parsed,
      };
    }
    throw new Error('未找到该邮件内容');
  });
}

export async function archiveImapMessage(cfg, { folder = 'INBOX', uid }) {
  if (!uid) throw new Error('缺少邮件 UID');
  return withImapClient(cfg, async (client) => {
    const listRes = await client.command('LIST "" "*"');
    const folders = parseListResponses(listRes.blocks);
    let targetFolder =
      folders.find((f) => /\\Archive/i.test(f.flags))?.name ||
      folders.find((f) => /^(?:Archive|Archived|已归档|归档)$/i.test(f.name))?.name ||
      'Archive';

    if (!folders.some((f) => f.name === targetFolder)) {
      try {
        await client.command(`CREATE ${quoteImapString(targetFolder)}`);
      } catch {
        // Folder might already exist under server naming
      }
    }

    await client.command(`SELECT ${quoteImapString(folder)}`);
    await client.command(`UID COPY ${uid} ${quoteImapString(targetFolder)}`);
    await client.command(`UID STORE ${uid} +FLAGS (\\Deleted)`);
    await client.command('EXPUNGE');
    return { ok: true, archivedTo: targetFolder };
  });
}

export async function markImapMessageRead(cfg, { folder = 'INBOX', uid }) {
  if (!uid) throw new Error('缺少邮件 UID');
  return withImapClient(cfg, async (client) => {
    await client.command(`SELECT ${quoteImapString(folder)}`);
    await client.command(`UID STORE ${uid} +FLAGS (\\Seen)`);
    return { ok: true };
  });
}
