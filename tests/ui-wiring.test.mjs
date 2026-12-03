import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OUTLOOK_TENANTS, OAUTH_CONSOLE_LINKS, OAUTH_PROVIDERS } from '../src/shared/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const read = (rel) => fs.readFileSync(path.join(rootDir, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));

// Ids that are created at runtime instead of living in index.html.
const RUNTIME_IDS = new Set(['activeToast']);

test('every DOM id referenced by app.js exists in the side panel HTML', () => {
  const html = read('src/sidepanel/index.html');
  const appJs = read('src/sidepanel/app.js');

  const htmlIds = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const referenced = new Set([...appJs.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));

  const missing = [...referenced].filter((id) => !htmlIds.has(id) && !RUNTIME_IDS.has(id));
  assert.deepEqual(missing, [], `app.js references ids missing from index.html: ${missing.join(', ')}`);
});

test('OAuth one-click authorization is wired end to end', () => {
  const html = read('src/sidepanel/index.html');
  const appJs = read('src/sidepanel/app.js');
  const manifest = readJson('manifest.json');

  // Permission required by chrome.identity.launchWebAuthFlow
  assert.ok(manifest.permissions.includes('identity'), 'manifest must request the identity permission');

  for (const id of [
    'btnOauthSignIn',
    'btnOauthRefresh',
    'btnOauthSignOut',
    'oauthAccountStatus',
    'oauthAppConfigTitle',
    'oauthAppSteps',
    'oauthAppPitfalls',
    'oauthHelpBox',
    'oauthCardHint',
    'oauthRedirectLabel',
    'outlookOauthFields',
    'gmailOauthFields',
    'inpOutlookClientId',
    'selOutlookTenant',
    'inpGmailClientId',
    'inpGmailClientSecret',
    'redirectUriText',
    'btnCopyRedirectUri',
    'btnOpenOAuthConsole',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html is missing #${id}`);
  }

  // Handlers + module usage
  assert.match(appJs, /signInWithOAuth\(/, 'app.js must call signInWithOAuth');
  assert.match(appJs, /refreshOAuthToken\(/, 'app.js must be able to refresh a token manually');
  assert.match(appJs, /getExtensionRedirectUrl\(/, 'app.js must display the redirect URI');
  assert.match(appJs, /function renderOAuthStatus\(/, 'app.js must render the authorization status');
  assert.match(appJs, /saveOAuthToken\(/, 'app.js must persist one-click authorizations');

  // Token entry is still available for the manual fallback
  assert.match(html, /id="inpMailAccessToken"/);
});

test('Outlook tenant presets stay in sync with the auth URL builder', () => {
  assert.ok(Array.isArray(OUTLOOK_TENANTS) && OUTLOOK_TENANTS.length >= 3);
  assert.equal(OUTLOOK_TENANTS[0].id, 'common');

  const provider = OAUTH_PROVIDERS.microsoft;
  assert.ok(provider.scopes.includes('offline_access'));
  assert.ok(provider.scopes.includes('https://graph.microsoft.com/Mail.ReadWrite'));
  assert.ok(provider.scopes.includes('https://graph.microsoft.com/User.Read'));
  for (const tenant of OUTLOOK_TENANTS) {
    assert.match(provider.authorizeUrl(tenant.id), /^https:\/\/login\.microsoftonline\.com\/[a-z]+\/oauth2\/v2\.0\/authorize$/);
    assert.match(provider.tokenUrl(tenant.id), /^https:\/\/login\.microsoftonline\.com\/[a-z]+\/oauth2\/v2\.0\/token$/);
  }
});

test('Google provider asks for offline access and Gmail scopes', () => {
  const google = OAUTH_PROVIDERS.google;
  assert.ok(google, 'google provider must exist');
  assert.equal(google.authorizeUrl(), 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(google.tokenUrl(), 'https://oauth2.googleapis.com/token');
  assert.equal(google.authorizeParams.access_type, 'offline');
  assert.match(google.authorizeParams.prompt, /consent/);
  assert.ok(google.needsClientSecret, 'Google web-app clients need the secret on token calls');
  assert.ok(google.scopes.includes('https://www.googleapis.com/auth/gmail.readonly'));
  assert.ok(google.scopes.includes('https://www.googleapis.com/auth/gmail.modify'));

  assert.equal(OAUTH_CONSOLE_LINKS.google.url, 'https://console.cloud.google.com/apis/credentials');
  assert.equal(OAUTH_CONSOLE_LINKS.microsoft.url.includes('portal.azure.com'), true);
});

test('default settings carry the Outlook OAuth app configuration', () => {
  const appJs = read('src/sidepanel/app.js');
  assert.match(appJs, /outlookClientId:/);
  assert.match(appJs, /outlookTenant:/);
});

test('primary tabs run 邮件整理 → 原文阅读 → 智能总结 with organizer as default', () => {
  const html = read('src/sidepanel/index.html');
  const appJs = read('src/sidepanel/app.js');

  const nav = /<nav class="tab-nav"[\s\S]*?<\/nav>/.exec(html);
  assert.ok(nav, 'primary tab nav must exist');

  const tabs = [...nav[0].matchAll(/<button[^>]*data-tab="([^"]+)"[^>]*>([^<]+)<\/button>/g)].map(
    (m) => [m[1], m[2].trim()]
  );
  assert.deepEqual(tabs, [
    ['organizer', '邮件整理'],
    ['reader', '原文阅读'],
    ['summary', '智能总结'],
  ]);

  // Default tab must match the first button and the statically active panel
  assert.match(nav[0], /class="tab-btn active"[^>]*data-tab="organizer"/);
  assert.match(html, /<section id="tabOrganizer" class="tab-panel active">/);
  assert.match(html, /<section id="tabSummary" class="tab-panel">/);
  assert.match(appJs, /activeTab: 'organizer'/);

  // Old label must be fully retired from the UI
  assert.doesNotMatch(html, /沉浸阅读/);
});

test('OAuth app config collapses when the account editor is closed', () => {
  const appJs = read('src/sidepanel/app.js');

  assert.match(
    appJs,
    /const editorOpen = !\$\('mailAccountForm'\)\?\.classList\.contains\('hidden'\)/,
    'visibility must be tied to the account editor'
  );
  assert.match(
    appJs,
    /oauthAppConfig'\)\?\.classList\.toggle\('hidden', !oauthProvider \|\| !editorOpen\)/,
    'the config block must require both an OAuth provider and an open editor'
  );

  const closeFn = /function closeAccountEditor\(\)[\s\S]*?\n\}/.exec(appJs);
  assert.ok(closeFn, 'closeAccountEditor must exist');
  assert.match(closeFn[0], /renderOAuthStatus\(\)/, 'closing the editor must re-evaluate visibility');

  const openFn = /function openAccountEditor\([\s\S]*?\n\}/.exec(appJs);
  assert.ok(openFn, 'openAccountEditor must exist');
  const unhideAt = openFn[0].indexOf("$('mailAccountForm').classList.remove('hidden')");
  const syncAt = openFn[0].indexOf('syncMailApiFieldVisibility(');
  assert.ok(unhideAt >= 0 && syncAt >= 0, 'editor must unhide and sync fields');
  assert.ok(unhideAt < syncAt, 'the editor must be visible before the visibility sync runs');
});

test('local IMAP service is only surfaced for IMAP accounts, never for Gmail/Outlook', () => {
  const html = read('src/sidepanel/index.html');
  const appJs = read('src/sidepanel/app.js');

  assert.ok(html.includes('id="bridgeStatusCard"'), 'the bridge card needs an id to toggle');
  assert.match(html, /id="bridgeStatusCard"[^>]*class="[^"]*hidden/, 'it must start hidden');

  assert.match(appJs, /function isImapPreset\(/, 'IMAP detection helper is required');
  assert.match(appJs, /function hasImapAccount\(/, 'saved-account probe is required');
  assert.match(appJs, /function renderBridgeCardVisibility\(/, 'visibility must be computed');
  assert.match(
    appJs,
    /const show = \(editorOpen && editorIsImap\) \|\| hasImapAccount\(\)/,
    'the card shows only for IMAP context'
  );
  assert.match(appJs, /function renderOAuthTransport\(/, 'the token channel hint must be provider aware');
  assert.match(appJs, /无需本地服务/, 'Google must be described as not needing the local service');

  // The card must never be force-shown from the old unconditional health check
  const openDrawerFn = /function openSettingsDrawer\(\)[\s\S]*?\n\}/.exec(appJs);
  assert.ok(openDrawerFn, 'openSettingsDrawer must exist');
  assert.doesNotMatch(
    openDrawerFn[0],
    /^\s*refreshBridgeHealthUI\(\);\s*$/m,
    'openSettingsDrawer must go through the visibility helper'
  );
});

test('only the host installer and uninstaller batch files are shipped', () => {
  const bats = fs
    .readdirSync(rootDir)
    .filter((name) => name.toLowerCase().endsWith('.bat'))
    .sort();
  assert.deepEqual(bats, ['一键开启浏览器托管服务.bat', '卸载浏览器托管服务.bat'].sort());
});

test('OAuth guidance keeps the hard-won setup steps', () => {
  const appJs = read('src/sidepanel/app.js');
  for (const fact of [
    '移动和桌面应用程序',
    '允许公共客户端流',
    '任何 Entra ID 租户 + 个人 Microsoft 账户',
    'AADSTS90023',
    'userAudience',
    'Gmail API',
    '测试用户',
    '已获授权的重定向 URI',
    'JavaScript 来源',
    'redirect_uri_mismatch',
    'access_denied',
  ]) {
    assert.ok(appJs.includes(fact), `one-click guidance should still mention: ${fact}`);
  }
});

test('untrusted IMAP certificates can be reviewed and trusted per account', () => {
  const html = read('src/sidepanel/index.html');
  const appJs = read('src/sidepanel/app.js');
  const serviceWorker = read('src/background/service-worker.js');
  const imapClient = read('server/imap-client.mjs');

  // Dialog markup + per-account switch
  for (const id of ['certTrustDialog', 'certTrustFacts', 'btnCertTrustAccept', 'btnCertTrustCancel', 'chkAllowInvalidCert']) {
    assert.ok(html.includes(`id="${id}"`), `index.html is missing #${id}`);
  }

  // Native host detects the failure and keeps the details
  assert.match(imapClient, /authorizationError/);
  assert.match(imapClient, /err\.code = 'CERT_INVALID'/);
  assert.match(serviceWorker, /msg\.code \? \{ code: msg\.code \}/, 'service worker must forward the code');
  assert.match(serviceWorker, /msg\.cert \? \{ cert: msg\.cert \}/, 'service worker must forward cert details');

  // Side panel asks the user, remembers the answer and exposes a manual toggle
  assert.match(appJs, /function openCertTrustDialog\(/);
  assert.match(appJs, /function acceptCertTrust\(/);
  assert.match(appJs, /allowInvalidCert: \$\('chkAllowInvalidCert'\)\.checked/);
  assert.match(appJs, /allowInvalidCert = true/);
});

test('reader features advertised in the README actually exist', () => {
  const html = read('src/sidepanel/index.html');
  const appJs = read('src/sidepanel/app.js');
  const css = read('src/sidepanel/styles.css');
  const sanitizer = read('src/shared/sanitizer.js');

  // 三种护眼背景：三个按钮 + 两套主题覆盖（default 走基础样式）
  const themeDots = [...html.matchAll(/class="theme-dot[^"]*"[^>]*data-rtheme="([^"]+)"/g)].map(
    (m) => m[1]
  );
  assert.deepEqual(themeDots.sort(), ['dark', 'default', 'sepia']);
  assert.match(css, /\[data-reader-theme="sepia"\]/);
  assert.match(css, /\[data-reader-theme="dark"\]/);

  // 去引用 / 高亮 必须真的接到清洗器上
  assert.match(appJs, /sanitizeEmailHtml\(rawHtml, \{[\s\S]{0,120}stripQuotes/);
  const entityTypes = new Set(
    [...sanitizer.matchAll(/type: '(\w+)',\s*\n\s*regex:/g)].map((m) => m[1])
  );
  assert.deepEqual([...entityTypes].sort(), ['code', 'date', 'money', 'url']);

  // 全文翻译依赖大模型 API，离线引擎必须给出明确提示
  assert.match(appJs, /settings\?\.engine !== 'api'[\s\S]{0,160}全文翻译需要配置大模型 API/);
});

test('the native host status cannot enter a refresh loop', () => {
  const serviceWorker = read('src/background/service-worker.js');
  const appJs = read('src/sidepanel/app.js');

  // A failed connect (host unregistered) must not be announced as a disconnect, otherwise the
  // panel probes again and the label flickers between 检测中 and 未连接.
  assert.match(
    serviceWorker,
    /if \(!notFound\) \{\s*try \{\s*chrome\.runtime\.sendMessage\(\{ type: 'NATIVE_HOST_DISCONNECTED' \}\)/,
    'a failed connect must not announce a disconnect'
  );

  const branch = /if \(msg\?\.type === 'NATIVE_HOST_DISCONNECTED'\) \{[\s\S]*?\n      \}/.exec(appJs);
  assert.ok(branch, 'the disconnect branch must exist');
  assert.doesNotMatch(
    branch[0],
    /refreshBridgeHealthUI\(\)/,
    'the disconnect handler must paint the state, not probe again'
  );

  assert.match(appJs, /if \(state\.bridgeHealthChecking\) return;/, 'probes must be serialised');
});

test('the host status refreshes when the native pipe drops', () => {
  const serviceWorker = read('src/background/service-worker.js');
  const appJs = read('src/sidepanel/app.js');
  const setup = read('scripts/native-host-setup.mjs');

  assert.match(serviceWorker, /NATIVE_HOST_DISCONNECTED/, 'the SW must announce a dropped pipe');
  assert.match(appJs, /NATIVE_HOST_DISCONNECTED/, 'the panel must react to it');
  assert.match(appJs, /state\.nativeHostReady = false/, 'the cached state must be invalidated');
  assert.match(setup, /Stop-Process/, 'uninstall must be able to kill the running host');
});

test('uninstalling the local host also terminates the running process', () => {
  const setup = read('scripts/native-host-setup.mjs');

  assert.match(setup, /export function terminateRunningHosts\(/, 'a kill helper is required');
  assert.match(setup, /native-host\.mjs/, 'processes are matched by their command line');
  assert.match(setup, /Stop-Process/, 'the helper must actually stop the process');

  const uninstallFn = /function uninstall\(\)[\s\S]*?\n\}/.exec(setup);
  assert.ok(uninstallFn, 'uninstall() must exist');
  assert.match(uninstallFn[0], /terminateRunningHosts\(\)/, 'uninstall must stop the live process');

  const installFn = /function install\([\s\S]*?\n\}/.exec(setup);
  assert.ok(installFn, 'install() must exist');
  assert.match(installFn[0], /terminateRunningHosts\(\)/, 'install must drop hosts running old code');
});

test('token redemption is proxied through the native host instead of the browser', () => {
  const oauthJs = read('src/shared/oauth.js');
  const serviceWorker = read('src/background/service-worker.js');
  const nativeHost = read('server/native-host.mjs');
  const tokenModule = read('server/oauth-token.mjs');

  // Extension side: side panel -> service worker -> native host
  assert.match(oauthJs, /NATIVE_OAUTH_REQUEST/);
  assert.match(oauthJs, /tryNativeTokenRequest/, 'oauth.js must try the native transport first');
  assert.match(serviceWorker, /NATIVE_OAUTH_REQUEST/);
  assert.match(serviceWorker, /callNativeHost\('oauth_token'/);

  // Host side: the endpoint is built locally, never supplied by the caller
  assert.match(nativeHost, /requestOAuthToken/);
  assert.match(tokenModule, /login\.microsoftonline\.com/);
  assert.doesNotMatch(tokenModule, /payload\.(url|endpoint)/, 'endpoint must not be caller-supplied');
  assert.doesNotMatch(tokenModule, /\bnew URL\(/, 'tenant must not be used to build a free-form URL');
});
