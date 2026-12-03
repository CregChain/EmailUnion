import test from 'node:test';
import assert from 'node:assert/strict';
import { createBridgeServer } from '../server/imap-bridge.mjs';
import {
  accountToSettings,
  archiveMailboxMessage,
  fetchMailboxInbox,
  fetchMailboxMessage,
  fetchMultiAccountInbox,
  testMailboxApi,
} from '../src/shared/mail-api-client.js';

function encodeBase64Url(text) {
  return Buffer.from(text, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

test('Gmail REST API client fetches inbox, decodes full UTF-8 message, and archives', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET', body: opts?.body });
    if (url.endsWith('/users/me/profile')) {
      return { ok: true, status: 200, json: async () => ({ emailAddress: 'me@gmail.com' }) };
    }
    if (url.includes('/users/me/messages?')) {
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'g1' }] }) };
    }
    if (url.includes('/users/me/messages/g1?format=metadata')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'g1',
          labelIds: ['INBOX', 'UNREAD'],
          snippet: '请查收周报',
          payload: {
            headers: [
              { name: 'Subject', value: '本周项目周报' },
              { name: 'From', value: 'Alice <alice@corp.com>' },
              { name: 'Date', value: '2026-12-02' },
            ],
          },
        }),
      };
    }
    if (url.includes('/users/me/messages/g1?format=full')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'g1',
          payload: {
            headers: [
              { name: 'Subject', value: '本周项目周报' },
              { name: 'From', value: 'Alice <alice@corp.com>' },
            ],
            parts: [
              {
                mimeType: 'text/plain',
                body: { data: encodeBase64Url('大家好，本周项目进度正常，请于周五前确认。') },
              },
            ],
          },
        }),
      };
    }
    if (url.includes('/users/me/messages/g1/modify')) {
      return { ok: true, status: 200, json: async () => ({ id: 'g1' }) };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const settings = { mailApiProvider: 'gmail_api', mailApiAccessToken: 'tok_123' };
  const testRes = await testMailboxApi(settings, { fetchImpl: mockFetch });
  assert.equal(testRes.label, 'me@gmail.com');

  const inbox = await fetchMailboxInbox(settings, { fetchImpl: mockFetch });
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].unread, true);
  assert.equal(inbox.items[0].subject, '本周项目周报');

  const msg = await fetchMailboxMessage(settings, 'g1', { fetchImpl: mockFetch });
  assert.equal(msg.source, 'api');
  assert.match(msg.bodyText, /本周项目进度正常/);

  await archiveMailboxMessage(settings, 'g1', { fetchImpl: mockFetch });
  const modifyCall = calls.find((c) => c.url.endsWith('/modify'));
  assert.deepEqual(JSON.parse(modifyCall.body), { removeLabelIds: ['INBOX'] });
});

test('Outlook Graph API client lists, reads, and archives messages', async () => {
  const mockFetch = async (url, opts) => {
    if (url.includes('/me?$select')) {
      return { ok: true, status: 200, json: async () => ({ mail: 'me@outlook.com' }) };
    }
    if (url.includes('/me/mailFolders/inbox/messages')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: [
            {
              id: 'o1',
              subject: 'Warframe 账号更新',
              from: { emailAddress: { name: 'Warframe', address: 'no-reply@warframe.com' } },
              receivedDateTime: '2026-12-02T14:18:00Z',
              bodyPreview: '验证码 63967',
              isRead: false,
            },
          ],
        }),
      };
    }
    if (url.includes('/me/messages/o1?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'o1',
          subject: 'Warframe 账号更新',
          from: { emailAddress: { name: 'Warframe', address: 'no-reply@warframe.com' } },
          body: { contentType: 'text', content: '这是您的验证码：63967' },
        }),
      };
    }
    if (url.includes('/me/messages/o1/move')) {
      assert.equal(JSON.parse(opts.body).destinationId, 'archive');
      return { ok: true, status: 200, json: async () => ({ id: 'o1_moved' }) };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const settings = { mailApiProvider: 'outlook_api', mailApiAccessToken: 'ms_tok' };
  assert.equal((await testMailboxApi(settings, { fetchImpl: mockFetch })).label, 'me@outlook.com');
  const inbox = await fetchMailboxInbox(settings, { fetchImpl: mockFetch });
  assert.equal(inbox.items[0].senderEmail, 'no-reply@warframe.com');
  const full = await fetchMailboxMessage(settings, 'o1', { fetchImpl: mockFetch });
  assert.equal(full.bodyText, '这是您的验证码：63967');
  const arch = await archiveMailboxMessage(settings, 'o1', { fetchImpl: mockFetch });
  assert.equal(arch.ok, true);
});

test('IMAP Bridge client communicates cleanly with bridge endpoints', async () => {
  const mockFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    assert.equal(body.host, 'imap.qq.com');
    assert.equal(body.email, 'user@qq.com');
    if (url.endsWith('/api/messages')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          items: [{ id: '101', uid: '101', subject: 'QQ邮件测试', sender: '张三', date: '12:00', unread: true }],
        }),
      };
    }
    if (url.endsWith('/api/message')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          email: { uid: '101', subject: 'QQ邮件测试', sender: '张三', bodyText: '正文内容测试' },
        }),
      };
    }
    throw new Error('Unexpected URL');
  };

  const settings = {
    mailApiProvider: 'imap_qq',
    mailApiBridgeUrl: 'http://127.0.0.1:19527',
    mailApiImapHost: 'imap.qq.com',
    mailApiImapPort: 993,
    mailApiEmail: 'user@qq.com',
    mailApiPassword: 'auth_code',
  };

  const inbox = await fetchMailboxInbox(settings, { fetchImpl: mockFetch });
  assert.equal(inbox.provider, 'qq');
  assert.equal(inbox.items[0].subject, 'QQ邮件测试');

  const msg = await fetchMailboxMessage(settings, '101', { fetchImpl: mockFetch });
  assert.equal(msg.bodyText, '正文内容测试');
});

test('IMAP Bridge server responds to /api/health', async () => {
  const server = createBridgeServer();
  let statusCode = 0;
  let body = '';
  const mockReq = { method: 'GET', url: '/api/health' };
  const mockRes = {
    writeHead(code) {
      statusCode = code;
    },
    end(chunk) {
      body = chunk;
    },
  };
  server.emit('request', mockReq, mockRes);
  assert.equal(statusCode, 200);
  const parsed = JSON.parse(body);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.service, 'maillens-imap-bridge');
});

test('fetchMultiAccountInbox merges QQ + 163 + Outlook accounts, sorts newest-first, and tolerates partial failure', async () => {
  const mockFetch = async (url, opts) => {
    if (url.includes('graph.microsoft.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: [
            {
              id: 'ms1',
              subject: 'Outlook 账单通知',
              from: { emailAddress: { name: 'Azure', address: 'azure@microsoft.com' } },
              receivedDateTime: '2026-12-02T18:00:00Z',
              bodyPreview: '本月费用已生成',
              isRead: false,
            },
          ],
        }),
      };
    }

    const body = JSON.parse(opts.body);
    if (body.host === 'imap.qq.com') {
      const offset = Number(body.offset) || 0;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          total: 2,
          hasMore: offset === 0,
          nextOffset: offset + 1,
          items:
            offset === 0
              ? [{ id: '11', uid: '11', subject: 'QQ 会议邀约', sender: '李四', date: '2026-12-02 10:00:00', unread: true }]
              : [{ id: '10', uid: '10', subject: 'QQ 历史邮件', sender: '王五', date: '2026-12-01 09:00:00', unread: false }],
        }),
      };
    }

    if (body.host === 'imap.163.com') {
      return {
        ok: false,
        status: 400,
        json: async () => ({ ok: false, error: '授权码失效' }),
      };
    }

    throw new Error('Unexpected call');
  };

  const accounts = [
    { id: 'acc_qq', label: 'QQ主邮箱', provider: 'imap_qq', imapHost: 'imap.qq.com', email: 'a@qq.com', password: 'p1', enabled: true },
    { id: 'acc_out', label: 'Outlook工作', provider: 'outlook_api', accessToken: 'tok', enabled: true },
    { id: 'acc_163', label: '163备用', provider: 'imap_163', imapHost: 'imap.163.com', email: 'b@163.com', password: 'bad', enabled: true },
    { id: 'acc_off', label: '已禁用', provider: 'imap_126', email: 'c@126.com', password: 'p3', enabled: false },
  ];

  const merged = await fetchMultiAccountInbox(accounts, { limitPerAccount: 50, fetchImpl: mockFetch });
  assert.equal(merged.accountSummaries.length, 2);
  assert.equal(merged.errors.length, 1);
  assert.equal(merged.errors[0].accountLabel, '163备用');
  assert.equal(merged.items.length, 2);
  assert.equal(merged.hasMore, true);
  assert.equal(merged.nextCursors.acc_qq, 1);
  // Newest first (18:00 Outlook before 10:00 QQ)
  assert.equal(merged.items[0].accountId, 'acc_out');
  assert.equal(merged.items[0].accountLabel, 'Outlook工作');
  assert.equal(merged.items[1].accountId, 'acc_qq');
  assert.equal(merged.items[1].rawId, '11');

  // Second page only fetches accounts with a non-null cursor (acc_qq)
  const page2 = await fetchMultiAccountInbox(accounts, {
    limitPerAccount: 50,
    cursorsByAccount: merged.nextCursors,
    fetchImpl: mockFetch,
  });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].rawId, '10');
  assert.equal(page2.hasMore, false);
});

test('Gmail REST API, Outlook Graph API, and IMAP bridge preserve bodyHtml links and inline images', async () => {
  const pngB64 = Buffer.from('png-inline-data').toString('base64');
  const mockFetch = async (url, opts) => {
    if (url.includes('gmail.googleapis.com') && url.endsWith('/attachments/att_img1')) {
      return { ok: true, status: 200, json: async () => ({ data: encodeBase64Url('png-inline-data') }) };
    }
    if (url.includes('gmail.googleapis.com') && url.includes('format=full')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'g_html',
          payload: {
            headers: [
              { name: 'Subject', value: 'HTML Newsletter' },
              { name: 'From', value: 'News <news@example.com>' },
            ],
            parts: [
              {
                mimeType: 'text/html',
                body: {
                  data: encodeBase64Url('<p>点击<a href="https://news.example.com">阅读原文</a></p><img src="cid:hero1" />'),
                },
              },
              {
                mimeType: 'image/png',
                filename: 'hero.png',
                headers: [{ name: 'Content-ID', value: '<hero1>' }],
                body: { attachmentId: 'att_img1' },
              },
            ],
          },
        }),
      };
    }
    if (url.includes('graph.microsoft.com')) {
      assert.equal(opts?.headers?.Prefer, undefined, 'Should request Graph HTML body instead of forcing text-only');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'o_html',
          subject: 'Outlook HTML Mail',
          from: { emailAddress: { name: 'Team', address: 'team@outlook.com' } },
          body: {
            contentType: 'html',
            content: '<p>请看 <a href="https://portal.example.com">控制台</a></p><img src="https://cdn.example.com/pic.png" />',
          },
        }),
      };
    }
    if (url.endsWith('/api/message')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          email: {
            uid: '202',
            subject: 'IMAP HTML',
            sender: 'IMAP Bot',
            bodyText: '正文文本',
            bodyHtml: '<p>正文 <a href="https://imap.example.com">官网</a></p>',
            images: [{ src: 'data:image/png;base64,AAAA', alt: 'inline' }],
          },
        }),
      };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const gmailMsg = await fetchMailboxMessage(
    { mailApiProvider: 'gmail_api', mailApiAccessToken: 'tok' },
    'g_html',
    { fetchImpl: mockFetch }
  );
  assert.match(gmailMsg.bodyHtml, /<a href="https:\/\/news\.example\.com">阅读原文<\/a>/);
  assert.match(gmailMsg.bodyHtml, new RegExp(`data:image/png;base64,${pngB64.replace(/=/g, '')}`));

  const graphMsg = await fetchMailboxMessage(
    { mailApiProvider: 'outlook_api', mailApiAccessToken: 'tok' },
    'o_html',
    { fetchImpl: mockFetch }
  );
  assert.match(graphMsg.bodyHtml, /https:\/\/portal\.example\.com/);
  assert.match(graphMsg.bodyHtml, /https:\/\/cdn\.example\.com\/pic\.png/);
  assert.equal(graphMsg.bodyText, '请看 控制台');

  const imapMsg = await fetchMailboxMessage(
    { mailApiProvider: 'imap_qq', mailApiImapHost: 'imap.qq.com', mailApiEmail: 'u@qq.com', mailApiPassword: 'p' },
    '202',
    { fetchImpl: mockFetch }
  );
  assert.match(imapMsg.bodyHtml, /https:\/\/imap\.example\.com/);
  assert.equal(imapMsg.images.length, 1);
});

test('REST requests time out instead of hanging the side panel forever', async () => {
  const neverSettles = () => new Promise(() => {});

  await assert.rejects(
    () =>
      fetchMailboxMessage(
        { mailApiProvider: 'outlook_api', mailApiAccessToken: 'tok' },
        'o1',
        { fetchImpl: neverSettles, requestTimeoutMs: 40 }
      ),
    /请求超时/
  );

  await assert.rejects(
    () =>
      testMailboxApi(
        { mailApiProvider: 'gmail_api', mailApiAccessToken: 'tok' },
        { fetchImpl: neverSettles, requestTimeoutMs: 40 }
      ),
    /请求超时/
  );
});

test('Gmail metadata fetches cap concurrency and tolerate a single failing message', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => `m${i}`);
  let inFlight = 0;
  let peak = 0;

  const mockFetch = async (url) => {
    if (url.includes('/users/me/messages?')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: ids.map((id) => ({ id })) }),
      };
    }

    const match = /\/messages\/([^?]+)\?/.exec(url);
    const id = match ? decodeURIComponent(match[1]) : '';
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;

    if (id === 'm7') throw new Error('metadata failed');

    return {
      ok: true,
      status: 200,
      json: async () => ({
        id,
        labelIds: ['INBOX'],
        snippet: `snippet ${id}`,
        payload: { headers: [{ name: 'Subject', value: `subj ${id}` }] },
      }),
    };
  };

  const res = await fetchMailboxInbox(
    { mailApiProvider: 'gmail_api', mailApiAccessToken: 'tok' },
    { limit: 30, fetchImpl: mockFetch }
  );

  assert.equal(res.items.length, ids.length - 1, 'one broken message is skipped, not fatal');
  assert.ok(peak <= 8, `peak concurrency ${peak} exceeded the cap`);
  assert.ok(res.items.every((item) => item.subject.startsWith('subj ')));
});

test('allowInvalidCert is forwarded to the native host payload', () => {
  const trusted = accountToSettings({ provider: 'imap_qq', allowInvalidCert: true });
  assert.equal(trusted.mailApiAllowInvalidCert, true);

  const plain = accountToSettings({ provider: 'imap_qq' });
  assert.equal(plain.mailApiAllowInvalidCert, false);
});

test('an untrusted certificate surfaces as a structured error from the native host', async () => {
  const original = globalThis.chrome;
  const cert = { host: 'imap.example.com', reason: '证书已过期', fingerprint256: 'AA:BB' };
  globalThis.chrome = {
    runtime: {
      sendMessage: async () => ({
        ok: false,
        code: 'CERT_INVALID',
        cert,
        error: '服务器证书不受信任：证书已过期',
      }),
    },
  };

  try {
    await assert.rejects(
      () =>
        fetchMailboxInbox({
          id: 'acc_imap',
          provider: 'imap_qq',
          imapHost: 'imap.example.com',
          email: 'u@example.com',
          password: 'p',
        }),
      (err) => {
        assert.equal(err.code, 'CERT_INVALID');
        assert.deepEqual(err.cert, cert);
        return true;
      }
    );
  } finally {
    if (original === undefined) delete globalThis.chrome;
    else globalThis.chrome = original;
  }
});

test('multi-account results keep certificate details for the UI', async () => {
  const cert = { host: 'imap.qq.com', reason: '证书已过期' };
  const failing = async () => ({
    ok: false,
    status: 400,
    json: async () => ({ ok: false, code: 'CERT_INVALID', cert, error: '服务器证书不受信任：证书已过期' }),
  });

  const res = await fetchMultiAccountInbox(
    [{ id: 'a1', provider: 'imap_qq', email: 'u@qq.com', password: 'p', enabled: true }],
    { fetchImpl: failing }
  );

  assert.equal(res.items.length, 0);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'CERT_INVALID');
  assert.equal(res.errors[0].cert.host, 'imap.qq.com');
});

test('fetchMultiAccountInbox with accountIds skips unselected accounts with zero server requests', async () => {
  const requestedHosts = [];
  const mockFetch = async (url, opts) => {
    requestedHosts.push(url);
    if (url.includes('graph.microsoft.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          value: [
            {
              id: 'ms_only',
              subject: 'Selected Outlook',
              from: { emailAddress: { name: 'MS', address: 'ms@outlook.com' } },
              receivedDateTime: '2026-12-03T10:00:00Z',
              bodyPreview: 'ok',
              isRead: false,
            },
          ],
        }),
      };
    }
    const body = JSON.parse(opts?.body || '{}');
    throw new Error(`Unselected IMAP host must not be contacted: ${body.host}`);
  };

  const accounts = [
    { id: 'acc_qq', label: 'QQ', provider: 'imap_qq', imapHost: 'imap.qq.com', email: 'a@qq.com', password: 'p1', enabled: true },
    { id: 'acc_out', label: 'Outlook', provider: 'outlook_api', accessToken: 'tok', enabled: true },
    { id: 'acc_163', label: '163', provider: 'imap_163', imapHost: 'imap.163.com', email: 'b@163.com', password: 'p2', enabled: true },
  ];

  const onlyOut = await fetchMultiAccountInbox(accounts, {
    accountIds: ['acc_out'],
    limitPerAccount: 30,
    fetchImpl: mockFetch,
  });
  assert.equal(onlyOut.items.length, 1);
  assert.equal(onlyOut.items[0].accountId, 'acc_out');
  assert.equal(requestedHosts.length, 1);
  assert.match(requestedHosts[0], /graph\.microsoft\.com/);

  const none = await fetchMultiAccountInbox(accounts, {
    accountIds: [],
    limitPerAccount: 30,
    fetchImpl: async () => {
      throw new Error('Zero requests expected when accountIds is empty');
    },
  });
  assert.equal(none.items.length, 0);
  assert.equal(none.accountSummaries.length, 0);
});
