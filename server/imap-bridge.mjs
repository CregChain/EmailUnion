import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  archiveImapMessage,
  getImapMessage,
  listImapFolders,
  listImapMessages,
  markImapMessageRead,
  testImapConnection,
} from './imap-client.mjs';

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

export function createBridgeServer() {
  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      sendJson(res, 204, {});
      return;
    }

    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/api/health') {
      sendJson(res, 200, { ok: true, service: 'maillens-imap-bridge', version: '1.0.8' });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
      return;
    }

    try {
      const body = await readBody(req);
      const cfg = {
        host: body.host,
        port: body.port || 993,
        email: body.email,
        password: body.password,
        allowInvalidCert: Boolean(body.allowInvalidCert),
      };

      if (urlPath === '/api/test') {
        const result = await testImapConnection(cfg);
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === '/api/folders') {
        const folders = await listImapFolders(cfg);
        sendJson(res, 200, { ok: true, folders });
        return;
      }

      if (urlPath === '/api/messages') {
        const listResult = await listImapMessages(cfg, {
          folder: body.folder || 'INBOX',
          limit: Number(body.limit) || 30,
          offset: Number(body.offset) || 0,
        });
        sendJson(res, 200, { ok: true, ...listResult });
        return;
      }

      if (urlPath === '/api/message') {
        const email = await getImapMessage(cfg, {
          folder: body.folder || 'INBOX',
          uid: body.uid,
        });
        sendJson(res, 200, { ok: true, email });
        return;
      }

      if (urlPath === '/api/archive') {
        const result = await archiveImapMessage(cfg, {
          folder: body.folder || 'INBOX',
          uid: body.uid,
        });
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === '/api/mark-read') {
        const result = await markImapMessageRead(cfg, {
          folder: body.folder || 'INBOX',
          uid: body.uid,
        });
        sendJson(res, 200, result);
        return;
      }

      if (urlPath === '/api/shutdown') {
        sendJson(res, 200, { ok: true, stopping: true });
        setTimeout(() => process.exit(0), 60);
        return;
      }

      sendJson(res, 404, { ok: false, error: '未知接口路径' });
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err?.message || 'IMAP 操作失败',
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.cert ? { cert: err.cert } : {}),
      });
    }
  });
}

const isCli =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
  const port = Number(process.env.PORT) || 19527;
  const host = '127.0.0.1';
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const pidFile = path.join(__dirname, '.bridge.pid');
  const server = createBridgeServer();

  const cleanupPid = () => {
    try {
      if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
    } catch {
      // Ignore cleanup errors
    }
  };

  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      console.log(`[MailLens IMAP Bridge] already running on http://${host}:${port}`);
      process.exit(0);
    }
    console.error('[MailLens IMAP Bridge] error:', err?.message || err);
    process.exit(1);
  });

  server.listen(port, host, () => {
    try {
      fs.writeFileSync(pidFile, String(process.pid), 'utf8');
    } catch {
      // Ignore PID file error
    }
    console.log(`[MailLens IMAP Bridge] listening at http://${host}:${port}`);
  });

  process.on('exit', cleanupPid);
  process.on('SIGINT', () => {
    cleanupPid();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    cleanupPid();
    process.exit(0);
  });
}
