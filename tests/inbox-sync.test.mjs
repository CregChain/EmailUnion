import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyInboxSnapshot,
  filterSelectableCursors,
  mergeInboxPageResult,
  mergeInboxSyncResult,
  normalizeExcludedSyncAccountIds,
  partitionSyncAccounts,
  pruneInboxSnapshotForAccounts,
  trimInboxSnapshotForStorage,
} from '../src/shared/inbox-sync.js';

const ACCOUNTS = [
  { id: 'acc_qq', provider: 'imap_qq', label: 'QQ', enabled: true },
  { id: 'acc_out', provider: 'outlook_api', label: 'Outlook', enabled: true },
  { id: 'acc_163', provider: 'imap_163', label: '163', enabled: true },
  { id: 'acc_off', provider: 'imap_126', label: '126', enabled: false },
];

test('partitionSyncAccounts selects new accounts by default and excludes toggled IDs', () => {
  const normalized = normalizeExcludedSyncAccountIds(['acc_out', 'acc_off', 'missing', 'acc_out'], ACCOUNTS);
  assert.deepEqual(normalized, ['acc_out']);

  const part = partitionSyncAccounts(ACCOUNTS, ['acc_out', 'missing']);
  assert.deepEqual(part.selectedIds, ['acc_qq', 'acc_163']);
  assert.deepEqual(part.skippedIds, ['acc_out']);
  assert.equal(part.selectedAccounts.length, 2);
  assert.equal(part.skippedAccounts.length, 1);
  assert.deepEqual(part.excludedIds, ['acc_out']);
});

test('mergeInboxSyncResult replaces selected accounts and preserves cached unselected accounts', () => {
  const previousSnapshot = {
    items: [
      { id: 'acc_qq::1', uid: '1', accountId: 'acc_qq', subject: 'QQ Old', sortTs: 100 },
      { id: 'acc_out::10', uid: '10', accountId: 'acc_out', subject: 'Outlook Cached', sortTs: 300 },
      { id: 'acc_163::20', uid: '20', accountId: 'acc_163', subject: '163 Cached', sortTs: 200 },
    ],
    accountSummaries: [
      { accountId: 'acc_qq', accountLabel: 'QQ', count: 1, total: 5 },
      { accountId: 'acc_out', accountLabel: 'Outlook', count: 1, total: 12 },
      { accountId: 'acc_163', accountLabel: '163', count: 1, total: 8 },
    ],
    nextCursors: { acc_qq: 1, acc_out: 10, acc_163: 20 },
    hasMore: true,
    totalCount: 25,
    syncedAtByAccount: { acc_qq: 1000, acc_out: 1000, acc_163: 1000 },
    updatedAt: 1000,
  };

  // Only acc_qq & acc_163 were selected; acc_qq succeeded and acc_163 errored; acc_out was unselected.
  const fetchedResult = {
    items: [
      { id: 'acc_qq::2', uid: '2', accountId: 'acc_qq', subject: 'QQ Fresh', sortTs: 400 },
    ],
    accountSummaries: [{ accountId: 'acc_qq', accountLabel: 'QQ', count: 1, total: 6 }],
    nextCursors: { acc_qq: 2 },
    errors: [{ accountId: 'acc_163', message: 'Network timeout' }],
  };

  const merged = mergeInboxSyncResult({
    previousSnapshot,
    fetchedResult,
    selectedAccountIds: ['acc_qq', 'acc_163'],
    enabledAccounts: ACCOUNTS,
    syncedAt: 5000,
    classifyItem: (it) => ({ ...it, category: 'work' }),
  });

  // QQ updated to fresh item; Outlook unselected -> cached preserved; 163 failed -> cached preserved
  assert.deepEqual(
    merged.items.map((it) => it.id),
    ['acc_qq::2', 'acc_out::10', 'acc_163::20']
  );
  assert.equal(merged.items[0].category, 'work');
  assert.equal(merged.nextCursors.acc_qq, 2);
  assert.equal(merged.nextCursors.acc_out, 10);
  assert.equal(merged.nextCursors.acc_163, 20);
  assert.equal(merged.syncedAtByAccount.acc_qq, 5000);
  assert.equal(merged.syncedAtByAccount.acc_out, 1000);
  assert.equal(merged.syncedAtByAccount.acc_163, 1000);
  assert.equal(merged.totalCount, 26);
  assert.equal(merged.freshCount, 1);
  assert.equal(merged.cachedAccountCount, 2);
});

test('filterSelectableCursors excludes unselected accounts and mergeInboxPageResult appends pages', () => {
  const cursors = { acc_qq: 30, acc_out: 30, acc_163: null };
  assert.deepEqual(filterSelectableCursors(cursors, ['acc_qq']), { acc_qq: 30 });
  assert.deepEqual(filterSelectableCursors(cursors, ['acc_qq'], 'acc_out'), {});
  assert.deepEqual(filterSelectableCursors(cursors, ['acc_qq', 'acc_out'], 'acc_out'), { acc_out: 30 });

  const prev = {
    ...createEmptyInboxSnapshot(),
    items: [{ id: 'acc_qq::1', uid: '1', accountId: 'acc_qq', subject: 'First' }],
    accountSummaries: [{ accountId: 'acc_qq', count: 1, total: 3 }],
    nextCursors: { acc_qq: 1 },
  };
  const { snapshot, addedCount } = mergeInboxPageResult({
    previousSnapshot: prev,
    pageResult: {
      items: [
        { id: 'acc_qq::1', uid: '1', accountId: 'acc_qq', subject: 'Dup' },
        { id: 'acc_qq::2', uid: '2', accountId: 'acc_qq', subject: 'Second' },
      ],
      accountSummaries: [{ accountId: 'acc_qq', count: 1, total: 3 }],
      nextCursors: { acc_qq: null },
    },
    enabledAccounts: ACCOUNTS,
  });
  assert.equal(addedCount, 1);
  assert.equal(snapshot.items.length, 2);
  assert.equal(snapshot.accountSummaries[0].count, 2);
  assert.equal(snapshot.hasMore, false);
});

test('pruneInboxSnapshotForAccounts drops disabled/removed accounts and trimInboxSnapshotForStorage caps items', () => {
  const manyQq = Array.from({ length: 10 }, (_, idx) => ({
    id: `acc_qq::${idx}`,
    uid: String(idx),
    accountId: 'acc_qq',
    snippet: 'x'.repeat(800),
    sortTs: idx,
  }));
  const trimmed = trimInboxSnapshotForStorage(
    {
      items: [
        ...manyQq,
        { id: 'acc_off::1', accountId: 'acc_off', sortTs: 99 },
      ],
    },
    { maxItemsPerAccount: 3 }
  );
  const qqKept = trimmed.items.filter((i) => i.accountId === 'acc_qq');
  assert.equal(qqKept.length, 3);
  assert.equal(qqKept[0].id, 'acc_qq::9');
  assert.equal(qqKept[0].snippet.length, 600);

  const pruned = pruneInboxSnapshotForAccounts(trimmed, ACCOUNTS);
  assert.equal(pruned.items.some((i) => i.accountId === 'acc_off'), false);
});
