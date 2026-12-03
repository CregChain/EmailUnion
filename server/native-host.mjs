import {
  archiveImapMessage,
  getImapMessage,
  listImapFolders,
  listImapMessages,
  markImapMessageRead,
  testImapConnection,
} from './imap-client.mjs';
import {
  encodeNativeMessage,
  extractNativeMessages,
  fitNativePayloadSize,
} from './native-protocol.mjs';
import { requestOAuthToken } from './oauth-token.mjs';

function sendResponse(msg) {
  try {
    process.stdout.write(encodeNativeMessage(msg));
  } catch {
    // Ignore broken pipe when browser disconnects
  }
}

async function handleAction(action, payload = {}) {
  const cfg = {
    host: payload.host,
    port: payload.port || 993,
    email: payload.email,
    password: payload.password,
    allowInvalidCert: Boolean(payload.allowInvalidCert),
  };

  if (action === 'health') {
    return { ok: true, mode: 'native', version: '1.0.8' };
  }
  if (action === 'oauth_token') {
    // Token redemption is performed here (Node) so the request carries no Origin header,
    // which is what keeps Azure from rejecting it with AADSTS90023.
    return requestOAuthToken({
      provider: payload.provider,
      tenant: payload.tenant,
      form: payload.form,
    });
  }
  if (action === 'test') {
    return testImapConnection(cfg);
  }
  if (action === 'folders') {
    const folders = await listImapFolders(cfg);
    return { ok: true, folders };
  }
  if (action === 'messages') {
    const res = await listImapMessages(cfg, {
      folder: payload.folder || 'INBOX',
      limit: Number(payload.limit) || 30,
      offset: Number(payload.offset) || 0,
    });
    return { ok: true, ...res };
  }
  if (action === 'message') {
    const email = await getImapMessage(cfg, {
      folder: payload.folder || 'INBOX',
      uid: payload.uid,
    });
    return { ok: true, email: fitNativePayloadSize(email) };
  }
  if (action === 'archive') {
    return archiveImapMessage(cfg, {
      folder: payload.folder || 'INBOX',
      uid: payload.uid,
    });
  }
  if (action === 'mark-read') {
    return markImapMessageRead(cfg, {
      folder: payload.folder || 'INBOX',
      uid: payload.uid,
    });
  }

  throw new Error(`未知操作: ${action}`);
}

let inBuffer = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  inBuffer = Buffer.concat([inBuffer, chunk]);
  let parsed;
  try {
    parsed = extractNativeMessages(inBuffer);
    inBuffer = parsed.remaining;
  } catch (err) {
    sendResponse({ id: null, ok: false, error: err?.message || '协议解析失败' });
    return;
  }

  for (const req of parsed.messages) {
    const id = req?.id ?? null;
    handleAction(req?.action, req?.payload || {})
      .then((data) => {
        sendResponse({ id, ok: true, data });
      })
      .catch((err) => {
        // Structured failures (e.g. an untrusted IMAP certificate) must reach the UI intact.
        sendResponse({
          id,
          ok: false,
          error: err?.message || 'IMAP 操作失败',
          ...(err?.code ? { code: err.code } : {}),
          ...(err?.cert ? { cert: err.cert } : {}),
        });
      });
  }
});

// Browser closes stdin pipe automatically when browser exits or extension reloads
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
process.stdout.on('error', () => process.exit(0));
