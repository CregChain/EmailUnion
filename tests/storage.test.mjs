import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_AUTO_REFRESH_MINUTES,
  MIN_AUTO_REFRESH_MINUTES,
  normalizeRefreshIntervalMinutes,
} from '../src/shared/constants.js';
import {
  clearArchive,
  deleteArchiveItem,
  getArchive,
  getSettings,
  saveEmailToArchive,
  saveSettings,
  toggleTodoInArchive,
} from '../src/shared/storage.js';

test('saveEmailToArchive stores, deduplicates by emailKey, toggles todos, and deletes cleanly', async () => {
  await clearArchive();

  const saved1 = await saveEmailToArchive({
    id: 'k1',
    emailKey: 'k1',
    provider: 'outlook',
    providerName: 'Outlook',
    subject: 'Warframe 账号更新请求',
    sender: 'Warframe',
    bodyText: '验证码 63967',
    category: 'security',
    priority: 'urgent',
    todos: [{ text: '核实验证码', deadline: '尽快', done: false }],
  });

  assert.equal(saved1.providerName, 'Outlook');
  assert.equal((await getArchive()).length, 1);

  // Saving same emailKey again updates existing record instead of duplicating
  await saveEmailToArchive({
    id: 'k1',
    emailKey: 'k1',
    provider: 'outlook',
    providerName: 'Outlook',
    subject: 'Warframe 账号更新请求（已更新）',
    sender: 'Warframe',
    bodyText: '验证码 63967',
  });
  const listAfterDup = await getArchive();
  assert.equal(listAfterDup.length, 1);
  assert.equal(listAfterDup[0].subject, 'Warframe 账号更新请求（已更新）');

  const toggled = await toggleTodoInArchive('k1', 0);
  assert.equal(toggled.todos[0].done, true);

  await deleteArchiveItem('k1');
  assert.equal((await getArchive()).length, 0);
});

test('getSettings migrates legacy single-account fields into mailAccounts[]', async () => {
  await saveSettings({
    mailAccounts: [],
    mailApiProvider: 'imap_qq',
    mailApiImapHost: 'imap.qq.com',
    mailApiEmail: 'legacy@qq.com',
    mailApiPassword: 'secret',
  });

  const s = await getSettings();
  assert.equal(s.mailAccounts.length, 1);
  assert.equal(s.mailAccounts[0].email, 'legacy@qq.com');
  assert.equal(s.mailAccounts[0].enabled, true);
});

test('normalizeRefreshIntervalMinutes enforces strict 10-minute minimum and storage normalization', async () => {
  assert.equal(MIN_AUTO_REFRESH_MINUTES, 10);
  assert.equal(normalizeRefreshIntervalMinutes(0), 10);
  assert.equal(normalizeRefreshIntervalMinutes(-5), 10);
  assert.equal(normalizeRefreshIntervalMinutes(5), 10);
  assert.equal(normalizeRefreshIntervalMinutes(9), 10);
  assert.equal(normalizeRefreshIntervalMinutes('abc'), 10);
  assert.equal(normalizeRefreshIntervalMinutes(NaN), 10);

  assert.equal(normalizeRefreshIntervalMinutes(10), 10);
  assert.equal(normalizeRefreshIntervalMinutes(15), 15);
  assert.equal(normalizeRefreshIntervalMinutes(30), 30);
  assert.equal(normalizeRefreshIntervalMinutes(12.8), 12);
  assert.equal(normalizeRefreshIntervalMinutes(9999), MAX_AUTO_REFRESH_MINUTES);

  const saved = await saveSettings({ autoRefreshEnabled: true, autoRefreshMinutes: 3 });
  assert.equal(saved.autoRefreshMinutes, 10);
  const reloaded = await getSettings();
  assert.equal(reloaded.autoRefreshEnabled, true);
  assert.equal(reloaded.autoRefreshMinutes, 10);
});
