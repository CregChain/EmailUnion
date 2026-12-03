import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const HOST_NAME = 'com.maillens.imap_host';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const serverDir = path.join(rootDir, 'server');
const nativeHostScript = path.join(serverDir, 'native-host.mjs');
const launcherCmdPath = path.join(serverDir, 'native-host.cmd');
const manifestJsonPath = path.join(serverDir, `${HOST_NAME}.json`);

const REGISTRY_KEYS = [
  `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
  `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${HOST_NAME}`,
];

function normalizeWinPath(p) {
  return String(p || '')
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

export function generateUnpackedExtensionId(absPath) {
  const bytes = Buffer.from(String(absPath || ''), 'utf16le');
  const hex = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  let id = '';
  for (const ch of hex) {
    const nibble = parseInt(ch, 16);
    id += String.fromCharCode(97 + nibble);
  }
  return id;
}

export function discoverExtensionIdsFromPrefs(prefsObjects = [], targetWorkspacePath = rootDir) {
  const target = normalizeWinPath(targetWorkspacePath);
  const found = new Set();

  for (const prefs of prefsObjects) {
    const settings = prefs?.extensions?.settings;
    if (!settings || typeof settings !== 'object') continue;
    for (const [extId, entry] of Object.entries(settings)) {
      if (!entry || typeof entry !== 'object' || !/^[a-p]{32}$/i.test(extId)) continue;
      const extPath = normalizeWinPath(entry.path || '');
      const manifestName = String(entry.manifest?.name || '');
      const shortName = String(entry.manifest?.short_name || '');
      const isNameMatch = manifestName.includes('邮简 AI') || shortName === '邮简 AI';
      if ((extPath && extPath === target) || isNameMatch) {
        found.add(extId.toLowerCase());
      }
    }
  }

  return Array.from(found);
}

export function buildNativeManifest({
  hostName = HOST_NAME,
  description = '邮简 AI 浏览器托管 IMAP 服务（随浏览器自动启停）',
  launcherPath = launcherCmdPath,
  allowedOrigins = [],
}) {
  return {
    name: hostName,
    description,
    path: launcherPath,
    type: 'stdio',
    allowed_origins: allowedOrigins,
  };
}

function scanLocalBrowserExtensionIds() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const userDataRoots = [
    path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
    path.join(localAppData, 'Microsoft', 'Edge Beta', 'User Data'),
    path.join(localAppData, 'Microsoft', 'Edge Dev', 'User Data'),
    path.join(localAppData, 'Microsoft', 'Edge SxS', 'User Data'),
    path.join(localAppData, 'Google', 'Chrome', 'User Data'),
    path.join(localAppData, 'Google', 'Chrome Beta', 'User Data'),
    path.join(localAppData, 'Google', 'Chrome Dev', 'User Data'),
    path.join(localAppData, 'Google', 'Chrome SxS', 'User Data'),
    path.join(localAppData, 'Chromium', 'User Data'),
    path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
    path.join(localAppData, 'Vivaldi', 'User Data'),
  ];

  const prefsList = [];
  for (const ud of userDataRoots) {
    if (!fs.existsSync(ud)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(ud, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      for (const prefFile of ['Secure Preferences', 'Preferences']) {
        const prefPath = path.join(ud, ent.name, prefFile);
        if (!fs.existsSync(prefPath)) continue;
        try {
          prefsList.push(JSON.parse(fs.readFileSync(prefPath, 'utf8')));
        } catch {
          // Ignore unreadable profile preferences
        }
      }
    }
  }

  return discoverExtensionIdsFromPrefs(prefsList, rootDir);
}

/**
 * Terminates native-host processes that are still attached to a running browser.
 *
 * Uninstalling only removes the registry entry; the browser keeps its existing message pipe, so
 * the already-spawned node process would stay alive and the side panel would keep reporting
 * "已连接". Killing it makes the next health check fail honestly.
 */
export function terminateRunningHosts() {
  if (process.platform !== 'win32') return 0;
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$procs = Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*native-host.mjs*' }",
    "$ids = @($procs | ForEach-Object { $_.ProcessId })",
    "foreach ($procId in $ids) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }",
    "if ($ids.Count -gt 0) { $ids -join ',' } else { '' }",
  ].join('; ');

  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const ids = String(output || '').trim();
    return ids ? ids.split(',').filter(Boolean).length : 0;
  } catch {
    return 0;
  }
}

function cleanupOldStartupDaemon() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  const vbsPath = path.join(
    appData,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    'MailLensImapBridge.vbs'
  );
  if (fs.existsSync(vbsPath)) {
    try {
      fs.unlinkSync(vbsPath);
      console.log('已清理旧版开机常驻脚本:', vbsPath);
    } catch {
      // Ignore
    }
  }

  // Stop any previously started standalone HTTP bridge so port 19527 is freed
  fetch('http://127.0.0.1:19527/api/shutdown', { method: 'POST' }).catch(() => {});
}

export function buildNativeLauncherCmd(nodePath = process.execPath) {
  const isAscii = !/[^\x00-\x7f]/.test(String(nodePath || ''));
  const nodeBin = isAscii && nodePath ? `"${nodePath}"` : 'node';
  return [
    '@echo off',
    'pushd "%~dp0"',
    `${nodeBin} "native-host.mjs"`,
    '',
  ].join('\r\n');
}

function install(extraIds = []) {
  console.log('正在扫描本地 Edge / Chrome / Brave 已加载的「邮简 AI」扩展...');
  const discovered = scanLocalBrowserExtensionIds();
  const validExtra = extraIds
    .map((s) => String(s || '').trim().toLowerCase())
    .filter((s) => /^[a-p]{32}$/.test(s));

  let realDir = rootDir;
  try {
    realDir = fs.realpathSync.native(rootDir);
  } catch {
    // Fallback to rootDir
  }
  const computedFallbackIds = [
    generateUnpackedExtensionId(realDir),
    generateUnpackedExtensionId(rootDir),
  ];

  const ids = Array.from(new Set([...discovered, ...validExtra, ...computedFallbackIds]));

  fs.mkdirSync(serverDir, { recursive: true });
  fs.writeFileSync(launcherCmdPath, buildNativeLauncherCmd(process.execPath), 'ascii');

  const manifest = buildNativeManifest({
    allowedOrigins: ids.map((id) => `chrome-extension://${id}/`),
  });
  fs.writeFileSync(manifestJsonPath, JSON.stringify(manifest, null, 2), 'utf8');

  for (const regKey of REGISTRY_KEYS) {
    execFileSync('reg.exe', ['add', regKey, '/ve', '/t', 'REG_SZ', '/d', manifestJsonPath, '/f'], {
      stdio: 'ignore',
    });
  }

  cleanupOldStartupDaemon();
  // A host started before this run may still be running the previous code; drop it so the next
  // connection spawns the freshly registered one.
  const killedOnInstall = terminateRunningHosts();
  console.log('浏览器托管服务注册成功！');
  if (killedOnInstall) {
    console.log(`已结束 ${killedOnInstall} 个旧的后台托管进程（下次使用时会以新代码重新拉起）`);
  }
  if (discovered.length) {
    console.log('已自动识别浏览器扩展 ID:', discovered.join(', '));
  } else {
    console.log('已按扩展目录自动绑定扩展 ID:', computedFallbackIds[0]);
  }
  console.log('只需注册这一次：重启浏览器或重启电脑后均无需再次开启。请在扩展页点击一次刷新即可使用。');
}

function uninstall() {
  for (const regKey of REGISTRY_KEYS) {
    try {
      execFileSync('reg.exe', ['delete', regKey, '/f'], { stdio: 'ignore' });
    } catch {
      // Ignore missing registry keys
    }
  }

  for (const file of [launcherCmdPath, manifestJsonPath]) {
    if (fs.existsSync(file)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // Ignore
      }
    }
  }

  cleanupOldStartupDaemon();

  // The registry entry alone does not stop an already-running host: the browser keeps its pipe
  // open, so the side panel would keep showing "已连接" until the browser restarts.
  const killed = terminateRunningHosts();
  console.log('已卸载浏览器托管服务配置。');
  if (killed) {
    console.log(`已终止 ${killed} 个正在运行的托管进程。`);
  } else {
    console.log('未发现正在运行的托管进程。');
  }
  console.log('若扩展面板仍显示「已连接」，点一次「检测状态」或在扩展页刷新一次即可。');
}

function main() {
  const action = process.argv[2] || 'install';
  if (action === 'uninstall') {
    uninstall();
  } else {
    install(process.argv.slice(3));
  }
}

const isCli =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isCli) {
  main();
}
