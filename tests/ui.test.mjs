import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAIL_API_PROVIDERS } from '../src/shared/constants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

test('Side panel HTML contains zero emojis anywhere and passes MV3 CSP checks', () => {
  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');

  assert.equal(/<script(?![^>]*src=)[^>]*>/i.test(html), false, 'No inline script tags allowed');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'No inline event handlers allowed');
  assert.equal(EMOJI_RE.test(html), false, 'Side panel HTML should contain zero emojis');
});

test('app.js, constants.js, and inbox-view.js contain zero emojis in UI strings', () => {
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');
  const constantsJs = fs.readFileSync(path.join(rootDir, 'src/shared/constants.js'), 'utf8');
  const inboxViewJs = fs.readFileSync(path.join(rootDir, 'src/shared/inbox-view.js'), 'utf8');
  const inboxSyncJs = fs.readFileSync(path.join(rootDir, 'src/shared/inbox-sync.js'), 'utf8');

  assert.equal(EMOJI_RE.test(appJs), false, 'app.js should contain zero emojis');
  assert.equal(EMOJI_RE.test(constantsJs), false, 'constants.js should contain zero emojis');
  assert.equal(EMOJI_RE.test(inboxViewJs), false, 'inbox-view.js should contain zero emojis');
  assert.equal(EMOJI_RE.test(inboxSyncJs), false, 'inbox-sync.js should contain zero emojis');
});

test('showToast reuses a single activeToast element without vertical stacking', () => {
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');
  assert.match(appJs, /\$\('activeToast'\)/);
  assert.match(appJs, /clearTimeout\(state\.toastTimer\)/);
});

test('Settings radio cards have no parenthetical suffixes and all MAIL_API_PROVIDERS define direct links', () => {
  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');
  const radioBlocks = [...html.matchAll(/<label class="radio-card">[\s\S]*?<\/label>/gi)];
  assert.equal(radioBlocks.length, 2);
  for (const blk of radioBlocks) {
    assert.equal(/[（()]/.test(blk[0]), false, 'Radio card should not contain parenthetical text');
  }
  assert.match(html, /id="mailApiQuickLinks"/);

  for (const provider of MAIL_API_PROVIDERS) {
    assert.equal(/[（()]/.test(provider.name), false, `${provider.name} should not contain parentheses`);
    assert.ok(Array.isArray(provider.links) && provider.links.length >= 1, `${provider.id} needs links`);
    for (const lk of provider.links) {
      assert.match(lk.url, /^https:\/\//);
      assert.ok(lk.label.length > 0);
    }
  }
});

test('Markdown export is completely removed and Reader Mode includes image toggle and clickable link handling', () => {
  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');

  assert.doesNotMatch(html, /btnExportReaderMd|btnExportArchiveMd|导出 MD|导出全部 Markdown/);
  assert.doesNotMatch(appJs, /btnExportReaderMd|btnExportArchiveMd|arch-export-btn|emailToMarkdown|archiveToMarkdown|导出 MD/);

  assert.match(html, /id="chkShowImages"/);
  assert.match(appJs, /sanitizeEmailHtml/);
  assert.match(appJs, /a\.reader-link\[href\]/);
});

test('TLDR and Quick Reply sections are removed while key points, todos, and badges remain', () => {
  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');

  assert.doesNotMatch(html, /resTldr|resReplies|一句话结论|快捷回复建议/);
  assert.doesNotMatch(appJs, /resTldr|resReplies|一句话结论|快捷回复建议/);

  assert.match(html, /id="resCategoryBadge"/);
  assert.match(html, /id="resPriorityBadge"/);
  assert.match(html, /id="resKeyPoints"/);
  assert.match(html, /id="resTodos"/);
});

test('Web scraping mode is completely removed and manifest has API-only permissions', () => {
  assert.equal(fs.existsSync(path.join(rootDir, 'src/content')), false, 'src/content should be deleted');
  assert.equal(
    fs.existsSync(path.join(rootDir, 'src/shared/frame-merger.js')),
    false,
    'frame-merger.js should be deleted'
  );

  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.content_scripts, undefined, 'No content_scripts allowed in API-only mode');
  for (const perm of ['tabs', 'activeTab', 'scripting']) {
    assert.equal(manifest.permissions.includes(perm), false, `Permission ${perm} should be removed`);
  }

  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');
  const obsoleteRe = /mailSource|网页自动读取|EXTRACT_ACTIVE_EMAIL|SCAN_ACTIVE_INBOX|inpCustomDomains|chkAutoSync/;
  assert.doesNotMatch(html, obsoleteRe);
  assert.doesNotMatch(appJs, obsoleteRe);
});

test('Inbox supports Overview/Mailbox-Groups toggle and interactive urgent stat filtering', () => {
  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');

  assert.match(html, /id="inboxViewModeBar"/);
  assert.match(html, /id="inboxGroupNav"/);
  assert.match(html, />总览</);
  assert.match(html, />邮箱分组</);
  assert.match(appJs, /data-stat="urgent"/);
  assert.match(appJs, /group-urgent-btn/);
});

test('Auto-refresh interval controls enforce minimum 10 minutes and background alarms permission', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'manifest.json'), 'utf8'));
  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');

  assert.equal(manifest.permissions.includes('alarms'), true);
  assert.match(html, /id="chkAutoRefresh"/);
  assert.match(html, /id="inpAutoRefreshMinutes"/);
  assert.match(html, /min="10"/);
  assert.match(html, /id="inboxRefreshMeta"/);
  assert.match(appJs, /AUTO_REFRESH_INBOX/);
  assert.match(appJs, /normalizeRefreshIntervalMinutes/);
});

test('Inbox supports selective API pulling with cached fallback for unselected accounts', () => {
  const html = fs.readFileSync(path.join(rootDir, 'src/sidepanel/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(rootDir, 'src/sidepanel/app.js'), 'utf8');

  assert.match(html, /id="inboxSyncAccountsBar"/);
  assert.match(appJs, /partitionSyncAccounts/);
  assert.match(appJs, /mergeInboxSyncResult/);
  assert.match(appJs, /getInboxCache/);
  assert.match(appJs, /saveInboxCache/);
  assert.match(appJs, /excludedSyncAccountIds/);
});
