import { MAIL_API_PROVIDERS } from './constants.js';
import { resolveAccessToken } from './oauth.js';
import { buildEmailKey, stripInvalidText } from './sanitizer.js';

export function accountToSettings(input = {}, fallbackBridgeUrl = 'http://127.0.0.1:19527') {
  const accountId = String(input?.id ?? input?.accountId ?? '');
  if (input && input.mailApiProvider && !input.provider) {
    return { ...input, accountId };
  }
  const preset =
    MAIL_API_PROVIDERS.find((p) => p.id === (input.provider || input.mailApiProvider)) ||
    MAIL_API_PROVIDERS[0];
  return {
    accountId,
    mailApiProvider: preset.id,
    mailApiImapHost: input.imapHost ?? input.mailApiImapHost ?? preset.host ?? '',
    mailApiImapPort: Number(input.imapPort ?? input.mailApiImapPort ?? preset.port ?? 993),
    mailApiEmail: input.email ?? input.mailApiEmail ?? '',
    mailApiPassword: input.password ?? input.mailApiPassword ?? '',
    mailApiAccessToken: input.accessToken ?? input.mailApiAccessToken ?? '',
    mailApiBridgeUrl: input.bridgeUrl ?? input.mailApiBridgeUrl ?? fallbackBridgeUrl,
    mailApiAllowInvalidCert: Boolean(
      input.allowInvalidCert ?? input.mailApiAllowInvalidCert ?? false
    ),
  };
}

function getProviderPreset(settings) {
  const normalized = accountToSettings(settings);
  return (
    MAIL_API_PROVIDERS.find((p) => p.id === normalized.mailApiProvider) ||
    MAIL_API_PROVIDERS[0]
  );
}

/**
 * Resolves the bearer token for REST providers. A one-click OAuth record (with automatic
 * renewal) wins over a manually pasted token, which keeps the old flow working.
 */
async function resolveAccountAccessToken(settings, fetchImpl) {
  const resolved = await resolveAccessToken(
    { id: settings?.accountId, accessToken: settings?.mailApiAccessToken },
    { fetchImpl }
  );
  return resolved.token || '';
}

function base64UrlToStandard(data = '') {
  const b64 = String(data || '').replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  if (!b64) return '';
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  return b64 + pad;
}

function decodeBase64UrlUtf8(data = '') {
  if (!data) return '';
  const binary = atob(base64UrlToStandard(data));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return stripInvalidText(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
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
        // Keep raw if malformed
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

function stripHtmlTags(html = '') {
  return stripInvalidText(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\/\s*(?:p|div|li|tr|h[1-6])\s*>/gi, '\n\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&(?:zwnj|zwj|shy|lrm|rlm);/gi, '')
      .replace(/&(?:nbsp|hairsp|thinsp|ensp|emsp);/gi, ' ')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&mdash;/gi, '—')
      .replace(/&ndash;/gi, '–')
      .replace(/&hellip;/gi, '...')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

function parseDisplaySender(raw = '') {
  const clean = stripInvalidText(raw);
  const emailMatch = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(clean);
  const name = clean
    .replace(/<[^>]+>/g, '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  return {
    sender: name || emailMatch?.[0] || '未知发件人',
    senderEmail: emailMatch?.[0] || '',
  };
}

function buildNormalizedEmail({
  provider,
  providerName,
  id,
  folder = 'INBOX',
  subject,
  sender,
  senderEmail,
  recipients = [],
  date = '',
  bodyText = '',
  bodyHtml = '',
  images = [],
  attachments = [],
}) {
  const cleanBody = stripInvalidText(bodyText).trim();
  const cleanHtml = stripInvalidText(bodyHtml || '').trim();
  const cjkCount = (cleanBody.match(/[\u4e00-\u9fff]/g) || []).length;
  const latinWordCount = (
    cleanBody.replace(/[\u4e00-\u9fff]/g, ' ').match(/[A-Za-z0-9_'-]+/g) || []
  ).length;
  const wordCount = cjkCount + latinWordCount;
  const readMinutes = Math.max(1, Math.ceil(wordCount / 320));

  const email = {
    id: String(id || ''),
    uid: String(id || ''),
    folder,
    source: 'api',
    provider,
    providerName,
    url: '',
    subject: stripInvalidText(subject || '') || '(无主题)',
    sender: stripInvalidText(sender || '') || senderEmail || '未知发件人',
    senderEmail: stripInvalidText(senderEmail || ''),
    recipients,
    date: stripInvalidText(date || ''),
    bodyText: cleanBody,
    bodyHtml: cleanHtml,
    images: Array.isArray(images) ? images : [],
    paragraphs: cleanBody ? cleanBody.split(/\n{2,}/) : [],
    messages:
      cleanBody || cleanHtml
        ? [{ sender, senderEmail, date, bodyText: cleanBody, bodyHtml: cleanHtml }]
        : [],
    attachments,
    wordCount,
    readMinutes,
  };
  email.emailKey = buildEmailKey(email);
  return email;
}

async function callNativeImap(action, payload) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return null;
  }
  try {
    return await chrome.runtime.sendMessage({
      type: 'NATIVE_IMAP_REQUEST',
      action,
      payload,
    });
  } catch {
    return null;
  }
}

async function callImapBridge(
  rawSettings,
  path,
  payload,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
) {
  const settings = accountToSettings(rawSettings);
  const baseUrl = String(settings?.mailApiBridgeUrl || 'http://127.0.0.1:19527')
    .trim()
    .replace(/\/+$/, '');
  const preset = getProviderPreset(settings);
  const host = (settings?.mailApiImapHost || preset.host || '').trim();
  const port = Number(settings?.mailApiImapPort || preset.port || 993);

  const reqPayload = {
    host,
    port,
    email: settings?.mailApiEmail || '',
    password: settings?.mailApiPassword || '',
    allowInvalidCert: Boolean(settings?.mailApiAllowInvalidCert),
    ...payload,
  };

  // Prefer Chrome Native Messaging (auto-starts with browser, auto-exits when browser closes)
  if (fetchImpl === globalThis.fetch) {
    const action = path.replace(/^\/api\//, '');
    const nativeRes = await callNativeImap(action, reqPayload);
    if (nativeRes) {
      if (nativeRes.ok) {
        return nativeRes;
      }
      if (!nativeRes.nativeNotRegistered) {
        const err = new Error(nativeRes.error || 'IMAP 托管服务操作失败');
        // Preserve structured failures (untrusted certificate) for the UI.
        if (nativeRes.code) err.code = nativeRes.code;
        if (nativeRes.cert) err.cert = nativeRes.cert;
        throw err;
      }
    }
  }

  let resp;
  try {
    resp = await fetchWithTimeout(
      fetchImpl,
      `${baseUrl}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqPayload),
      },
      timeoutMs
    );
  } catch (err) {
    // A timeout means the service answered the socket but not the request — say so instead of
    // telling the user to install a service they already run.
    if (err?.code || String(err?.message || '').includes('请求超时')) throw err;
    throw new Error(
      'QQ / 163 / 126 / 企业邮等 IMAP 邮箱需要本地托管服务：请双击项目根目录的「一键开启浏览器托管服务.bat」完成一次绑定后重试。Gmail 与 Outlook 不需要此服务。'
    );
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    const err = new Error(data.error || `IMAP 服务返回错误 (${resp.status})`);
    if (data.code) err.code = data.code;
    if (data.cert) err.cert = data.cert;
    throw err;
  }
  return data;
}

/** No single mail request may hang the side panel; every REST call is bounded. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20000;

/** Gmail needs one metadata call per message, so cap concurrency to stay within rate limits. */
const GMAIL_FETCH_CONCURRENCY = 8;

function isAbortError(err) {
  return err?.name === 'AbortError' || /aborted|abort/i.test(String(err?.message || ''));
}

/**
 * fetch() wrapper with a hard timeout. Without this a stalled TCP/TLS connection leaves the
 * caller pending forever, which is exactly what made the inbox button stick on "拉取中...".
 */
async function fetchWithTimeout(fetchImpl, url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const budget = Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
  if (typeof AbortController === 'undefined') {
    return fetchImpl(url, options);
  }
  const timeoutMessage = `请求超时（${Math.round(budget / 1000)} 秒）：网络或邮件服务无响应，请稍后重试`;
  const controller = new AbortController();
  let timer = null;
  // Race in addition to the abort signal: a fetch implementation that ignores the signal (some
  // runtimes, mocked transports) must still be bounded.
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(timeoutMessage));
    }, budget);
  });

  try {
    return await Promise.race([
      fetchImpl(url, { ...options, signal: controller.signal }),
      guard,
    ]);
  } catch (err) {
    if (isAbortError(err)) throw new Error(timeoutMessage);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Runs `mapper` over items with bounded concurrency while preserving input order. */
async function mapWithConcurrency(items, limit, mapper) {
  const list = Array.from(items || []);
  const results = new Array(list.length);
  const size = Math.max(1, Math.min(Number(limit) || 1, list.length || 1));
  let cursor = 0;
  const workers = Array.from({ length: size }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await mapper(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function callRestJson(
  url,
  token,
  options = {},
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
) {
  if (!token || !token.trim()) {
    throw new Error(
      '尚未获取邮箱 Access Token：请点击「一键获取 Access Token」完成授权，或在设置中手动粘贴 Token。'
    );
  }
  const resp = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      ...options,
      headers: {
        Authorization: `Bearer ${token.trim()}`,
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    },
    timeoutMs
  );
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    if (resp.status === 401) {
      throw new Error('邮箱 API Access Token 已过期或无效 (401)，请更新 Token。');
    }
    throw new Error(data?.error?.message || `邮箱 API 请求失败 (${resp.status})`);
  }
  return data;
}

function walkGmailParts(part, collector) {
  if (!part) return;
  if (part.filename && part.body?.attachmentId) {
    collector.attachments.push({ name: stripInvalidText(part.filename), size: '' });
  }
  const mime = String(part.mimeType || '').toLowerCase();
  if (mime === 'text/plain' && part.body?.data) {
    collector.plain.push(decodeBase64UrlUtf8(part.body.data));
  } else if (mime === 'text/html' && part.body?.data) {
    const decodedHtml = decodeBase64UrlUtf8(part.body.data);
    if (decodedHtml && decodedHtml.trim()) {
      collector.rawHtml.push(decodedHtml);
    }
    collector.html.push(stripHtmlTags(decodedHtml));
  } else if (/^image\/(png|jpe?g|gif|webp|bmp|avif)$/.test(mime)) {
    const cidHdr = (part.headers || []).find((h) => h.name?.toLowerCase() === 'content-id')?.value || '';
    const cid = cidHdr.trim().replace(/^<|>$/g, '').toLowerCase();
    if (part.body?.data) {
      const b64 = base64UrlToStandard(part.body.data);
      if (b64 && b64.length <= 260000 && collector.inlineBytes + b64.length <= 450000) {
        const dataUri = `data:${mime};base64,${b64}`;
        collector.inlineBytes += b64.length;
        if (cid) collector.cidMap.set(cid, dataUri);
        collector.inlineImages.push({
          src: dataUri,
          alt: stripInvalidText(part.filename || '') || '内嵌图片',
          cid,
        });
      }
    } else if (part.body?.attachmentId && cid) {
      collector.inlineAttachmentParts.push({
        cid,
        mime,
        attachmentId: part.body.attachmentId,
        alt: stripInvalidText(part.filename || '') || '内嵌图片',
      });
    }
  }
  if (Array.isArray(part.parts)) {
    for (const sub of part.parts) {
      walkGmailParts(sub, collector);
    }
  }
}

export async function testMailboxApi(
  rawSettings,
  { fetchImpl = globalThis.fetch, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}
) {
  const settings = accountToSettings(rawSettings);
  const preset = getProviderPreset(settings);
  const token = preset.protocol === 'imap' ? '' : await resolveAccountAccessToken(settings, fetchImpl);

  if (preset.protocol === 'gmail') {
    const profile = await callRestJson(
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      token,
      {},
      fetchImpl,
      requestTimeoutMs
    );
    return { ok: true, label: profile.emailAddress || 'Gmail API 已连接' };
  }

  if (preset.protocol === 'graph') {
    const me = await callRestJson(
      'https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName',
      token,
      {},
      fetchImpl,
      requestTimeoutMs
    );
    return { ok: true, label: me.mail || me.userPrincipalName || 'Outlook Graph 已连接' };
  }

  const res = await callImapBridge(settings, '/api/test', {}, fetchImpl, requestTimeoutMs);
  return { ok: true, label: `IMAP 连接成功（${res.folderCount || 0} 个文件夹）` };
}

export async function fetchMailboxInbox(
  rawSettings,
  {
    limit = 30,
    cursor = null,
    folder = 'INBOX',
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = {}
) {
  const settings = accountToSettings(rawSettings);
  const preset = getProviderPreset(settings);
  const safeLimit = Math.min(Math.max(1, Number(limit) || 30), 100);
  const token = preset.protocol === 'imap' ? '' : await resolveAccountAccessToken(settings, fetchImpl);

  if (preset.protocol === 'gmail') {
    const pageParam = cursor ? `&pageToken=${encodeURIComponent(String(cursor))}` : '';
    const listData = await callRestJson(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${safeLimit}&labelIds=INBOX${pageParam}`,
      token,
      {},
      fetchImpl,
      requestTimeoutMs
    );
    const ids = (listData.messages || []).map((m) => m.id).slice(0, safeLimit);
    let firstItemError = null;
    const detailed = await mapWithConcurrency(ids, GMAIL_FETCH_CONCURRENCY, async (id) => {
      try {
        const msg = await callRestJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
          token,
          {},
          fetchImpl,
          requestTimeoutMs
        );
        const hdrs = Object.fromEntries(
          (msg.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value])
        );
        const from = parseDisplaySender(hdrs.from || '');
        const labels = msg.labelIds || [];
        return {
          id: msg.id,
          uid: msg.id,
          folder: 'INBOX',
          provider: preset.providerId,
          providerName: preset.providerName,
          subject: stripInvalidText(hdrs.subject || '') || '(无主题)',
          sender: from.sender,
          senderEmail: from.senderEmail,
          snippet: stripInvalidText(msg.snippet || ''),
          date: stripInvalidText(hdrs.date || '').slice(0, 32),
          unread: labels.includes('UNREAD'),
          starred: labels.includes('STARRED'),
          hasAttachment: false,
        };
      } catch (err) {
        // One broken message must not blank the whole inbox; remember it for the error case.
        firstItemError = firstItemError || err;
        return null;
      }
    });
    const items = detailed.filter(Boolean);
    if (!items.length && ids.length) {
      throw firstItemError || new Error('Gmail 邮件详情获取失败，请稍后重试');
    }
    const nextCursor = listData.nextPageToken || null;
    return {
      provider: preset.providerId,
      providerName: preset.providerName,
      items,
      total: listData.resultSizeEstimate || items.length,
      hasMore: Boolean(nextCursor),
      nextCursor,
    };
  }

  if (preset.protocol === 'graph') {
    const skip = Math.max(0, Number(cursor) || 0);
    const data = await callRestJson(
      `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=${safeLimit}&$skip=${skip}&$select=id,subject,from,receivedDateTime,bodyPreview,isRead,hasAttachments,flag&$orderby=receivedDateTime desc`,
      token,
      {},
      fetchImpl,
      requestTimeoutMs
    );
    const items = (data.value || []).map((m) => ({
      id: m.id,
      uid: m.id,
      folder: 'INBOX',
      provider: preset.providerId,
      providerName: preset.providerName,
      subject: stripInvalidText(m.subject || '') || '(无主题)',
      sender: stripInvalidText(m.from?.emailAddress?.name || m.from?.emailAddress?.address || '未知发件人'),
      senderEmail: stripInvalidText(m.from?.emailAddress?.address || ''),
      snippet: stripInvalidText(m.bodyPreview || ''),
      date: (m.receivedDateTime || '').replace('T', ' ').slice(0, 16),
      unread: m.isRead === false,
      starred: m.flag?.flagStatus === 'flagged',
      hasAttachment: Boolean(m.hasAttachments),
    }));
    const hasMore = Boolean(data['@odata.nextLink']);
    return {
      provider: preset.providerId,
      providerName: preset.providerName,
      items,
      total: items.length,
      hasMore,
      nextCursor: hasMore ? skip + items.length : null,
    };
  }

  const offset = Math.max(0, Number(cursor) || 0);
  const data = await callImapBridge(
    settings,
    '/api/messages',
    { folder, limit: safeLimit, offset },
    fetchImpl,
    requestTimeoutMs
  );
  const items = (data.items || []).map((m) => ({
    ...m,
    provider: preset.providerId,
    providerName: preset.providerName,
  }));
  const hasMore = Boolean(data.hasMore);
  const nextOffset = data.nextOffset ?? (offset + items.length);
  return {
    provider: preset.providerId,
    providerName: preset.providerName,
    items,
    total: data.total ?? items.length,
    hasMore,
    nextCursor: hasMore ? nextOffset : null,
  };
}

export async function fetchMailboxMessage(
  rawSettings,
  messageId,
  { folder = 'INBOX', fetchImpl = globalThis.fetch, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}
) {
  const settings = accountToSettings(rawSettings);
  const preset = getProviderPreset(settings);
  const token = preset.protocol === 'imap' ? '' : await resolveAccountAccessToken(settings, fetchImpl);

  if (preset.protocol === 'gmail') {
    const msg = await callRestJson(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}?format=full`,
      token,
      {},
      fetchImpl,
      requestTimeoutMs
    );
    const hdrs = Object.fromEntries(
      (msg.payload?.headers || []).map((h) => [h.name.toLowerCase(), h.value])
    );
    const from = parseDisplaySender(hdrs.from || '');
    const collector = {
      plain: [],
      html: [],
      rawHtml: [],
      attachments: [],
      cidMap: new Map(),
      inlineImages: [],
      inlineAttachmentParts: [],
      inlineBytes: 0,
    };
    walkGmailParts(msg.payload, collector);

    for (const inlinePart of collector.inlineAttachmentParts.slice(0, 6)) {
      if (collector.inlineBytes >= 450000) break;
      try {
        const attRes = await callRestJson(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(inlinePart.attachmentId)}`,
          token,
          {},
          fetchImpl,
          requestTimeoutMs
        );
        const b64 = base64UrlToStandard(attRes?.data || '');
        if (b64 && b64.length <= 260000 && collector.inlineBytes + b64.length <= 450000) {
          const dataUri = `data:${inlinePart.mime};base64,${b64}`;
          collector.inlineBytes += b64.length;
          collector.cidMap.set(inlinePart.cid, dataUri);
          collector.inlineImages.push({ src: dataUri, alt: inlinePart.alt, cid: inlinePart.cid });
        }
      } catch {
        // Ignore single inline attachment fetch failure
      }
    }

    const bodyText = collector.plain.length
      ? collector.plain.join('\n\n')
      : collector.html.join('\n\n') || msg.snippet || '';
    const { html: resolvedHtml, usedCids } = resolveCidImages(
      collector.rawHtml.join('\n<hr />\n'),
      collector.cidMap
    );
    const standaloneImages = collector.inlineImages
      .filter((img) => !img.cid || !usedCids.has(img.cid))
      .map(({ src, alt }) => ({ src, alt }));

    return buildNormalizedEmail({
      provider: preset.providerId,
      providerName: preset.providerName,
      id: msg.id,
      folder: 'INBOX',
      subject: hdrs.subject,
      sender: from.sender,
      senderEmail: from.senderEmail,
      recipients: hdrs.to ? [hdrs.to] : [],
      date: hdrs.date || '',
      bodyText,
      bodyHtml: resolvedHtml,
      images: standaloneImages,
      attachments: collector.attachments,
    });
  }

  if (preset.protocol === 'graph') {
    const m = await callRestJson(
      `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}?$select=id,subject,from,toRecipients,receivedDateTime,body,hasAttachments`,
      token,
      {},
      fetchImpl,
      requestTimeoutMs
    );
    const isHtml = String(m.body?.contentType || '').toLowerCase() === 'html';
    const rawContent = m.body?.content || '';
    const bodyHtml = isHtml ? rawContent : '';
    const rawBody = isHtml ? stripHtmlTags(rawContent) : rawContent;

    return buildNormalizedEmail({
      provider: preset.providerId,
      providerName: preset.providerName,
      id: m.id,
      folder: 'INBOX',
      subject: m.subject,
      sender: m.from?.emailAddress?.name || m.from?.emailAddress?.address || '未知发件人',
      senderEmail: m.from?.emailAddress?.address || '',
      recipients: (m.toRecipients || []).map((r) => r.emailAddress?.address).filter(Boolean),
      date: (m.receivedDateTime || '').replace('T', ' ').slice(0, 16),
      bodyText: rawBody,
      bodyHtml,
      attachments: [],
    });
  }

  const data = await callImapBridge(
    settings,
    '/api/message',
    { folder, uid: messageId },
    fetchImpl,
    requestTimeoutMs
  );
  const em = data.email;
  return buildNormalizedEmail({
    provider: preset.providerId,
    providerName: preset.providerName,
    id: em.uid || messageId,
    folder: em.folder || folder,
    subject: em.subject,
    sender: em.sender,
    senderEmail: em.senderEmail,
    recipients: em.recipients || [],
    date: em.date || '',
    bodyText: em.bodyText || '',
    bodyHtml: em.bodyHtml || '',
    images: Array.isArray(em.images) ? em.images : [],
    attachments: em.attachments || [],
  });
}

export async function archiveMailboxMessage(
  rawSettings,
  messageId,
  { folder = 'INBOX', fetchImpl = globalThis.fetch, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}
) {
  const settings = accountToSettings(rawSettings);
  const preset = getProviderPreset(settings);
  const token = preset.protocol === 'imap' ? '' : await resolveAccountAccessToken(settings, fetchImpl);

  if (preset.protocol === 'gmail') {
    await callRestJson(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(messageId)}/modify`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ removeLabelIds: ['INBOX'] }),
      },
      fetchImpl,
      requestTimeoutMs
    );
    return { ok: true };
  }

  if (preset.protocol === 'graph') {
    await callRestJson(
      `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(messageId)}/move`,
      token,
      {
        method: 'POST',
        body: JSON.stringify({ destinationId: 'archive' }),
      },
      fetchImpl,
      requestTimeoutMs
    );
    return { ok: true };
  }

  return callImapBridge(
    settings,
    '/api/archive',
    { folder, uid: messageId },
    fetchImpl,
    requestTimeoutMs
  );
}

export async function checkBridgeHealth(
  bridgeUrl = 'http://127.0.0.1:19527',
  { fetchImpl = globalThis.fetch } = {}
) {
  if (fetchImpl === globalThis.fetch) {
    const nativeRes = await callNativeImap('health', {});
    if (nativeRes && nativeRes.ok) {
      return {
        running: true,
        mode: 'native',
        version: nativeRes.version || '1.0.8',
      };
    }
  }

  const baseUrl = String(bridgeUrl || 'http://127.0.0.1:19527')
    .trim()
    .replace(/\/+$/, '');
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 2500) : null;
  try {
    const resp = await fetchImpl(`${baseUrl}/api/health`, {
      method: 'GET',
      signal: controller?.signal,
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && data.ok) {
      return {
        running: true,
        mode: 'http',
        version: data.version || '',
      };
    }
    return { running: false };
  } catch {
    return { running: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchMultiAccountInbox(
  accounts = [],
  {
    limitPerAccount = 30,
    cursorsByAccount = null,
    accountIds = null,
    bridgeUrl = 'http://127.0.0.1:19527',
    fetchImpl = globalThis.fetch,
  } = {}
) {
  const isPaginating = Boolean(cursorsByAccount);
  const allowedIds =
    accountIds instanceof Set
      ? new Set(Array.from(accountIds, (id) => String(id)))
      : Array.isArray(accountIds)
        ? new Set(accountIds.map((id) => String(id)))
        : null;

  const enabled = (accounts || []).filter((a) => {
    if (!a || a.enabled === false) return false;
    if (allowedIds && !allowedIds.has(String(a.id))) return false;
    if (isPaginating) {
      return cursorsByAccount[a.id] !== undefined && cursorsByAccount[a.id] !== null;
    }
    return true;
  });

  if (!enabled.length) {
    return {
      items: [],
      accountSummaries: [],
      errors: [],
      nextCursors: {},
      hasMore: false,
      totalCount: 0,
    };
  }

  const settled = await Promise.allSettled(
    enabled.map(async (acc) => {
      const normalized = accountToSettings(acc, bridgeUrl);
      const cursor = isPaginating ? cursorsByAccount[acc.id] : null;
      const res = await fetchMailboxInbox(normalized, {
        limit: limitPerAccount,
        cursor,
        fetchImpl,
      });
      const preset = getProviderPreset(normalized);
      const accountLabel = acc.label || acc.email || preset.providerName;
      const tagged = (res.items || []).map((item) => {
        const ts = Date.parse(item.date || '');
        return {
          ...item,
          id: `${acc.id}::${item.id}`,
          rawId: String(item.id),
          accountId: acc.id,
          accountLabel,
          accountEmail: acc.email || '',
          provider: res.provider || preset.providerId,
          providerName: res.providerName || preset.providerName,
          sortTs: Number.isFinite(ts) ? ts : 0,
        };
      });
      return {
        accountId: acc.id,
        accountLabel,
        provider: res.provider || preset.providerId,
        providerName: res.providerName || preset.providerName,
        count: tagged.length,
        total: res.total ?? tagged.length,
        hasMore: Boolean(res.hasMore),
        nextCursor: res.nextCursor ?? null,
        items: tagged,
      };
    })
  );

  const items = [];
  const accountSummaries = [];
  const errors = [];
  const nextCursors = {};
  let hasMore = false;
  let totalCount = 0;

  settled.forEach((result, idx) => {
    const acc = enabled[idx];
    const preset = getProviderPreset(acc);
    const label = acc.label || acc.email || preset.providerName;
    if (result.status === 'fulfilled') {
      items.push(...result.value.items);
      accountSummaries.push({
        accountId: result.value.accountId,
        accountLabel: result.value.accountLabel,
        provider: result.value.provider,
        providerName: result.value.providerName,
        count: result.value.count,
        total: result.value.total,
      });
      nextCursors[result.value.accountId] = result.value.nextCursor;
      if (result.value.hasMore && result.value.nextCursor !== null) {
        hasMore = true;
      }
      totalCount += Number(result.value.total) || 0;
    } else {
      errors.push({
        accountId: acc.id,
        accountLabel: label,
        message: result.reason?.message || '拉取失败',
        // Keep structured failures (e.g. an untrusted IMAP certificate) so the UI can offer a fix.
        ...(result.reason?.code ? { code: result.reason.code } : {}),
        ...(result.reason?.cert ? { cert: result.reason.cert } : {}),
      });
    }
  });

  items.sort((a, b) => (b.sortTs || 0) - (a.sortTs || 0) || Number(b.uid || 0) - Number(a.uid || 0));

  return { items, accountSummaries, errors, nextCursors, hasMore, totalCount };
}
