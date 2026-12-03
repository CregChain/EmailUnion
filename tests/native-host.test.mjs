import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodeNativeMessage,
  extractNativeMessages,
  fitNativePayloadSize,
} from '../server/native-protocol.mjs';
import {
  HOST_NAME,
  buildNativeLauncherCmd,
  buildNativeManifest,
  discoverExtensionIdsFromPrefs,
  generateUnpackedExtensionId,
} from '../scripts/native-host-setup.mjs';
import {
  buildZipBuffer,
  collectChromeExtensionEntries,
} from '../scripts/package-zip.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

test('encodeNativeMessage and extractNativeMessages handle UTF-8 and chunked streams', () => {
  const f1 = encodeNativeMessage({ id: '1', text: '你好世界' });
  const f2 = encodeNativeMessage({ id: '2', ok: true });
  const combined = Buffer.concat([f1, f2]);

  // Feed half of first frame, then rest
  const partA = extractNativeMessages(combined.subarray(0, 6));
  assert.equal(partA.messages.length, 0);

  const partB = extractNativeMessages(Buffer.concat([partA.remaining, combined.subarray(6)]));
  assert.equal(partB.messages.length, 2);
  assert.deepEqual(partB.messages[0], { id: '1', text: '你好世界' });
  assert.deepEqual(partB.messages[1], { id: '2', ok: true });
  assert.equal(partB.remaining.length, 0);
});

test('discoverExtensionIdsFromPrefs finds matching extension ID across Windows path styles', () => {
  const id1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const id2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  const prefs = [
    {
      extensions: {
        settings: {
          [id1]: { path: 'C:/Users/Test/Desktop/AiMail\\' },
          [id2]: { path: 'C:\\Other\\Folder' },
        },
      },
    },
  ];
  const matched = discoverExtensionIdsFromPrefs(prefs, 'c:\\users\\test\\desktop\\aimail');
  assert.deepEqual(matched, [id1]);

  // Also matches unpacked extension by manifest.name ("邮简 AI") when path is redirected (e.g. OneDrive)
  const byName = discoverExtensionIdsFromPrefs(
    [
      {
        extensions: {
          settings: {
            [id2]: {
              location: 4,
              path: 'C:\\OneDrive\\Desktop\\Ai邮件整理侧边栏',
              manifest: { name: '邮简 AI - 智能邮件总结与整理侧边栏' },
            },
          },
        },
      },
    ],
    'C:\\Users\\Test\\Desktop\\Ai邮件整理侧边栏'
  );
  assert.deepEqual(byName, [id2]);

  const computedId = generateUnpackedExtensionId('c:\\Users\\CregChain\\Desktop\\项目\\工作\\Ai邮件整理侧边栏');
  assert.match(computedId, /^[a-p]{32}$/);
  assert.equal(
    computedId,
    generateUnpackedExtensionId('c:\\Users\\CregChain\\Desktop\\项目\\工作\\Ai邮件整理侧边栏')
  );

  const manifest = buildNativeManifest({
    launcherPath: 'C:\\ext\\server\\native-host.cmd',
    allowedOrigins: matched.map((id) => `chrome-extension://${id}/`),
  });
  assert.equal(manifest.name, HOST_NAME);
  assert.equal(manifest.type, 'stdio');
  assert.deepEqual(manifest.allowed_origins, [`chrome-extension://${id1}/`]);
});

test('native-host.mjs responds over stdio and exits cleanly when browser closes stdin', async () => {
  const hostPath = path.join(rootDir, 'server', 'native-host.mjs');
  const child = spawn(process.execPath, [hostPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let outBuf = Buffer.alloc(0);
  const replyPromise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Native host reply timeout')), 5000);
    child.stdout.on('data', (chunk) => {
      outBuf = Buffer.concat([outBuf, chunk]);
      const parsed = extractNativeMessages(outBuf);
      outBuf = parsed.remaining;
      if (parsed.messages.length > 0) {
        clearTimeout(timer);
        resolve(parsed.messages[0]);
      }
    });
    child.on('error', reject);
  });

  child.stdin.write(encodeNativeMessage({ id: 'req_1', action: 'health', payload: {} }));
  const reply = await replyPromise;
  assert.equal(reply.id, 'req_1');
  assert.equal(reply.ok, true);
  assert.equal(reply.data.mode, 'native');

  // Closing stdin simulates browser shutdown; native host must exit with code 0
  const exitPromise = new Promise((resolve) => {
    child.on('close', (code) => resolve(code));
  });
  child.stdin.end();
  const exitCode = await exitPromise;
  assert.equal(exitCode, 0);
});

test('buildNativeLauncherCmd and root .bat files are pure ASCII with CRLF line endings', () => {
  const cmd = buildNativeLauncherCmd('C:\\Program Files\\nodejs\\node.exe');
  assert.equal(/[^\x00-\x7f]/.test(cmd), false);
  assert.match(cmd, /\r\n/);
  assert.match(cmd, /pushd "%~dp0"/);
  assert.match(cmd, /"native-host\.mjs"/);

  // Non-ASCII node path falls back to bare `node`
  const fallbackCmd = buildNativeLauncherCmd('C:\\用户\\node.exe');
  assert.equal(/[^\x00-\x7f]/.test(fallbackCmd), false);
  assert.match(fallbackCmd, /\r\nnode "native-host\.mjs"/);

  const batFiles = fs.readdirSync(rootDir).filter((f) => f.endsWith('.bat'));
  assert.equal(batFiles.length, 2, 'only the host installer and uninstaller are shipped');
  for (const file of batFiles) {
    const content = fs.readFileSync(path.join(rootDir, file), 'utf8');
    assert.equal(/[^\x00-\x7f]/.test(content), false, `${file} must be pure ASCII`);
    assert.match(content, /\r\n/, `${file} must use CRLF line endings`);
  }
});

test('discoverExtensionIdsFromPrefs matches Chrome extensions by manifest name regardless of location', () => {
  const idChrome = 'cccccccccccccccccccccccccccccccc';
  const matched = discoverExtensionIdsFromPrefs(
    [
      {
        extensions: {
          settings: {
            [idChrome]: {
              location: 1,
              manifest: { name: '邮简 AI - 智能邮件总结与整理侧边栏', short_name: '邮简 AI' },
            },
          },
        },
      },
    ],
    'C:\\NonExistent\\Path'
  );
  assert.deepEqual(matched, [idChrome]);
});

test('fitNativePayloadSize caps payload under maxBytes while preserving remote links and images', () => {
  const bigInline = `data:image/png;base64,${'A'.repeat(60000)}`;
  const email = {
    subject: 'Huge inline image',
    bodyText: '查看 https://example.com',
    bodyHtml: `<p><a href="https://example.com">链接</a><img src="https://cdn.example.com/ok.png"/><img src="${bigInline}"/></p>`,
    images: [
      { src: 'https://cdn.example.com/ok2.png', alt: 'remote' },
      { src: bigInline, alt: 'inline' },
    ],
  };

  const fitted = fitNativePayloadSize(email, 2000);
  const byteSize = Buffer.byteLength(
    JSON.stringify({ id: 'nm_1', ok: true, data: { ok: true, email: fitted } }),
    'utf8'
  );
  assert.ok(byteSize <= 2000, `Expected <= 2000 bytes, got ${byteSize}`);
  assert.match(fitted.bodyHtml, /https:\/\/example\.com/);
  assert.match(fitted.bodyHtml, /https:\/\/cdn\.example\.com\/ok\.png/);
  assert.doesNotMatch(fitted.bodyHtml, /AAAA{20}/);
  assert.equal(fitted.images.length, 1);
  assert.equal(fitted.images[0].src, 'https://cdn.example.com/ok2.png');
});

test('collectChromeExtensionEntries and buildZipBuffer produce Chrome-compatible pure-ASCII ZIP', () => {
  const entries = collectChromeExtensionEntries(rootDir);
  assert.ok(entries.some((e) => !e.isDir && e.name === 'manifest.json'));
  assert.ok(entries.some((e) => e.isDir && e.name === 'assets/'));
  assert.ok(entries.some((e) => e.isDir && e.name === 'src/'));
  for (const e of entries) {
    assert.equal(/[^\x00-\x7f]/.test(e.name), false, `${e.name} must be pure ASCII for Chrome`);
    assert.equal(e.name.endsWith('.bat'), false, 'Chrome extension ZIP must not contain .bat files');
  }
  const zipBuf = buildZipBuffer(entries);
  // Valid local header signature PK\x03\x04 and EOCD signature PK\x05\x06 at end
  assert.equal(zipBuf.readUInt32LE(0), 0x04034b50);
  assert.equal(zipBuf.readUInt32LE(zipBuf.length - 22), 0x06054b50);
});
