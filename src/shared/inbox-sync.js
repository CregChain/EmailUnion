/**
 * Pure inbox sync & snapshot cache helpers.
 * Handles selective API account partitioning and merges fresh pulls with previously
 * cached results for unselected or transiently failing accounts.
 */

export function createEmptyInboxSnapshot() {
  return {
    items: [],
    accountSummaries: [],
    nextCursors: {},
    hasMore: false,
    totalCount: 0,
    syncedAtByAccount: {},
    updatedAt: 0,
  };
}

export function sortInboxItems(items = []) {
  return [...(items || [])].sort(
    (a, b) => (b?.sortTs || 0) - (a?.sortTs || 0) || Number(b?.uid || 0) - Number(a?.uid || 0)
  );
}

function getEnabledAccountIdSet(enabledAccounts = []) {
  return new Set(
    (enabledAccounts || [])
      .filter((acc) => acc && acc.enabled !== false && acc.id)
      .map((acc) => String(acc.id))
  );
}

export function normalizeExcludedSyncAccountIds(excludedIds = [], enabledAccounts = []) {
  const validIds = getEnabledAccountIdSet(enabledAccounts);
  const seen = new Set();
  const out = [];
  for (const raw of excludedIds || []) {
    const id = String(raw || '').trim();
    if (!id || !validIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function partitionSyncAccounts(enabledAccounts = [], excludedIds = []) {
  const active = (enabledAccounts || []).filter((acc) => acc && acc.enabled !== false && acc.id);
  const normalizedExcluded = normalizeExcludedSyncAccountIds(excludedIds, active);
  const excludedSet = new Set(normalizedExcluded);

  const selectedAccounts = [];
  const skippedAccounts = [];
  for (const acc of active) {
    if (excludedSet.has(String(acc.id))) {
      skippedAccounts.push(acc);
    } else {
      selectedAccounts.push(acc);
    }
  }

  return {
    selectedAccounts,
    skippedAccounts,
    selectedIds: selectedAccounts.map((a) => String(a.id)),
    skippedIds: skippedAccounts.map((a) => String(a.id)),
    excludedIds: normalizedExcluded,
  };
}

function recalculateSnapshotMeta(summaries = [], cursors = {}) {
  const hasMore = Object.values(cursors || {}).some((c) => c !== undefined && c !== null);
  const totalCount = (summaries || []).reduce(
    (acc, s) => acc + (Number(s?.total ?? s?.count) || 0),
    0
  );
  return { hasMore, totalCount };
}

function deduplicateItemsById(items = []) {
  const seen = new Set();
  const unique = [];
  for (const item of items || []) {
    if (!item || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  return unique;
}

export function pruneInboxSnapshotForAccounts(snapshot, enabledAccounts = []) {
  const base = snapshot && typeof snapshot === 'object' ? snapshot : createEmptyInboxSnapshot();
  const validIds = getEnabledAccountIdSet(enabledAccounts);

  const items = (base.items || []).filter((it) => it && validIds.has(String(it.accountId || '')));
  const accountSummaries = (base.accountSummaries || []).filter(
    (s) => s && validIds.has(String(s.accountId || ''))
  );

  const nextCursors = {};
  for (const [accId, cursor] of Object.entries(base.nextCursors || {})) {
    if (validIds.has(String(accId))) {
      nextCursors[accId] = cursor;
    }
  }

  const syncedAtByAccount = {};
  for (const [accId, ts] of Object.entries(base.syncedAtByAccount || {})) {
    if (validIds.has(String(accId)) && Number.isFinite(Number(ts))) {
      syncedAtByAccount[accId] = Number(ts);
    }
  }

  const { hasMore, totalCount } = recalculateSnapshotMeta(accountSummaries, nextCursors);

  return {
    items: sortInboxItems(deduplicateItemsById(items)),
    accountSummaries,
    nextCursors,
    hasMore,
    totalCount,
    syncedAtByAccount,
    updatedAt: Number(base.updatedAt) || 0,
  };
}

export function mergeInboxSyncResult({
  previousSnapshot,
  fetchedResult,
  selectedAccountIds = [],
  enabledAccounts = [],
  syncedAt = Date.now(),
  classifyItem = (item) => item,
}) {
  const prunedPrev = pruneInboxSnapshotForAccounts(previousSnapshot, enabledAccounts);
  const validIds = getEnabledAccountIdSet(enabledAccounts);
  const selectedSet = new Set(
    (selectedAccountIds || []).map((id) => String(id || '').trim()).filter((id) => validIds.has(id))
  );

  const fetchedSummaries = (fetchedResult?.accountSummaries || []).filter(
    (s) => s && selectedSet.has(String(s.accountId || ''))
  );
  const succeededSet = new Set(fetchedSummaries.map((s) => String(s.accountId)));

  const freshItems = (fetchedResult?.items || [])
    .filter((it) => it && succeededSet.has(String(it.accountId || '')))
    .map((it) => classifyItem({ ...it }));

  const preservedItems = prunedPrev.items.filter(
    (it) => it && !succeededSet.has(String(it.accountId || ''))
  );

  const mergedItems = sortInboxItems(deduplicateItemsById([...freshItems, ...preservedItems]));

  const summaryMap = new Map();
  for (const sum of prunedPrev.accountSummaries) {
    if (!succeededSet.has(String(sum.accountId))) {
      summaryMap.set(String(sum.accountId), { ...sum });
    }
  }
  for (const sum of fetchedSummaries) {
    summaryMap.set(String(sum.accountId), { ...sum });
  }
  const accountSummaries = Array.from(summaryMap.values());

  const nextCursors = { ...prunedPrev.nextCursors };
  for (const accId of succeededSet) {
    if (fetchedResult?.nextCursors && accId in fetchedResult.nextCursors) {
      nextCursors[accId] = fetchedResult.nextCursors[accId];
    } else {
      delete nextCursors[accId];
    }
  }

  const syncedAtByAccount = { ...prunedPrev.syncedAtByAccount };
  for (const accId of succeededSet) {
    syncedAtByAccount[accId] = syncedAt;
  }

  const { hasMore, totalCount } = recalculateSnapshotMeta(accountSummaries, nextCursors);

  const cachedAccountSet = new Set();
  for (const it of preservedItems) {
    if (it?.accountId) cachedAccountSet.add(String(it.accountId));
  }
  for (const sum of prunedPrev.accountSummaries) {
    if (sum?.accountId && !succeededSet.has(String(sum.accountId))) {
      cachedAccountSet.add(String(sum.accountId));
    }
  }

  return {
    items: mergedItems,
    accountSummaries,
    nextCursors,
    hasMore,
    totalCount,
    syncedAtByAccount,
    updatedAt: syncedAt,
    freshCount: freshItems.length,
    cachedAccountCount: cachedAccountSet.size,
  };
}

export function mergeInboxPageResult({
  previousSnapshot,
  pageResult,
  enabledAccounts = [],
  classifyItem = (item) => item,
}) {
  const prunedPrev = pruneInboxSnapshotForAccounts(previousSnapshot, enabledAccounts);
  const seenIds = new Set(prunedPrev.items.map((it) => it.id));
  const added = [];

  for (const raw of pageResult?.items || []) {
    if (!raw || !raw.id || seenIds.has(raw.id)) continue;
    seenIds.add(raw.id);
    added.push(classifyItem({ ...raw }));
  }

  const items = [...prunedPrev.items, ...added];
  const nextCursors = {
    ...prunedPrev.nextCursors,
    ...(pageResult?.nextCursors || {}),
  };

  const summaryMap = new Map(
    prunedPrev.accountSummaries.map((sum) => [String(sum.accountId), { ...sum }])
  );
  for (const sum of pageResult?.accountSummaries || []) {
    if (!sum?.accountId) continue;
    const key = String(sum.accountId);
    const existing = summaryMap.get(key);
    if (existing) {
      existing.count = (Number(existing.count) || 0) + (Number(sum.count) || 0);
      if (sum.total !== undefined && sum.total !== null) {
        existing.total = sum.total;
      }
    } else {
      summaryMap.set(key, { ...sum });
    }
  }

  const accountSummaries = Array.from(summaryMap.values());
  const { hasMore, totalCount } = recalculateSnapshotMeta(accountSummaries, nextCursors);

  return {
    snapshot: {
      items,
      accountSummaries,
      nextCursors,
      hasMore,
      totalCount,
      syncedAtByAccount: { ...prunedPrev.syncedAtByAccount },
      updatedAt: Date.now(),
    },
    addedCount: added.length,
  };
}

export function filterSelectableCursors(cursors = {}, selectedAccountIds = [], activeGroupId = null) {
  const selectedSet = new Set((selectedAccountIds || []).map((id) => String(id || '')));
  if (activeGroupId) {
    const groupKey = String(activeGroupId);
    if (!selectedSet.has(groupKey)) return {};
    const cursor = cursors?.[groupKey];
    return cursor !== undefined && cursor !== null ? { [groupKey]: cursor } : {};
  }

  const filtered = {};
  for (const [accId, cursor] of Object.entries(cursors || {})) {
    if (!selectedSet.has(String(accId))) continue;
    if (cursor !== undefined && cursor !== null) {
      filtered[accId] = cursor;
    }
  }
  return filtered;
}

export function trimInboxSnapshotForStorage(snapshot, { maxItemsPerAccount = 150 } = {}) {
  const base = snapshot && typeof snapshot === 'object' ? snapshot : createEmptyInboxSnapshot();
  const perAccountCounts = new Map();
  const keptItems = [];

  for (const item of sortInboxItems(base.items || [])) {
    if (!item || !item.id) continue;
    const key = String(item.accountId || '__default__');
    const count = perAccountCounts.get(key) || 0;
    if (count >= maxItemsPerAccount) continue;
    perAccountCounts.set(key, count + 1);
    keptItems.push({
      ...item,
      snippet: typeof item.snippet === 'string' ? item.snippet.slice(0, 600) : '',
    });
  }

  return {
    items: keptItems,
    accountSummaries: Array.isArray(base.accountSummaries) ? base.accountSummaries : [],
    nextCursors: base.nextCursors && typeof base.nextCursors === 'object' ? { ...base.nextCursors } : {},
    hasMore: Boolean(base.hasMore),
    totalCount: Number(base.totalCount) || 0,
    syncedAtByAccount:
      base.syncedAtByAccount && typeof base.syncedAtByAccount === 'object'
        ? { ...base.syncedAtByAccount }
        : {},
    updatedAt: Number(base.updatedAt) || Date.now(),
  };
}
