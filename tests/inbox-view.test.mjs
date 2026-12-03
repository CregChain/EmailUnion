import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMailboxGroups,
  computeInboxStats,
  filterInboxItems,
  getMailboxGroupTitle,
} from '../src/shared/inbox-view.js';

const SAMPLE_ACCOUNTS = [
  { id: 'acc_qq', label: '', email: 'me@qq.com', provider: 'imap_qq', enabled: true },
  { id: 'acc_out', label: '工作 Outlook', email: 'me@outlook.com', provider: 'outlook_api', enabled: true },
  { id: 'acc_off', label: '禁用邮箱', email: 'off@163.com', provider: 'imap_163', enabled: false },
];

const SAMPLE_ITEMS = [
  { id: 'qq_1', accountId: 'acc_qq', provider: 'qq', subject: 'QQ 紧急验证码', priority: 'urgent', category: 'security', unread: true },
  { id: 'qq_2', accountId: 'acc_qq', provider: 'qq', subject: 'QQ 重要会议', priority: 'high', category: 'meeting', unread: false },
  { id: 'qq_3', accountId: 'acc_qq', provider: 'qq', subject: 'QQ 折扣促销', priority: 'low', category: 'promo', unread: true },
  { id: 'out_1', accountId: 'acc_out', provider: 'outlook', subject: 'Outlook 紧急账单', priority: 'urgent', category: 'finance', unread: true },
  { id: 'out_2', accountId: 'acc_out', provider: 'outlook', subject: 'Outlook 周报', priority: 'normal', category: 'work', unread: false },
];

test('getMailboxGroupTitle maps provider names cleanly when custom label is absent or an email address', () => {
  assert.equal(getMailboxGroupTitle({ label: '', email: 'u@qq.com', provider: 'imap_qq' }), 'QQ邮箱');
  assert.equal(getMailboxGroupTitle({ accountLabel: 'u@outlook.com', provider: 'outlook' }), 'Outlook');
  assert.equal(getMailboxGroupTitle({ label: '工作邮箱', provider: 'imap_163' }), '工作邮箱');
});

test('buildMailboxGroups generates QQ/Outlook groups (including single-account) with per-group urgent counts', () => {
  const singleGroups = buildMailboxGroups(
    SAMPLE_ITEMS.filter((i) => i.accountId === 'acc_qq'),
    [SAMPLE_ACCOUNTS[0]],
    [{ accountId: 'acc_qq', total: 42 }]
  );
  assert.equal(singleGroups.length, 1);
  assert.equal(singleGroups[0].id, 'acc_qq');
  assert.equal(singleGroups[0].title, 'QQ邮箱');
  assert.equal(singleGroups[0].loadedCount, 3);
  assert.equal(singleGroups[0].totalCount, 42);
  assert.equal(singleGroups[0].urgentCount, 2);

  const multiGroups = buildMailboxGroups(SAMPLE_ITEMS, SAMPLE_ACCOUNTS, []);
  assert.equal(multiGroups.length, 2);
  assert.equal(multiGroups[0].title, 'QQ邮箱');
  assert.equal(multiGroups[0].urgentCount, 2);
  assert.equal(multiGroups[1].title, '工作 Outlook');
  assert.equal(multiGroups[1].urgentCount, 1);
});

test('filterInboxItems isolates emails per mailbox group and supports urgent filtering inside every group', () => {
  // Inside QQ group: only QQ emails appear
  const qqAll = filterInboxItems(SAMPLE_ITEMS, {
    viewMode: 'groups',
    activeGroupId: 'acc_qq',
    statFilter: 'all',
  });
  assert.equal(qqAll.groupScoped.length, 3);
  assert.ok(qqAll.visible.every((i) => i.accountId === 'acc_qq'));

  // Clicking 重要/紧急 inside QQ group shows only urgent/high QQ emails (excludes Outlook urgent email)
  const qqUrgent = filterInboxItems(SAMPLE_ITEMS, {
    viewMode: 'groups',
    activeGroupId: 'acc_qq',
    statFilter: 'urgent',
  });
  assert.deepEqual(qqUrgent.visible.map((i) => i.id), ['qq_1', 'qq_2']);
  assert.deepEqual(computeInboxStats(qqUrgent.groupScoped), {
    total: 3,
    unread: 2,
    urgent: 2,
    promo: 1,
  });

  // Inside Outlook group + clicking 重要/紧急 shows only Outlook urgent email
  const outUrgent = filterInboxItems(SAMPLE_ITEMS, {
    viewMode: 'groups',
    activeGroupId: 'acc_out',
    statFilter: 'urgent',
  });
  assert.deepEqual(outUrgent.visible.map((i) => i.id), ['out_1']);

  // Overview mode + clicking 重要/紧急 combines across both accounts
  const overviewUrgent = filterInboxItems(SAMPLE_ITEMS, {
    viewMode: 'overview',
    statFilter: 'urgent',
    categoryFilter: 'finance',
  });
  assert.equal(overviewUrgent.statScoped.length, 3);
  assert.deepEqual(overviewUrgent.visible.map((i) => i.id), ['out_1']);

  // Overview unread & promo filters
  assert.equal(
    filterInboxItems(SAMPLE_ITEMS, { viewMode: 'overview', statFilter: 'unread' }).visible.length,
    3
  );
  assert.deepEqual(
    filterInboxItems(SAMPLE_ITEMS, { viewMode: 'overview', statFilter: 'promo' }).visible.map((i) => i.id),
    ['qq_3']
  );
});
