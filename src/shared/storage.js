import {
  CACHE_MAX_ENTRIES,
  DEFAULT_SETTINGS,
  STORAGE_KEYS,
  normalizeRefreshIntervalMinutes,
} from './constants.js';

const memoryFallback = new Map();

function hasChromeStorage() {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage && chrome.storage.local);
}

async function storageGet(key, fallbackValue) {
  if (hasChromeStorage()) {
    const res = await chrome.storage.local.get(key);
    return res[key] !== undefined ? res[key] : fallbackValue;
  }
  return memoryFallback.has(key) ? memoryFallback.get(key) : fallbackValue;
}

async function storageSet(key, value) {
  if (hasChromeStorage()) {
    await chrome.storage.local.set({ [key]: value });
    return;
  }
  memoryFallback.set(key, value);
}

function normalizeStringIdList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of value) {
    const id = String(raw || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export async function getSettings() {
  const stored = await storageGet(STORAGE_KEYS.SETTINGS, {});
  const merged = { ...DEFAULT_SETTINGS, ...(stored || {}) };

  // Migrate legacy single-account fields into mailAccounts[] if not yet populated
  if (
    (!Array.isArray(merged.mailAccounts) || merged.mailAccounts.length === 0) &&
    (merged.mailApiEmail || merged.mailApiAccessToken)
  ) {
    merged.mailAccounts = [
      {
        id: 'acc_default_1',
        label: '',
        provider: merged.mailApiProvider || 'imap_qq',
        imapHost: merged.mailApiImapHost || 'imap.qq.com',
        imapPort: Number(merged.mailApiImapPort) || 993,
        email: merged.mailApiEmail || '',
        password: merged.mailApiPassword || '',
        accessToken: merged.mailApiAccessToken || '',
        bridgeUrl: merged.mailApiBridgeUrl || 'http://127.0.0.1:19527',
        enabled: true,
      },
    ];
  } else if (!Array.isArray(merged.mailAccounts)) {
    merged.mailAccounts = [];
  }

  merged.autoRefreshEnabled = merged.autoRefreshEnabled !== false;
  merged.autoRefreshMinutes = normalizeRefreshIntervalMinutes(merged.autoRefreshMinutes);
  merged.excludedSyncAccountIds = normalizeStringIdList(merged.excludedSyncAccountIds);

  return merged;
}

export async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...(partial || {}) };
  next.autoRefreshEnabled = next.autoRefreshEnabled !== false;
  next.autoRefreshMinutes = normalizeRefreshIntervalMinutes(next.autoRefreshMinutes);
  next.excludedSyncAccountIds = normalizeStringIdList(next.excludedSyncAccountIds);
  await storageSet(STORAGE_KEYS.SETTINGS, next);
  return next;
}

export async function getArchive() {
  const list = await storageGet(STORAGE_KEYS.ARCHIVE, []);
  return Array.isArray(list) ? list : [];
}

export async function saveEmailToArchive(record) {
  const list = await getArchive();
  const key = record.emailKey || record.id;
  const idx = list.findIndex((item) => item.emailKey === key || item.id === key);
  const existing = idx >= 0 ? list[idx] : null;
  const now = new Date().toISOString();

  const normalized = {
    id: record.id || existing?.id || key || `arch_${Date.now()}`,
    emailKey: key,
    provider: record.provider || existing?.provider || 'generic',
    providerName: record.providerName || existing?.providerName || 'API 邮箱',
    url: record.url ?? existing?.url ?? '',
    subject: record.subject || existing?.subject || '(无主题)',
    sender: record.sender || existing?.sender || '未知发件人',
    senderEmail: record.senderEmail ?? existing?.senderEmail ?? '',
    date: record.date ?? existing?.date ?? '',
    bodyText: (record.bodyText ?? existing?.bodyText ?? '').slice(0, 20000),
    attachments: record.attachments ?? existing?.attachments ?? [],
    summary: record.summary !== undefined ? record.summary : (existing?.summary ?? null),
    category: record.category || record.summary?.category || existing?.category || 'work',
    priority: record.priority || record.summary?.priority || existing?.priority || 'normal',
    todos: record.todos ?? record.summary?.todos ?? existing?.todos ?? [],
    tags: record.tags ?? existing?.tags ?? [],
    note: record.note ?? existing?.note ?? '',
    archivedAt: existing ? existing.archivedAt : now,
    updatedAt: now,
  };

  if (idx >= 0) {
    list[idx] = { ...existing, ...normalized };
  } else {
    list.unshift(normalized);
  }

  await storageSet(STORAGE_KEYS.ARCHIVE, list);
  return normalized;
}

export async function updateArchiveItem(id, patch) {
  const list = await getArchive();
  const idx = list.findIndex((item) => item.id === id || item.emailKey === id);
  if (idx < 0) return null;
  list[idx] = {
    ...list[idx],
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  await storageSet(STORAGE_KEYS.ARCHIVE, list);
  return list[idx];
}

export async function deleteArchiveItem(id) {
  const list = await getArchive();
  const next = list.filter((item) => item.id !== id && item.emailKey !== id);
  await storageSet(STORAGE_KEYS.ARCHIVE, next);
  return next;
}

export async function clearArchive() {
  await storageSet(STORAGE_KEYS.ARCHIVE, []);
  return [];
}

export async function toggleTodoInArchive(emailId, todoIndex) {
  const list = await getArchive();
  const idx = list.findIndex((item) => item.id === emailId || item.emailKey === emailId);
  if (idx < 0) return null;
  const todos = Array.isArray(list[idx].todos) ? [...list[idx].todos] : [];
  if (!todos[todoIndex]) return null;
  todos[todoIndex] = { ...todos[todoIndex], done: !todos[todoIndex].done };
  list[idx] = {
    ...list[idx],
    todos,
    summary: list[idx].summary ? { ...list[idx].summary, todos } : list[idx].summary,
    updatedAt: new Date().toISOString(),
  };
  await storageSet(STORAGE_KEYS.ARCHIVE, list);
  return list[idx];
}

export async function getSummaryCache(emailKey) {
  if (!emailKey) return null;
  const cache = await storageGet(STORAGE_KEYS.CACHE, {});
  return cache[emailKey] || null;
}

export async function setSummaryCache(emailKey, data) {
  if (!emailKey || !data) return;
  const cache = await storageGet(STORAGE_KEYS.CACHE, {});
  // Refresh LRU ordering
  delete cache[emailKey];
  cache[emailKey] = {
    ...data,
    cachedAt: Date.now(),
  };
  const keys = Object.keys(cache);
  if (keys.length > CACHE_MAX_ENTRIES) {
    const excess = keys.length - CACHE_MAX_ENTRIES;
    for (let i = 0; i < excess; i++) {
      delete cache[keys[i]];
    }
  }
  await storageSet(STORAGE_KEYS.CACHE, cache);
}

export async function clearSummaryCache() {
  await storageSet(STORAGE_KEYS.CACHE, {});
}

// --- OAuth token vault -----------------------------------------------------
// Token records live outside `settings` on purpose: they never appear in the settings form,
// so a refresh_token cannot be accidentally overwritten by a form save.

export async function getOAuthTokens() {
  const map = await storageGet(STORAGE_KEYS.OAUTH_TOKENS, {});
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

export async function getOAuthToken(accountId) {
  if (!accountId) return null;
  const map = await getOAuthTokens();
  return map[String(accountId)] || null;
}

export async function saveOAuthToken(accountId, token) {
  if (!accountId || !token) return null;
  const map = await getOAuthTokens();
  map[String(accountId)] = { ...token, accountId: String(accountId) };
  await storageSet(STORAGE_KEYS.OAUTH_TOKENS, map);
  return map[String(accountId)];
}

export async function deleteOAuthToken(accountId) {
  if (!accountId) return false;
  const map = await getOAuthTokens();
  const key = String(accountId);
  if (!(key in map)) return false;
  delete map[key];
  await storageSet(STORAGE_KEYS.OAUTH_TOKENS, map);
  return true;
}

export async function clearOAuthTokens() {
  await storageSet(STORAGE_KEYS.OAUTH_TOKENS, {});
  return {};
}

function normalizeInboxCacheSnapshot(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    items: Array.isArray(src.items) ? src.items : [],
    accountSummaries: Array.isArray(src.accountSummaries) ? src.accountSummaries : [],
    nextCursors:
      src.nextCursors && typeof src.nextCursors === 'object' && !Array.isArray(src.nextCursors)
        ? { ...src.nextCursors }
        : {},
    hasMore: Boolean(src.hasMore),
    totalCount: Number.isFinite(Number(src.totalCount)) ? Number(src.totalCount) : 0,
    syncedAtByAccount:
      src.syncedAtByAccount &&
      typeof src.syncedAtByAccount === 'object' &&
      !Array.isArray(src.syncedAtByAccount)
        ? { ...src.syncedAtByAccount }
        : {},
    updatedAt: Number.isFinite(Number(src.updatedAt)) ? Number(src.updatedAt) : 0,
  };
}

export async function getInboxCache() {
  const stored = await storageGet(STORAGE_KEYS.INBOX_CACHE, null);
  return normalizeInboxCacheSnapshot(stored);
}

export async function saveInboxCache(snapshot) {
  const normalized = {
    ...normalizeInboxCacheSnapshot(snapshot),
    updatedAt: Date.now(),
  };
  await storageSet(STORAGE_KEYS.INBOX_CACHE, normalized);
  return normalized;
}

export async function clearInboxCache() {
  const empty = normalizeInboxCacheSnapshot(null);
  await storageSet(STORAGE_KEYS.INBOX_CACHE, empty);
  return empty;
}
