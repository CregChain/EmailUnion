import {
  AI_PRESETS,
  CATEGORY_MAP,
  EMAIL_CATEGORIES,
  MAIL_API_PROVIDERS,
  MIN_AUTO_REFRESH_MINUTES,
  OAUTH_CONSOLE_LINKS,
  OUTLOOK_TENANTS,
  PRIORITY_LEVELS,
  normalizeRefreshIntervalMinutes,
} from '../shared/constants.js';
import {
  buildEmailKey,
  cleanEmailText,
  escapeHtml,
  highlightTextToHtml,
  isSafeImageUrl,
  linkifyTextToHtml,
  sanitizeEmailHtml,
} from '../shared/sanitizer.js';
import {
  clearArchive,
  clearInboxCache,
  clearSummaryCache,
  deleteArchiveItem,
  deleteOAuthToken,
  getArchive,
  getInboxCache,
  getOAuthTokens,
  getSettings,
  getSummaryCache,
  saveEmailToArchive,
  saveInboxCache,
  saveOAuthToken,
  saveSettings,
  setSummaryCache,
  toggleTodoInArchive,
  updateArchiveItem,
} from '../shared/storage.js';
import { analyzeEmailLocally, classifyInboxItemLocally } from '../shared/local-analyzer.js';
import {
  askEmailQuestion,
  batchClassifyInboxWithAI,
  summarizeEmailWithAI,
  testAIConnection,
  translateEmailText,
} from '../shared/ai-client.js';
import {
  getExtensionRedirectUrl,
  getLastTokenDiagnostics,
  refreshOAuthToken,
  signInWithOAuth,
} from '../shared/oauth.js';
import {
  archiveMailboxMessage,
  checkBridgeHealth,
  fetchMailboxMessage,
  fetchMultiAccountInbox,
  testMailboxApi,
} from '../shared/mail-api-client.js';
import {
  buildMailboxGroups,
  computeInboxStats,
  filterInboxItems,
  getMailboxGroupTitle,
} from '../shared/inbox-view.js';
import {
  createEmptyInboxSnapshot,
  filterSelectableCursors,
  mergeInboxPageResult,
  mergeInboxSyncResult,
  normalizeExcludedSyncAccountIds,
  partitionSyncAccounts,
  pruneInboxSnapshotForAccounts,
  trimInboxSnapshotForStorage,
} from '../shared/inbox-sync.js';

/** Hard ceiling for one inbox synchronisation so the button can never stay stuck. */
const INBOX_SCAN_TIMEOUT_MS = 180000;

/**
 * Resolves when `promise` settles, or rejects after `timeoutMs`. Used as a last-resort guard on
 * top of the per-request timeouts in mail-api-client.
 */
function withSoftTimeout(promise, timeoutMs, message) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

const state = {
  settings: null,
  activeTab: 'organizer',
  activeSubtab: 'inbox',
  email: null,
  summary: null,
  summaryMode: 'brief',
  qaHistory: [],
  inboxItems: [],
  inboxAccountSummaries: [],
  inboxCursors: {},
  inboxHasMore: false,
  inboxTotalCount: 0,
  inboxSyncedAtByAccount: {},
  inboxViewMode: 'overview',
  activeMailboxGroup: null,
  inboxStatFilter: 'all',
  inboxFilter: 'all',
  archive: [],
  draftAccounts: [],
  editingAccountId: null,
  oauthTokens: {},
  pendingOauthRecord: null,
  pendingCertPrompt: null,
  nativeHostReady: null,
  bridgeHealthChecking: false,
  abortController: null,
  isGenerating: false,
  autoRefreshTimer: null,
  isFetchingInbox: false,
  lastInboxRefreshAt: 0,
  toastTimer: null,
};

const $ = (id) => document.getElementById(id);

function showToast(msg) {
  const container = $('toastContainer');
  if (!container) return;
  let toastEl = $('activeToast');
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.id = 'activeToast';
    toastEl.className = 'toast';
    container.appendChild(toastEl);
  }
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    toastEl.classList.add('hidden');
  }, 2400);
}

/** Keeps error toasts free of duplicated prefixes such as "授权失败：授权失败：". */
function authErrorMessage(err) {
  const msg = String(err?.message || '').trim() || '未知错误';
  return /^授权失败/.test(msg) ? msg : `授权失败：${msg}`;
}

async function copyToClipboard(text, okMsg = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg);
  } catch {
    showToast('复制失败，请手动选中文本复制');
  }
}

function downloadTextFile(filename, content, mime = 'text/markdown;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openExternalUrl(url) {
  if (!url) return;
  if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    chrome.tabs.create({ url });
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

function applyAppTheme(themeSetting) {
  let effective = themeSetting || 'auto';
  if (effective === 'auto') {
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
    effective = prefersDark ? 'dark' : 'light';
  }
  document.documentElement.setAttribute('data-theme', effective);
}

function getEnabledMailAccounts(settings = state.settings) {
  return (settings?.mailAccounts || []).filter((a) => a && a.enabled !== false);
}

function getInboxSyncPartition(accounts = getEnabledMailAccounts()) {
  return partitionSyncAccounts(accounts, state.settings?.excludedSyncAccountIds || []);
}

function classifyAndStampInboxItem(item) {
  const classified = classifyInboxItemLocally(item);
  classified._archiveKey = classified._archiveKey || getInboxArchiveKey(classified);
  return classified;
}

function getCurrentInboxSnapshot() {
  return {
    items: state.inboxItems,
    accountSummaries: state.inboxAccountSummaries,
    nextCursors: state.inboxCursors,
    hasMore: state.inboxHasMore,
    totalCount: state.inboxTotalCount,
    syncedAtByAccount: state.inboxSyncedAtByAccount,
    updatedAt: state.lastInboxRefreshAt || 0,
  };
}

function applyInboxSnapshot(snapshot) {
  const next = snapshot || createEmptyInboxSnapshot();
  state.inboxItems = Array.isArray(next.items)
    ? next.items.map((it) => ({
        ...it,
        _archiveKey: it._archiveKey || getInboxArchiveKey(it),
      }))
    : [];
  state.inboxAccountSummaries = Array.isArray(next.accountSummaries) ? next.accountSummaries : [];
  state.inboxCursors = next.nextCursors && typeof next.nextCursors === 'object' ? next.nextCursors : {};
  state.inboxHasMore = Boolean(next.hasMore);
  state.inboxTotalCount = Number(next.totalCount) || 0;
  state.inboxSyncedAtByAccount =
    next.syncedAtByAccount && typeof next.syncedAtByAccount === 'object'
      ? next.syncedAtByAccount
      : {};
  const classifyBtn = $('btnAiClassifyInbox');
  if (classifyBtn) {
    classifyBtn.disabled = state.inboxItems.length === 0;
  }
}

async function persistCurrentInboxSnapshot() {
  try {
    await saveInboxCache(trimInboxSnapshotForStorage(getCurrentInboxSnapshot()));
  } catch {
    // Cache persistence failures must not block rendering
  }
}

function updateInboxProviderBadge(accounts = getEnabledMailAccounts(), summaries = state.inboxAccountSummaries) {
  if (state.email) return;
  if (accounts.length > 1) {
    setProviderBadge('generic', `多邮箱 API (${summaries.length}/${accounts.length})`);
  } else if (summaries[0]) {
    setProviderBadge(summaries[0].provider, summaries[0].accountLabel);
  } else {
    updateDefaultProviderBadge();
  }
}

function getMailApiPreset(providerId = state.settings?.mailApiProvider) {
  return MAIL_API_PROVIDERS.find((p) => p.id === providerId) || MAIL_API_PROVIDERS[0];
}

function updateDefaultProviderBadge() {
  if (state.email) return;
  const enabled = getEnabledMailAccounts();
  if (enabled.length > 1) {
    setProviderBadge('generic', `多邮箱 API (${enabled.length})`);
  } else if (enabled.length === 1) {
    const preset = getMailApiPreset(enabled[0].provider);
    setProviderBadge(preset.providerId, enabled[0].label || preset.providerName);
  } else {
    setProviderBadge('generic', '未添加邮箱账号');
  }
}

function renderEngineAndSourceTags() {
  const tag = $('engineStatusTag');
  if (tag && state.settings) {
    if (state.settings.engine === 'api' && state.settings.apiBaseUrl) {
      tag.textContent = state.settings.model || 'API 模式';
    } else {
      tag.textContent = '离线本地引擎';
    }
  }

  const srcBadge = $('sourceModeBadge');
  if (srcBadge) {
    const enabledCount = getEnabledMailAccounts().length;
    srcBadge.textContent = enabledCount > 1 ? `API (${enabledCount})` : 'API 直连';
    srcBadge.classList.add('is-api');
  }

  const scanBtn = $('btnScanInbox');
  if (scanBtn && !scanBtn.disabled) {
    scanBtn.textContent = '拉取 API 收件箱';
  }

  const pageSizeSel = $('selInboxPageSize');
  if (pageSizeSel && state.settings) {
    pageSizeSel.classList.remove('hidden');
    pageSizeSel.value = String(state.settings.inboxPageSize || 30);
  }

  updateDefaultProviderBadge();
}

function setProviderBadge(provider, providerName) {
  const badge = $('providerBadge');
  if (!badge) return;
  badge.dataset.provider = provider || 'generic';
  badge.textContent = providerName || '邮箱 API';
}

function getInboxArchiveKey(item) {
  return buildEmailKey({
    provider: item?.provider || 'generic',
    subject: item?.subject || '',
    senderEmail: item?.senderEmail || item?.sender || '',
    bodyText: item?.snippet || item?.rawId || item?.id || '',
  });
}

function isEmailArchived(key) {
  if (!key) return false;
  return state.archive.some((a) => a.emailKey === key || a.id === key);
}

function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    const active = btn.dataset.tab === tabName;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('tabSummary').classList.toggle('active', tabName === 'summary');
  $('tabReader').classList.toggle('active', tabName === 'reader');
  $('tabOrganizer').classList.toggle('active', tabName === 'organizer');

  updateEmptyStateVisibility();
}

function switchSubtab(subName) {
  state.activeSubtab = subName;
  document.querySelectorAll('.subtab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.subtab === subName);
  });
  $('subtabInbox').classList.toggle('active', subName === 'inbox');
  $('subtabArchive').classList.toggle('active', subName === 'archive');
  $('subtabTodos').classList.toggle('active', subName === 'todos');
}

function updateEmptyStateVisibility(errorMsg = '') {
  const hasEmail = Boolean(state.email && (state.email.bodyText || state.email.subject));
  const showEmpty = !hasEmail && state.activeTab !== 'organizer';
  $('emptyState').classList.toggle('hidden', !showEmpty);

  if (showEmpty) {
    $('emptyTitle').textContent = errorMsg ? '加载邮件失败' : '请选择一封邮件';
    $('emptyDesc').textContent =
      errorMsg || '在「邮件整理」中拉取已接入邮箱的收件箱，点击任意邮件即可生成 AI 总结与原文阅读。';
  }

  $('emailMetaCard').classList.toggle('hidden', !hasEmail);
  $('summaryControls').classList.toggle('hidden', !hasEmail);
  $('qaCard').classList.toggle('hidden', !hasEmail);
  $('readerToolbar').classList.toggle('hidden', !hasEmail);
  $('readerCanvas').classList.toggle('hidden', !hasEmail);
}

function renderArchiveButtonsState() {
  if (!state.email) return;
  const archived = isEmailArchived(state.email.emailKey);
  const archBtn = $('btnArchiveEmail');
  archBtn.textContent = archived ? '已归档' : '归档';
  archBtn.classList.toggle('btn-archived', archived);
  archBtn.classList.toggle('btn-outline', !archived);

  const serverBtn = $('btnServerArchive');
  const isApiItem = state.email.source === 'api' && Boolean(state.email.id);
  serverBtn.classList.toggle('hidden', !isApiItem);
}

function renderEmailMetadata() {
  const email = state.email;
  if (!email) return;

  setProviderBadge(email.provider, email.providerName);
  $('metaSubject').textContent = email.subject || '(无主题)';
  $('metaSender').textContent = `发件人: ${email.sender || email.senderEmail || '未知'}`;
  $('metaDate').textContent = email.date ? `时间: ${email.date}` : '时间未知';
  $('metaStats').textContent = `${email.wordCount || 0} 字 · 约 ${email.readMinutes || 1} 分钟`;
  renderArchiveButtonsState();

  const attBox = $('metaAttachments');
  if (email.attachments?.length) {
    attBox.innerHTML = email.attachments
      .map(
        (att) =>
          `<span class="att-pill">附件: ${escapeHtml(att.name)}${att.size ? ` (${escapeHtml(att.size)})` : ''}</span>`
      )
      .join('');
    attBox.classList.remove('hidden');
  } else {
    attBox.innerHTML = '';
    attBox.classList.add('hidden');
  }
}

function renderSummaryResult(summary) {
  state.summary = summary;
  if (!summary) {
    $('summaryResult').classList.add('hidden');
    return;
  }

  $('summaryResult').classList.remove('hidden');

  const catInfo = CATEGORY_MAP[summary.category] || { label: '工作项目', color: '#3b82f6' };
  const catEl = $('resCategoryBadge');
  catEl.textContent = catInfo.label;
  catEl.style.background = `${catInfo.color}1f`;
  catEl.style.color = catInfo.color;

  const prioInfo = PRIORITY_LEVELS[summary.priority] || PRIORITY_LEVELS.normal;
  const prioEl = $('resPriorityBadge');
  prioEl.textContent = prioInfo.label;
  prioEl.style.background = `${prioInfo.color}1f`;
  prioEl.style.color = prioInfo.color;

  const kpEl = $('resKeyPoints');
  kpEl.innerHTML = (summary.keyPoints || [])
    .map((pt) => `<li>${escapeHtml(pt)}</li>`)
    .join('');

  const todos = summary.todos || [];
  $('resTodoCount').textContent = todos.length ? `${todos.length} 项` : '无待办';
  const todosEl = $('resTodos');
  if (!todos.length) {
    todosEl.innerHTML = '<div class="muted-hint">未检测到明确的行动项或截止时间。</div>';
  } else {
    todosEl.innerHTML = todos
      .map(
        (td, idx) => `
      <label class="todo-item ${td.done ? 'done' : ''}">
        <input type="checkbox" class="summary-todo-chk" data-idx="${idx}" ${td.done ? 'checked' : ''} />
        <div class="todo-content">
          <span class="todo-text">${escapeHtml(td.text)}</span>
          ${td.deadline ? `<span class="todo-deadline">截止: ${escapeHtml(td.deadline)}</span>` : ''}
        </div>
      </label>`
      )
      .join('');
  }
}

function renderReader() {
  const email = state.email;
  if (!email) return;

  const s = state.settings;
  const fontSize = s?.readerFontSize || 15;
  const rTheme = s?.readerTheme || 'default';
  const stripQuotes = s?.stripQuotes !== false;
  const showImages = s?.showImages !== false;
  const highlight = s?.highlightEntities !== false;

  $('readerFontLabel').textContent = `${fontSize}px`;
  $('chkStripQuotes').checked = stripQuotes;
  $('chkShowImages').checked = showImages;
  $('chkHighlight').checked = highlight;

  document.querySelectorAll('.theme-dot').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rtheme === rTheme);
  });

  const canvas = $('readerCanvas');
  canvas.dataset.readerTheme = rTheme;
  canvas.style.fontSize = `${fontSize}px`;

  $('readerSubject').textContent = email.subject || '(无主题)';
  $('readerMeta').textContent = [
    email.sender ? `发件人: ${email.sender}` : '',
    email.senderEmail ? `<${email.senderEmail}>` : '',
    email.date ? `时间: ${email.date}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const renderBlock = (text, rawHtml = '') => {
    if (rawHtml && rawHtml.trim()) {
      const sanitizedHtml = sanitizeEmailHtml(rawHtml, {
        showImages,
        highlight,
        stripQuotes,
      });
      if (
        sanitizedHtml &&
        (/<img\b/i.test(sanitizedHtml) || sanitizedHtml.replace(/<[^>]+>/g, '').trim())
      ) {
        return sanitizedHtml;
      }
    }
    const cleaned = cleanEmailText(text, { stripQuotes });
    if (!cleaned) return '<p class="reader-paragraph muted-hint">（引用内容已隐藏）</p>';
    return cleaned
      .split(/\n{2,}/)
      .map((para) => {
        const html = highlight ? highlightTextToHtml(para) : linkifyTextToHtml(para);
        return `<p class="reader-paragraph">${html.replace(/\n/g, '<br />')}</p>`;
      })
      .join('');
  };

  const bodyEl = $('readerBody');
  let mainHtml = '';
  if (email.messages && email.messages.length > 1) {
    mainHtml = email.messages
      .map(
        (m, idx) => `
      <div class="reader-thread-msg">
        <div class="reader-thread-head">#${idx + 1} ${escapeHtml(m.sender || m.senderEmail || '发件人')} · ${escapeHtml(m.date || '')}</div>
        ${renderBlock(m.bodyText, m.bodyHtml || '')}
      </div>`
      )
      .join('');
  } else {
    mainHtml = renderBlock(email.bodyText || '', email.bodyHtml || '');
  }

  let galleryHtml = '';
  if (showImages && Array.isArray(email.images) && email.images.length > 0) {
    const safeImgs = email.images
      .map((img) => ({
        src: isSafeImageUrl(img?.src || img),
        alt: String(img?.alt || '').trim(),
      }))
      .filter((img) => Boolean(img.src));
    if (safeImgs.length > 0) {
      galleryHtml = `<div class="reader-image-gallery">${safeImgs
        .map(
          (img) =>
            `<img src="${escapeHtml(img.src)}" alt="${escapeHtml(img.alt || '邮件图片')}" class="reader-img" loading="lazy" referrerpolicy="no-referrer" />`
        )
        .join('')}</div>`;
    }
  }

  bodyEl.innerHTML = `${mainHtml}${galleryHtml}`;
}

async function openEmailInPanel(emailObj, { autoSummarize = true } = {}) {
  const prevKey = state.email?.emailKey;
  state.email = emailObj;
  if (prevKey !== emailObj.emailKey) {
    state.qaHistory = [];
    renderQaHistory();
    $('readerTranslationBox').classList.add('hidden');
  }

  updateEmptyStateVisibility();
  renderEmailMetadata();
  renderReader();

  const cached = await getSummaryCache(emailObj.emailKey);
  if (cached && cached.mode === state.summaryMode) {
    renderSummaryResult(cached);
    return;
  }

  if (autoSummarize) {
    await generateSummary();
  }
}

async function generateSummary() {
  if (!state.email) return;

  if (state.isGenerating && state.abortController) {
    state.abortController.abort();
    return;
  }

  const useApi = state.settings?.engine === 'api' && Boolean(state.settings?.apiBaseUrl);
  if (!useApi) {
    const localRes = analyzeEmailLocally(state.email, { mode: state.summaryMode });
    renderSummaryResult(localRes);
    await setSummaryCache(state.email.emailKey, localRes);
    return;
  }

  state.isGenerating = true;
  state.abortController = new AbortController();
  const btn = $('btnSummarize');
  btn.textContent = '停止生成';
  $('streamPreviewCard').classList.remove('hidden');
  $('streamPreviewText').textContent = '正在连接大模型...';
  $('summaryResult').classList.add('hidden');

  try {
    const result = await summarizeEmailWithAI(state.email, state.settings, {
      mode: state.summaryMode,
      signal: state.abortController.signal,
      onDelta: (_delta, fullSoFar) => {
        $('streamPreviewText').textContent = fullSoFar;
      },
    });
    $('streamPreviewCard').classList.add('hidden');
    renderSummaryResult(result);
    await setSummaryCache(state.email.emailKey, result);
  } catch (err) {
    $('streamPreviewCard').classList.add('hidden');
    if (err?.name === 'AbortError') {
      showToast('已停止生成');
    } else {
      showToast(`API 调用失败，已自动切换本地总结：${err.message}`);
      const fallback = analyzeEmailLocally(state.email, { mode: state.summaryMode });
      renderSummaryResult(fallback);
    }
  } finally {
    state.isGenerating = false;
    state.abortController = null;
    btn.textContent = '生成智能总结';
  }
}

function renderQaHistory() {
  const container = $('qaMessages');
  container.innerHTML = state.qaHistory
    .map(
      (m) =>
        `<div class="qa-msg ${m.role === 'user' ? 'user' : 'assistant'}">${escapeHtml(m.content)}</div>`
    )
    .join('');
  container.scrollTop = container.scrollHeight;
}

async function handleAskQuestion(question) {
  const q = question.trim();
  if (!q || !state.email) return;

  state.qaHistory.push({ role: 'user', content: q });
  const assistantMsg = { role: 'assistant', content: '思考中...' };
  state.qaHistory.push(assistantMsg);
  renderQaHistory();

  try {
    const answer = await askEmailQuestion(
      state.email,
      state.qaHistory.slice(0, -2),
      q,
      state.settings,
      {
        onDelta: (_d, full) => {
          assistantMsg.content = full;
          renderQaHistory();
        },
      }
    );
    assistantMsg.content = answer;
    renderQaHistory();
  } catch (err) {
    assistantMsg.content = `回答失败: ${err.message}`;
    renderQaHistory();
  }
}

// --- Organizer: Multi-Account API Inbox ---
function formatSyncAccountChipLabel(account, titleCounts) {
  const preset = getMailApiPreset(account?.provider);
  const baseTitle = getMailboxGroupTitle({
    label: account?.label,
    provider: account?.provider,
    providerName: preset.providerName,
  });
  if ((titleCounts.get(baseTitle) || 0) > 1 && account?.email) {
    return `${baseTitle} (${account.email})`;
  }
  return baseTitle;
}

function renderInboxSyncSelector(accounts = getEnabledMailAccounts()) {
  const bar = $('inboxSyncAccountsBar');
  if (!bar) return;
  if (!accounts.length) {
    bar.innerHTML = '';
    bar.classList.add('hidden');
    return;
  }

  const { selectedAccounts, skippedAccounts, excludedIds } = getInboxSyncPartition(accounts);
  const excludedSet = new Set(excludedIds);
  const allSelected = skippedAccounts.length === 0;

  const countsByAccount = new Map();
  for (const item of state.inboxItems || []) {
    if (!item?.accountId) continue;
    countsByAccount.set(item.accountId, (countsByAccount.get(item.accountId) || 0) + 1);
  }

  const titleCounts = new Map();
  for (const acc of accounts) {
    const preset = getMailApiPreset(acc.provider);
    const title = getMailboxGroupTitle({
      label: acc.label,
      provider: acc.provider,
      providerName: preset.providerName,
    });
    titleCounts.set(title, (titleCounts.get(title) || 0) + 1);
  }

  const summaryText = allSelected
    ? `本次拉取：全部 ${accounts.length} 个邮箱 API`
    : `本次拉取：已选 ${selectedAccounts.length}/${accounts.length} 个（未选使用上次缓存）`;

  const actionAttr = allSelected ? 'clear-all' : 'select-all';
  const actionLabel = allSelected ? '全不选' : '全选';

  const chipsHtml = accounts
    .map((acc) => {
      const id = String(acc.id);
      const selected = !excludedSet.has(id);
      const label = formatSyncAccountChipLabel(acc, titleCounts);
      const cachedCount = countsByAccount.get(id) || 0;
      const statusTag = !selected
        ? `<span class="sync-chip-tag">${cachedCount > 0 ? `缓存 ${cachedCount}` : '未拉取'}</span>`
        : '';
      return `<button type="button" class="sync-account-chip ${selected ? '' : 'is-skipped'}" data-sync-acc-id="${escapeHtml(id)}" aria-pressed="${selected ? 'true' : 'false'}" title="${escapeHtml(acc.email || label)}"><span class="sync-chip-check" aria-hidden="true"></span><span>${escapeHtml(label)}</span>${statusTag}</button>`;
    })
    .join('');

  bar.classList.remove('hidden');
  bar.innerHTML = `
    <div class="sync-accounts-head">
      <span class="sync-accounts-title">${escapeHtml(summaryText)}</span>
      <button type="button" class="btn btn-xs btn-ghost" data-sync-action="${actionAttr}">${actionLabel}</button>
    </div>
    <div class="sync-accounts-chips">${chipsHtml}</div>
  `;
}

function renderMailboxGroupCards(groups, allItems, skippedIdSet) {
  const listEl = $('inboxList');
  if (!groups.length) {
    listEl.innerHTML =
      '<div class="card muted-empty">尚未添加已启用的邮箱账号。请点击右上角设置添加 QQ、Outlook、163 或 Gmail 账号后，此处会自动生成对应邮箱分组。</div>';
    return;
  }

  listEl.innerHTML = groups
    .map((g) => {
      const isSkipped = skippedIdSet.has(String(g.id));
      let footerHint = '';
      if (isSkipped && g.loadedCount > 0) {
        footerHint = '<div class="muted-hint">未勾选拉取，当前展示上次缓存</div>';
      } else if (isSkipped) {
        footerHint = '<div class="muted-hint">未勾选拉取，且暂无上次缓存</div>';
      } else if (allItems.length === 0) {
        footerHint = '<div class="muted-hint">点击上方「拉取 API 收件箱」同步此邮箱邮件</div>';
      }
      return `
      <div class="card mailbox-group-card" data-group-id="${escapeHtml(g.id)}">
        <div class="group-card-head">
          <div>
            <div class="group-card-title">${escapeHtml(g.title)}</div>
            ${g.email ? `<div class="group-card-email">${escapeHtml(g.email)}</div>` : ''}
          </div>
          <span class="provider-badge" data-provider="${escapeHtml(g.provider)}">${g.loadedCount} 封</span>
        </div>
        <div class="group-card-stats">
          <span class="stat-chip">共 ${g.loadedCount} 封</span>
          <span class="stat-chip">未读 ${g.unreadCount}</span>
          <button type="button" class="stat-chip stat-chip-urgent group-urgent-btn" data-group-id="${escapeHtml(g.id)}" title="只看此分组的重要/紧急邮件">重要/紧急 ${g.urgentCount}</button>
          <span class="stat-chip">推广订阅 ${g.promoCount}</span>
        </div>
        ${footerHint}
      </div>`;
    })
    .join('');
}

function renderInboxEmailCards(visible, inSpecificGroup) {
  const listEl = $('inboxList');
  if (!visible.length) {
    const emptyNotice =
      state.inboxStatFilter === 'urgent'
        ? '当前分组暂无重要/紧急邮件。'
        : inSpecificGroup
          ? '当前邮箱分组暂无匹配邮件。'
          : '当前筛选条件下暂无邮件。';
    const resetHtml =
      state.inboxStatFilter !== 'all' || state.inboxFilter !== 'all'
        ? '<div style="margin-top:8px"><button type="button" class="btn btn-xs btn-outline reset-inbox-filter-btn">查看当前全部邮件</button></div>'
        : '';
    listEl.innerHTML = `<div class="card muted-empty"><div>${emptyNotice}</div>${resetHtml}</div>`;
    return;
  }

  listEl.innerHTML = visible
    .map((item) => {
      const cat = CATEGORY_MAP[item.category] || CATEGORY_MAP.work;
      const prio = PRIORITY_LEVELS[item.priority] || PRIORITY_LEVELS.normal;
      const archiveKey = item._archiveKey || getInboxArchiveKey(item);
      const saved = isEmailArchived(archiveKey);
      return `
      <div class="card inbox-card ${item.unread ? 'unread' : ''} is-api-item" data-inbox-id="${escapeHtml(item.id)}">
        <div class="item-title-row">
          <span class="item-subject">${item.unread ? '<span class="unread-dot" aria-label="未读"></span>' : ''}${escapeHtml(item.subject)}</span>
          <span class="cat-badge" style="background:${cat.color}1f;color:${cat.color}">${cat.label}</span>
        </div>
        <div class="item-meta">
          <span>${escapeHtml(item.sender)}${item.accountLabel ? ` · <span class="account-tag">${escapeHtml(item.accountLabel)}</span>` : ''}</span>
          <span>${escapeHtml(item.date || '')}</span>
        </div>
        ${item.snippet ? `<p class="item-snippet">${escapeHtml(item.snippet)}</p>` : ''}
        <div class="item-footer">
          <span class="prio-badge" style="background:${prio.color}1f;color:${prio.color}">优先级: ${prio.label}</span>
          <div class="bar-actions">
            <button type="button" class="btn btn-xs btn-secondary open-api-btn" data-inbox-id="${escapeHtml(item.id)}">阅读总结</button>
            <button type="button" class="btn btn-xs ${saved ? 'btn-archived' : 'btn-outline'} save-inbox-btn" data-inbox-id="${escapeHtml(item.id)}" data-archived="${saved ? '1' : '0'}">${saved ? '已归档' : '存入归档'}</button>
          </div>
        </div>
      </div>`;
    })
    .join('');
}

function renderLoadMoreButton({ inSpecificGroup, groups, groupScopedCount, selectedIds, allItemsCount }) {
  const loadMoreBtn = $('btnLoadMoreInbox');
  if (!loadMoreBtn) return;

  const selectableCursors = filterSelectableCursors(
    state.inboxCursors,
    selectedIds,
    inSpecificGroup ? state.activeMailboxGroup : null
  );
  const hasMore = Object.keys(selectableCursors).length > 0;
  loadMoreBtn.classList.toggle('hidden', !hasMore);
  if (!hasMore) return;

  if (inSpecificGroup) {
    const activeGroupObj = groups.find((g) => g.id === state.activeMailboxGroup);
    const total = activeGroupObj?.totalCount || 0;
    loadMoreBtn.textContent =
      total > groupScopedCount
        ? `加载更多（已加载 ${groupScopedCount} / 共 ${total} 封）`
        : '加载更多';
    return;
  }

  loadMoreBtn.textContent =
    state.inboxTotalCount > allItemsCount
      ? `加载更多（已加载 ${allItemsCount} / 共 ${state.inboxTotalCount} 封）`
      : '加载更多';
}

function renderInboxResults() {
  const enabledAccounts = getEnabledMailAccounts();
  renderInboxSyncSelector(enabledAccounts);

  const allItems = state.inboxItems;
  const groupNavEl = $('inboxGroupNav');
  const statsEl = $('inboxStats');
  const filterEl = $('inboxCategoryFilter');
  const listEl = $('inboxList');
  const loadMoreBtn = $('btnLoadMoreInbox');

  document.querySelectorAll('#inboxViewModeBar .view-mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.inboxViewMode);
  });

  const { selectedIds, skippedIds } = getInboxSyncPartition(enabledAccounts);
  const skippedIdSet = new Set(skippedIds);
  const groups = buildMailboxGroups(allItems, enabledAccounts, state.inboxAccountSummaries);
  if (state.activeMailboxGroup && !groups.some((g) => g.id === state.activeMailboxGroup)) {
    state.activeMailboxGroup = null;
  }

  // View A: Mailbox Groups landing list
  if (state.inboxViewMode === 'groups' && !state.activeMailboxGroup) {
    groupNavEl?.classList.add('hidden');
    statsEl.classList.add('hidden');
    filterEl.classList.add('hidden');
    if (loadMoreBtn) loadMoreBtn.classList.add('hidden');
    renderMailboxGroupCards(groups, allItems, skippedIdSet);
    return;
  }

  // View B: Inside a specific mailbox group -> render back button + group switcher
  const inSpecificGroup = state.inboxViewMode === 'groups' && Boolean(state.activeMailboxGroup);
  if (groupNavEl) {
    if (inSpecificGroup) {
      groupNavEl.classList.remove('hidden');
      groupNavEl.innerHTML = [
        '<button type="button" class="btn btn-xs btn-outline" data-action="back-groups">返回分组</button>',
        ...groups.map(
          (g) =>
            `<button type="button" class="filter-pill ${state.activeMailboxGroup === g.id ? 'active' : ''}" data-group-id="${escapeHtml(g.id)}">${escapeHtml(g.title)} (${g.loadedCount})</button>`
        ),
      ].join('');
    } else {
      groupNavEl.classList.add('hidden');
    }
  }

  if (!allItems.length) {
    statsEl.classList.add('hidden');
    filterEl.classList.add('hidden');
    if (loadMoreBtn) loadMoreBtn.classList.add('hidden');
    listEl.innerHTML =
      '<div class="card muted-empty">请点击「拉取 API 收件箱」同步已接入邮箱的最新邮件（可在右上角设置中添加多个邮箱账号）。</div>';
    return;
  }

  const preFiltered = filterInboxItems(allItems, {
    viewMode: state.inboxViewMode,
    activeGroupId: state.activeMailboxGroup,
    statFilter: state.inboxStatFilter,
    categoryFilter: 'all',
  });

  const stats = computeInboxStats(preFiltered.groupScoped);
  statsEl.classList.remove('hidden');
  statsEl.innerHTML = `
    <button type="button" class="stat-chip ${state.inboxStatFilter === 'all' ? 'active' : ''}" data-stat="all">共 ${stats.total} 封</button>
    <button type="button" class="stat-chip ${state.inboxStatFilter === 'unread' ? 'active' : ''}" data-stat="unread">未读 ${stats.unread}</button>
    <button type="button" class="stat-chip stat-chip-urgent ${state.inboxStatFilter === 'urgent' ? 'active' : ''}" data-stat="urgent">重要/紧急 ${stats.urgent}</button>
    <button type="button" class="stat-chip ${state.inboxStatFilter === 'promo' ? 'active' : ''}" data-stat="promo">推广订阅 ${stats.promo}</button>
  `;

  const counts = {};
  for (const it of preFiltered.statScoped) {
    counts[it.category] = (counts[it.category] || 0) + 1;
  }
  if (state.inboxFilter !== 'all' && !counts[state.inboxFilter]) {
    state.inboxFilter = 'all';
  }

  filterEl.classList.remove('hidden');
  filterEl.innerHTML = [
    `<button class="filter-pill ${state.inboxFilter === 'all' ? 'active' : ''}" data-cat="all">全部 (${preFiltered.statScoped.length})</button>`,
    ...EMAIL_CATEGORIES.filter((c) => counts[c.id]).map(
      (c) =>
        `<button class="filter-pill ${state.inboxFilter === c.id ? 'active' : ''}" data-cat="${c.id}">${c.label} (${counts[c.id]})</button>`
    ),
  ].join('');

  const { visible } = filterInboxItems(allItems, {
    viewMode: state.inboxViewMode,
    activeGroupId: state.activeMailboxGroup,
    statFilter: state.inboxStatFilter,
    categoryFilter: state.inboxFilter,
  });

  renderInboxEmailCards(visible, inSpecificGroup);
  renderLoadMoreButton({
    inSpecificGroup,
    groups,
    groupScopedCount: preFiltered.groupScoped.length,
    selectedIds,
    allItemsCount: allItems.length,
  });
}

function formatRefreshTime(ts) {
  if (!ts) return '';
  try {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${hh}:${mm}`;
  } catch {
    return '';
  }
}

function renderAutoRefreshStatus() {
  const el = $('inboxAutoRefreshText');
  if (!el || !state.settings) return;
  if (state.settings.autoRefreshEnabled === false) {
    el.textContent = '自动拉取：已关闭';
    return;
  }
  const mins = normalizeRefreshIntervalMinutes(state.settings.autoRefreshMinutes);
  const last = formatRefreshTime(state.lastInboxRefreshAt);
  el.textContent = last ? `自动拉取：每 ${mins} 分钟 · 上次 ${last}` : `自动拉取：每 ${mins} 分钟`;
}

function triggerAutoRefresh() {
  if (!state.settings || state.settings.autoRefreshEnabled === false) return;
  if (state.isFetchingInbox) return;
  const { selectedAccounts } = getInboxSyncPartition();
  if (selectedAccounts.length === 0) return;
  if (Date.now() - state.lastInboxRefreshAt < 30000) return;
  scanInboxList({ silent: true });
}

function scheduleAutoRefresh() {
  clearInterval(state.autoRefreshTimer);
  state.autoRefreshTimer = null;

  const enabled = state.settings?.autoRefreshEnabled !== false;
  const mins = normalizeRefreshIntervalMinutes(state.settings?.autoRefreshMinutes);

  try {
    chrome.runtime
      ?.sendMessage?.({
        type: 'SYNC_AUTO_REFRESH_ALARM',
        payload: { autoRefreshEnabled: enabled, autoRefreshMinutes: mins },
      })
      ?.catch?.(() => {});
  } catch {
    // Ignore outside extension context
  }

  if (enabled) {
    state.autoRefreshTimer = setInterval(() => {
      triggerAutoRefresh();
    }, mins * 60 * 1000);
  }

  renderAutoRefreshStatus();
}

// --- IMAP certificate trust ------------------------------------------------
function openCertTrustDialog({ accountId = '', label = '', host = '', cert = {} } = {}) {
  const dialog = $('certTrustDialog');
  if (!dialog) return;
  state.pendingCertPrompt = { accountId, label, host, cert };

  const who = label || host || '该邮箱账号';
  $('certTrustIntro').textContent = `${who} 的 IMAP 服务器证书没有通过校验。请确认该证书是否确实属于你信任的邮箱服务商或你自建的服务器。`;

  const facts = $('certTrustFacts');
  facts.textContent = '';
  const rows = [
    ['服务器', cert.host || host],
    ['校验结果', cert.reason || '证书不受信任'],
    ['颁发给', cert.subject],
    ['颁发者', cert.issuer],
    ['有效期至', cert.validTo],
    ['指纹 SHA-256', cert.fingerprint256],
    ['底层错误码', cert.error],
  ].filter(([, value]) => value);

  for (const [term, value] of rows) {
    const dt = document.createElement('dt');
    dt.textContent = term;
    const dd = document.createElement('dd');
    dd.textContent = String(value);
    facts.append(dt, dd);
  }
  facts.classList.toggle('hidden', rows.length === 0);
  dialog.classList.remove('hidden');
}

function closeCertTrustDialog() {
  $('certTrustDialog')?.classList.add('hidden');
  state.pendingCertPrompt = null;
}

async function acceptCertTrust() {
  const pending = state.pendingCertPrompt;
  closeCertTrustDialog();
  if (!pending) return;

  const accounts = (state.settings?.mailAccounts || []).map((acc) => ({ ...acc }));
  const target = accounts.find((acc) => acc.id === pending.accountId);
  if (!target) {
    // The account was never saved (test-connection path): apply it to the open form instead.
    const checkbox = $('chkAllowInvalidCert');
    if (checkbox) checkbox.checked = true;
    showToast('已信任该证书，保存账号后生效');
    return;
  }

  target.allowInvalidCert = true;
  target.certTrustedAt = new Date().toISOString();
  target.certFingerprint256 = pending.cert?.fingerprint256 || '';
  state.settings = await saveSettings({ mailAccounts: accounts });
  state.draftAccounts = (state.settings.mailAccounts || []).map((acc) => ({ ...acc }));
  renderMailAccountsList();
  showToast('已信任该证书，正在重新拉取');
  scanInboxList({ silent: true });
}

async function scanInboxList(options = {}) {
  const silent = Boolean(options && options.silent === true);
  if (state.isFetchingInbox) return;

  const accounts = getEnabledMailAccounts();
  if (!accounts.length) {
    applyInboxSnapshot(createEmptyInboxSnapshot());
    state.activeMailboxGroup = null;
    await clearInboxCache().catch(() => {});
    renderInboxResults();
    if (!silent) {
      showToast('请先在设置中添加并启用至少一个邮箱账号');
      openSettingsDrawer();
    }
    return;
  }

  const { selectedAccounts, skippedAccounts, selectedIds } = getInboxSyncPartition(accounts);
  if (!selectedAccounts.length) {
    renderInboxResults();
    renderAutoRefreshStatus();
    if (!silent) {
      showToast('当前未勾选任何要拉取的邮箱 API，已使用上次缓存结果');
    }
    return;
  }

  state.isFetchingInbox = true;
  const btn = $('btnScanInbox');
  btn.disabled = true;
  btn.textContent = silent ? '自动拉取中...' : '拉取中...';

  try {
    const pageSize = Number(state.settings?.inboxPageSize) || 30;
    const res = await withSoftTimeout(
      fetchMultiAccountInbox(accounts, {
        accountIds: selectedIds,
        limitPerAccount: pageSize,
        bridgeUrl: state.settings.mailApiBridgeUrl,
      }),
      INBOX_SCAN_TIMEOUT_MS,
      `拉取超时（${INBOX_SCAN_TIMEOUT_MS / 1000} 秒）：已停止本次同步，请检查网络，或把「每次拉取」调小后重试`
    );

    const syncedAt = Date.now();
    const merged = mergeInboxSyncResult({
      previousSnapshot: getCurrentInboxSnapshot(),
      fetchedResult: res,
      selectedAccountIds: selectedIds,
      enabledAccounts: accounts,
      syncedAt,
      classifyItem: classifyAndStampInboxItem,
    });

    applyInboxSnapshot(merged);
    state.lastInboxRefreshAt = syncedAt;
    if (!silent) {
      state.inboxStatFilter = 'all';
      state.inboxFilter = 'all';
    }
    await persistCurrentInboxSnapshot();

    updateInboxProviderBadge(accounts, state.inboxAccountSummaries);
    renderInboxResults();
    renderAutoRefreshStatus();

    if (!silent) {
      const fetchedAccCount = (res.accountSummaries || []).length;
      if (res.errors.length && state.inboxItems.length) {
        showToast(`已同步 ${merged.freshCount} 封邮件；${res.errors[0].accountLabel} 失败: ${res.errors[0].message}`);
      } else if (res.errors.length) {
        showToast(`${res.errors[0].accountLabel}: ${res.errors[0].message}`);
      } else if (skippedAccounts.length > 0) {
        showToast(`已拉取 ${fetchedAccCount} 个邮箱（${merged.freshCount} 封），${skippedAccounts.length} 个未选邮箱使用上次缓存`);
      } else {
        showToast(`已从 ${fetchedAccCount} 个邮箱拉取 ${state.inboxItems.length} 封邮件`);
      }

      // An untrusted IMAP certificate needs a decision, not just a toast.
      const certError = (res.errors || []).find((item) => item.code === 'CERT_INVALID');
      if (certError) {
        openCertTrustDialog({
          accountId: certError.accountId,
          label: certError.accountLabel,
          host: certError.cert?.host || '',
          cert: certError.cert || {},
        });
      }
    }
  } catch (err) {
    const message = String(err?.message || '');
    if (!silent) {
      showToast(`获取列表失败：${message}`);
      // IMAP accounts need the optional local service; surface its setup card instead of
      // leaving the user staring at a toast with no obvious next step.
      if (/托管服务|尚未开启浏览器托管服务|native/i.test(message)) {
        openSettingsDrawer();
      }
    }
    if (err?.code === 'CERT_INVALID') {
      openCertTrustDialog({
        accountId: state.editingAccountId || '',
        label: $('inpMailEmail')?.value.trim() || '',
        host: err.cert?.host || '',
        cert: err.cert || {},
      });
    }
  } finally {
    state.isFetchingInbox = false;
    btn.disabled = false;
    btn.textContent = '拉取 API 收件箱';
  }
}

async function loadMoreApiInbox() {
  const accounts = getEnabledMailAccounts();
  const { selectedIds } = getInboxSyncPartition(accounts);
  const inSpecificGroup = state.inboxViewMode === 'groups' && Boolean(state.activeMailboxGroup);
  const cursorsToFetch = filterSelectableCursors(
    state.inboxCursors,
    selectedIds,
    inSpecificGroup ? state.activeMailboxGroup : null
  );

  const selectableAccountIds = Object.keys(cursorsToFetch);
  if (!selectableAccountIds.length) return;

  const btn = $('btnLoadMoreInbox');
  btn.disabled = true;
  btn.textContent = '加载中...';

  try {
    const pageSize = Number(state.settings?.inboxPageSize) || 30;
    const res = await withSoftTimeout(
      fetchMultiAccountInbox(accounts, {
        accountIds: selectableAccountIds,
        limitPerAccount: pageSize,
        cursorsByAccount: cursorsToFetch,
        bridgeUrl: state.settings.mailApiBridgeUrl,
      }),
      INBOX_SCAN_TIMEOUT_MS,
      `加载更多超时（${INBOX_SCAN_TIMEOUT_MS / 1000} 秒）：已停止本次请求，请稍后重试`
    );

    const { snapshot, addedCount } = mergeInboxPageResult({
      previousSnapshot: getCurrentInboxSnapshot(),
      pageResult: res,
      enabledAccounts: accounts,
      classifyItem: classifyAndStampInboxItem,
    });

    applyInboxSnapshot(snapshot);
    await persistCurrentInboxSnapshot();
    renderInboxResults();
    showToast(`已加载更多 ${addedCount} 封邮件`);
  } catch (err) {
    showToast(`加载更多失败：${err.message}`);
  } finally {
    btn.disabled = false;
    renderInboxResults();
  }
}

async function openApiInboxItem(item) {
  if (!item) return;
  const account =
    (state.settings?.mailAccounts || []).find((a) => a.id === item.accountId) ||
    state.settings;
  showToast('正在加载完整邮件内容...');
  try {
    const fullEmail = await fetchMailboxMessage(account, item.rawId || item.id, {
      folder: item.folder || 'INBOX',
    });
    fullEmail.accountId = item.accountId || '';
    fullEmail.accountLabel = item.accountLabel || fullEmail.providerName;
    switchTab('summary');
    await openEmailInPanel(fullEmail, { autoSummarize: true });
  } catch (err) {
    showToast(`加载邮件失败：${err.message}`);
  }
}

async function runAiBatchClassify() {
  if (!state.inboxItems.length) return;
  const btn = $('btnAiClassifyInbox');
  btn.disabled = true;
  btn.textContent = '分类中...';
  try {
    const updated = await batchClassifyInboxWithAI(state.inboxItems, state.settings);
    state.inboxItems = updated.map((it) => ({
      ...it,
      _archiveKey: it._archiveKey || getInboxArchiveKey(it),
    }));
    await persistCurrentInboxSnapshot();
    renderInboxResults();
    showToast(
      state.settings?.engine === 'api' ? '已完成 AI 批量智能归类' : '已用本地引擎重新归类（配置 AI API 可启用大模型）'
    );
  } finally {
    btn.disabled = false;
    btn.textContent = 'AI 批量归类';
  }
}

// --- Organizer: Archive & Aggregated Todos ---
function populateArchiveFilterOptions() {
  const sel = $('archiveCategoryFilter');
  sel.innerHTML = [
    '<option value="all">全部分类</option>',
    ...EMAIL_CATEGORIES.map((c) => `<option value="${c.id}">${c.label}</option>`),
  ].join('');
}

function updateSubtabCounts() {
  const archBtn = $('subtabBtnArchive');
  if (archBtn) archBtn.textContent = `整理归档库 (${state.archive.length})`;

  let pendingTodos = 0;
  for (const item of state.archive) {
    const todos = item.todos || item.summary?.todos || [];
    pendingTodos += todos.filter((t) => !t.done).length;
  }
  const todosBtn = $('subtabBtnTodos');
  if (todosBtn) todosBtn.textContent = `全部待办 (${pendingTodos})`;
}

function renderArchiveList() {
  const search = ($('archiveSearch').value || '').trim().toLowerCase();
  const catFilter = $('archiveCategoryFilter').value || 'all';
  const prioFilter = $('archivePriorityFilter').value || 'all';

  const filtered = state.archive.filter((item) => {
    if (catFilter !== 'all' && item.category !== catFilter) return false;
    if (prioFilter !== 'all' && item.priority !== prioFilter) return false;
    if (search) {
      const hay = `${item.subject} ${item.sender} ${item.summary?.tldr || ''} ${item.note || ''}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const listEl = $('archiveList');
  if (!filtered.length) {
    listEl.innerHTML = '<div class="card muted-empty">暂无符合条件的归档邮件。在「智能总结」或「收件箱」中点击归档即可保存。</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map((item) => {
      const cat = CATEGORY_MAP[item.category] || CATEGORY_MAP.work;
      const prio = PRIORITY_LEVELS[item.priority] || PRIORITY_LEVELS.normal;
      const tldr = item.summary?.keyPoints?.[0] || item.summary?.tldr || item.snippet || '';
      return `
      <div class="card archive-card" data-arch-id="${escapeHtml(item.id)}">
        <div class="item-title-row">
          <span class="item-subject">${escapeHtml(item.subject)}</span>
          <span class="cat-badge" style="background:${cat.color}1f;color:${cat.color}">${cat.label}</span>
        </div>
        <div class="item-meta">
          <span>${escapeHtml(item.sender)} · ${escapeHtml(item.providerName || 'API 邮箱')}</span>
          <span>${escapeHtml(item.date || item.archivedAt?.slice(0, 10) || '')}</span>
        </div>
        ${tldr ? `<p class="item-snippet">${escapeHtml(tldr)}</p>` : ''}
        <input type="text" class="input note-input archive-note-input" data-arch-id="${escapeHtml(item.id)}" value="${escapeHtml(item.note || '')}" placeholder="添加整理备注..." />
        <div class="item-footer">
          <span class="prio-badge" style="background:${prio.color}1f;color:${prio.color}">${prio.label}</span>
          <div class="bar-actions">
            <button type="button" class="btn btn-xs btn-danger arch-del-btn" data-arch-id="${escapeHtml(item.id)}">删除</button>
          </div>
        </div>
      </div>`;
    })
    .join('');
}

function renderAllTodos() {
  const rows = [];
  for (const item of state.archive) {
    const todos = item.todos || item.summary?.todos || [];
    todos.forEach((td, todoIdx) => {
      rows.push({
        emailId: item.id,
        subject: item.subject,
        todoIdx,
        todo: td,
      });
    });
  }

  const pendingCount = rows.filter((r) => !r.todo.done).length;
  $('allTodosStats').textContent = `${pendingCount} 项未完成 / 共 ${rows.length} 项`;

  const container = $('allTodosList');
  if (!rows.length) {
    container.innerHTML =
      '<div class="card muted-empty">暂无归档待办。归档带有待办事项的邮件后，会在此统一追踪进度。</div>';
    return;
  }

  rows.sort((a, b) => Number(a.todo.done) - Number(b.todo.done));

  container.innerHTML = rows
    .map(
      (r) => `
    <label class="card todo-item ${r.todo.done ? 'done' : ''}">
      <input type="checkbox" class="agg-todo-chk" data-email-id="${escapeHtml(r.emailId)}" data-todo-idx="${r.todoIdx}" ${r.todo.done ? 'checked' : ''} />
      <div class="todo-content">
        <div class="todo-text">${escapeHtml(r.todo.text)}</div>
        <div class="muted-hint">
          来自: ${escapeHtml(r.subject)}
          ${r.todo.deadline ? `<span class="todo-deadline">截止: ${escapeHtml(r.todo.deadline)}</span>` : ''}
        </div>
      </div>
    </label>`
    )
    .join('');
}

async function refreshArchiveState() {
  state.archive = await getArchive();
  updateSubtabCounts();
  renderArchiveList();
  renderAllTodos();
  renderArchiveButtonsState();
  if (state.inboxItems.length) {
    renderInboxResults();
  }
}

function renderOAuthDiagnostic() {
  const el = $('oauthDiagnostic');
  const btn = $('btnCopyOAuthDiagnostic');
  if (!el) return;
  const entries = getLastTokenDiagnostics() || [];
  if (!entries.length) {
    el.textContent = '';
    el.classList.add('hidden');
    btn?.classList.add('hidden');
    return;
  }
  const text = entries
    .map(
      (entry) =>
        `${entry.transport === 'native' ? '本地服务' : '浏览器'}：${entry.code}${
          entry.description && entry.description !== entry.code ? ` / ${entry.description}` : ''
        }`
    )
    .join(' ｜ ');
  el.textContent = `最近一次兑换：${text}`;
  el.classList.remove('hidden');
  btn?.classList.remove('hidden');
}

// --- Settings Drawer: OAuth one-click authorization ---
function currentOAuthRecord() {
  if (state.pendingOauthRecord) return state.pendingOauthRecord;
  const id = state.editingAccountId;
  return (id && state.oauthTokens?.[id]) || null;
}

function formatTokenExpiry(record) {
  const ts = Number(record?.expiresAt) || 0;
  if (!ts) return '';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return ts <= Date.now()
    ? `Token 已于 ${hh}:${mm} 过期，下次请求将自动续期`
    : `有效期至 ${hh}:${mm}`;
}

async function loadOAuthTokens() {
  try {
    state.oauthTokens = await getOAuthTokens();
  } catch {
    state.oauthTokens = {};
  }
  renderMailAccountsList();
}

function getOAuthProviderForPreset(preset) {
  if (preset?.protocol === 'graph') return 'microsoft';
  if (preset?.protocol === 'gmail') return 'google';
  return '';
}

const OAUTH_PROVIDER_META = {
  microsoft: {
    title: 'Outlook 一键授权应用配置',
    redirectLabel: '重定向 URI，需登记在 Azure 应用的「移动和桌面应用程序」平台，含末尾的 /',
    cardHint: '通过 Microsoft 官方登录页完成授权，Token 仅保存在本机浏览器，过期自动续期。',
    steps: [
      '先在项目根目录双击「一键开启浏览器托管服务.bat」绑定一次：Token 兑换由本地服务执行，否则微软会以 AADSTS90023 拒绝浏览器直连兑换。',
      'Azure 门户 → 应用注册 → 新注册，「支持的账户类型」选「任何 Entra ID 租户 + 个人 Microsoft 账户」。',
      '进入该应用 → 身份验证 → 添加平台 → 选「移动和桌面应用程序」。',
      '点上方「复制重定向 URI」，粘贴到该平台的「重定向 URI」。',
      '同一页把「允许公共客户端流」设为「是」。',
      '把应用概览页的「应用程序(客户端) ID」填到上方，点底部「保存设置」。',
      '回账号编辑器点「一键获取 Access Token」完成授权。',
    ],
    pitfalls: [
      '账户类型选成「仅个人账户」时，/common/ 端点会报 userAudience 错误。',
      '平台选成「单页应用程序」时，个人账号的授权页会报 redirect_uri 无效。',
      '复制扩展、换加载目录或重载后扩展 ID 会变，重定向 URI 必须重新登记。',
    ],
  },
  google: {
    title: 'Gmail 一键授权应用配置',
    redirectLabel: '重定向 URI，需登记在「已获授权的重定向 URI」，不要填 JavaScript 来源，含末尾的 /',
    cardHint: '通过 Google 官方登录页完成授权，Token 仅保存在本机浏览器，过期自动续期。',
    steps: [
      '先启用 Gmail API：API 和服务 → 库 → 搜 Gmail API → 启用。否则授权成功后拉取会报 “Gmail API has not been used”。',
      'OAuth 权限请求页面：用户类型选「外部」，并把要授权的 Gmail 地址加进「测试用户」。',
      '凭据 → 创建凭据 → OAuth 客户端 ID → 应用类型选「Web 应用」。',
      '点上方「复制重定向 URI」，粘贴到「已获授权的重定向 URI」。',
      '创建后复制「客户端 ID」与「客户端密钥」，填到上方并点底部「保存设置」。',
      '回账号编辑器点「一键获取 Access Token」；出现「应用未验证」时点「高级 → 继续前往」。',
    ],
    pitfalls: [
      '粘到「已获授权的 JavaScript 来源」会必然报 redirect_uri_mismatch，那个字段本流程用不到。',
      '手打或框选复制极易错一两个字母（例如把 pjg 抄成 jpg），一律用「复制重定向 URI」按钮。',
      '未加入测试用户时，授权页会直接 403 access_denied。',
      'Gmail API 刚启用需要 2–5 分钟传播，期间拉取仍会提示未启用。',
    ],
  },
};

function renderOAuthHelpList(el, items = []) {
  if (!el) return;
  el.textContent = '';
  for (const item of items) {
    const li = document.createElement('li');
    li.textContent = item;
    el.appendChild(li);
  }
  el.classList.toggle('hidden', items.length === 0);
}

function renderOAuthStatus() {
  renderOAuthDiagnostic();
  const providerId = $('selMailApiProvider')?.value || 'imap_qq';
  const preset = getMailApiPreset(providerId);
  const oauthProvider = getOAuthProviderForPreset(preset);
  const meta = oauthProvider ? OAUTH_PROVIDER_META[oauthProvider] : null;

  renderOAuthTransport();

  // The app-registration config is setup guidance for the account being edited, so it only
  // stays visible while the account editor is open; saving/cancelling collapses it.
  const editorOpen = !$('mailAccountForm')?.classList.contains('hidden');
  $('oauthAppConfig')?.classList.toggle('hidden', !oauthProvider || !editorOpen);
  $('outlookOauthFields')?.classList.toggle('hidden', oauthProvider !== 'microsoft');
  $('gmailOauthFields')?.classList.toggle('hidden', oauthProvider !== 'google');

  if (meta) {
    const titleEl = $('oauthAppConfigTitle');
    if (titleEl) titleEl.textContent = meta.title;
    const redirectLabel = $('oauthRedirectLabel');
    if (redirectLabel) redirectLabel.textContent = meta.redirectLabel;
    renderOAuthHelpList($('oauthAppSteps'), meta.steps);
    renderOAuthHelpList($('oauthAppPitfalls'), meta.pitfalls);
    const cardHintEl = $('oauthCardHint');
    if (cardHintEl) cardHintEl.textContent = meta.cardHint;
    const consoleMeta = OAUTH_CONSOLE_LINKS[oauthProvider];
    const consoleBtn = $('btnOpenOAuthConsole');
    if (consoleBtn && consoleMeta) consoleBtn.textContent = consoleMeta.label;
  }

  const redirectEl = $('redirectUriText');
  if (redirectEl) {
    redirectEl.textContent = getExtensionRedirectUrl() || '仅在扩展页面内可用';
  }

  const record = currentOAuthRecord();
  const signInBtn = $('btnOauthSignIn');
  const refreshBtn = $('btnOauthRefresh');
  const signOutBtn = $('btnOauthSignOut');
  const statusEl = $('oauthAccountStatus');

  if (signInBtn) {
    signInBtn.disabled = !oauthProvider;
    signInBtn.textContent = record ? '重新授权 / 切换账号' : '一键获取 Access Token';
  }
  if (refreshBtn) refreshBtn.disabled = !oauthProvider || !record?.refreshToken;
  if (signOutBtn) signOutBtn.disabled = !record;
  if (!statusEl) return;

  if (!oauthProvider) {
    statusEl.textContent = 'IMAP 账号使用授权码，无需 OAuth Token';
    statusEl.style.color = 'var(--text-muted)';
    return;
  }
  if (!record) {
    statusEl.textContent =
      oauthProvider === 'google' ? '尚未授权：点击上方按钮登录 Google 账号' : '尚未授权';
    statusEl.style.color = 'var(--text-muted)';
    return;
  }
  const who =
    record.accountEmail ||
    record.accountName ||
    (oauthProvider === 'google' ? 'Google 账号' : 'Microsoft 账号');
  const channel =
    record.transport === 'native'
      ? ' · 本地服务兑换'
      : record.transport === 'browser'
        ? ' · 浏览器兑换'
        : '';
  statusEl.textContent = `已授权 ${who} · ${formatTokenExpiry(record)}${channel}`;
  statusEl.style.color = 'var(--success)';
}

async function applyOAuthRecord(record) {
  if (!record) return;
  const emailInput = $('inpMailEmail');
  if (emailInput && !emailInput.value.trim() && record.accountEmail) {
    emailInput.value = record.accountEmail;
  }
  if (!record.accountEmail && emailInput?.value.trim()) {
    record.accountEmail = emailInput.value.trim();
  }

  const accId = state.editingAccountId;
  const existing = accId ? state.draftAccounts.find((a) => a.id === accId) : null;
  if (existing) {
    await saveOAuthToken(accId, record);
    state.oauthTokens = { ...state.oauthTokens, [accId]: record };
    state.pendingOauthRecord = null;
    if (!existing.email && record.accountEmail) existing.email = record.accountEmail;
    if (!existing.label) {
      existing.label = record.accountName || record.accountEmail || existing.label;
    }
    renderMailAccountsList();
  } else {
    // A brand-new account has no id yet: hold the record until the account is saved.
    state.pendingOauthRecord = record;
  }
  renderOAuthStatus();
}

// --- Settings Drawer: Multi-Account & Bridge Status ---
function syncMailApiFieldVisibility(providerId) {
  const preset = getMailApiPreset(providerId);
  const isOauth = preset.protocol === 'gmail' || preset.protocol === 'graph';
  $('imapConfigGroup').classList.toggle('hidden', isOauth);
  $('oauthConfigGroup').classList.toggle('hidden', !isOauth);
  $('mailApiHint').textContent = preset.hint || '';

  const linksEl = $('mailApiQuickLinks');
  if (linksEl) {
    const links = preset.links || [];
    linksEl.innerHTML = links
      .map(
        (lk) =>
          `<button type="button" class="btn btn-xs btn-outline mail-api-link-btn" data-url="${escapeHtml(lk.url)}">${escapeHtml(lk.label)}</button>`
      )
      .join('');
    linksEl.classList.toggle('hidden', links.length === 0);
  }

  renderOAuthStatus();
  renderBridgeCardVisibility({ refresh: true });
}

async function refreshBridgeHealthUI() {
  const dot = $('bridgeStatusDot');
  const text = $('bridgeHealthText');
  const extIdEl = $('extensionIdText');
  if (extIdEl && typeof chrome !== 'undefined' && chrome.runtime?.id) {
    extIdEl.textContent = `扩展 ID: ${chrome.runtime.id}`;
  }
  if (!dot || !text) return;
  // One probe at a time: overlapping checks make the label flicker between "检测中" and the
  // result when the card is shown/hidden quickly.
  if (state.bridgeHealthChecking) return;
  state.bridgeHealthChecking = true;

  text.textContent = '本地 IMAP 托管服务：检测中...';
  try {
    const res = await checkBridgeHealth(
      $('inpBridgeUrl')?.value.trim() || state.settings?.mailApiBridgeUrl || 'http://127.0.0.1:19527'
    );
    dot.classList.toggle('ok', res.running);
    dot.classList.toggle('off', !res.running);
    if (res.running && res.mode === 'native') {
      text.textContent = '本地 IMAP 托管服务：已连接 · 随浏览器自动启停';
    } else if (res.running) {
      text.textContent = '本地 IMAP 服务：HTTP 模式运行中';
    } else {
      text.textContent = '本地 IMAP 托管服务：未连接';
    }

    state.nativeHostReady = res.running && res.mode === 'native';
    renderOAuthTransport();
  } finally {
    state.bridgeHealthChecking = false;
  }
}

function isImapPreset(preset) {
  return preset?.protocol === 'imap';
}

function hasImapAccount(accounts = state.draftAccounts) {
  return (accounts || []).some((acc) => isImapPreset(getMailApiPreset(acc?.provider)));
}

/**
 * The local hosting service is only needed for QQ/163/126/企业邮 (IMAP). Gmail and Outlook talk
 * to REST APIs directly, so this card is hidden for them instead of nagging about an unused
 * component. It appears as soon as an IMAP account exists or an IMAP type is selected.
 */
function renderBridgeCardVisibility({ refresh = false } = {}) {
  const card = $('bridgeStatusCard');
  if (!card) return;
  const editorOpen = !$('mailAccountForm')?.classList.contains('hidden');
  const editorIsImap = isImapPreset(getMailApiPreset($('selMailApiProvider')?.value || 'imap_qq'));
  const show = (editorOpen && editorIsImap) || hasImapAccount();
  card.classList.toggle('hidden', !show);
  if (show && refresh) refreshBridgeHealthUI();
}

/**
 * Token transport hint. Google needs no local service at all; Microsoft only needs it when the
 * Azure app is registered as "移动和桌面应用程序" instead of "单页应用程序".
 */
function renderOAuthTransport() {
  const el = $('oauthTransportText');
  if (!el) return;
  const oauthProvider = getOAuthProviderForPreset(
    getMailApiPreset($('selMailApiProvider')?.value || 'imap_qq')
  );

  if (!oauthProvider) {
    el.textContent = '';
    el.classList.add('hidden');
    return;
  }
  el.classList.remove('hidden');

  if (state.nativeHostReady === true) {
    el.textContent = '令牌兑换通道：本地托管服务已连接，Token 由本地兑换';
    el.style.color = 'var(--success)';
    return;
  }
  if (oauthProvider === 'google') {
    el.textContent = '令牌兑换通道：浏览器内直接兑换，无需本地服务';
    el.style.color = 'var(--success)';
    return;
  }
  el.textContent =
    '令牌兑换通道：浏览器内兑换；若 Azure 平台为「移动和桌面应用程序」，需先启用本地托管服务，否则会报 AADSTS90023';
  el.style.color = 'var(--text-muted)';
}

function renderMailAccountsList() {
  const listEl = $('mailAccountList');
  const accounts = state.draftAccounts || [];
  renderBridgeCardVisibility();
  if (!accounts.length) {
    listEl.innerHTML =
      '<div class="card muted-empty">尚未添加邮箱账号。请在下方填写邮箱信息并保存，支持同时添加 QQ、163、Outlook、Gmail。</div>';
    return;
  }

  listEl.innerHTML = accounts
    .map((acc) => {
      const preset = getMailApiPreset(acc.provider);
      const title = acc.label || acc.email || preset.name;
      const oauthRecord = state.oauthTokens?.[acc.id];
      const authMeta = oauthRecord
        ? `已授权 ${oauthRecord.accountEmail || oauthRecord.accountName || 'OAuth 账号'}`
        : acc.accessToken
          ? '手动 Token 已配置'
          : '未授权，需点击一键获取 Token';
      const meta =
        preset.protocol === 'imap'
          ? `${preset.name} · ${acc.email || '未填账号'} (${acc.imapHost || preset.host})${
              acc.allowInvalidCert ? ' · 已信任无效证书' : ''
            }`
          : `${preset.name} · ${authMeta}`;
      return `
      <div class="account-card" data-acc-id="${escapeHtml(acc.id)}">
        <div class="account-head">
          <label class="account-toggle">
            <input type="checkbox" class="acc-enable-chk" data-acc-id="${escapeHtml(acc.id)}" ${acc.enabled !== false ? 'checked' : ''} />
            <span>${escapeHtml(title)}</span>
          </label>
          <div class="account-actions">
            <button type="button" class="btn btn-xs btn-outline acc-edit-btn" data-acc-id="${escapeHtml(acc.id)}">编辑</button>
            <button type="button" class="btn btn-xs btn-danger acc-del-btn" data-acc-id="${escapeHtml(acc.id)}">删除</button>
          </div>
        </div>
        <div class="account-meta">${escapeHtml(meta)}</div>
      </div>`;
    })
    .join('');
}

function openAccountEditor(account = null) {
  state.editingAccountId = account ? account.id : null;
  state.pendingOauthRecord = null;
  const providerId = account?.provider || 'imap_qq';
  const preset = getMailApiPreset(providerId);

  $('inpAccountLabel').value = account?.label || '';
  $('selMailApiProvider').value = providerId;
  $('inpImapHost').value = account?.imapHost ?? preset.host ?? '';
  $('inpImapPort').value = account?.imapPort || preset.port || 993;
  $('inpMailEmail').value = account?.email || '';
  $('inpMailPassword').value = account?.password || '';
  $('inpBridgeUrl').value = account?.bridgeUrl || state.settings?.mailApiBridgeUrl || 'http://127.0.0.1:19527';
  $('inpMailAccessToken').value = account?.accessToken || '';
  $('chkAllowInvalidCert').checked = account?.allowInvalidCert === true;
  $('testMailApiStatus').textContent = '';

  // Unhide the form first: the OAuth config block only shows while the editor is open.
  $('mailAccountForm').classList.remove('hidden');
  syncMailApiFieldVisibility(providerId);
}

function closeAccountEditor() {
  state.editingAccountId = null;
  state.pendingOauthRecord = null;
  $('mailAccountForm').classList.add('hidden');
  $('testMailApiStatus').textContent = '';
  renderOAuthStatus();
  renderBridgeCardVisibility();
}

function readAccountFormValues() {
  const providerId = $('selMailApiProvider').value;
  const preset = getMailApiPreset(providerId);
  return {
    id: state.editingAccountId || `acc_${Date.now().toString(36)}`,
    label: $('inpAccountLabel').value.trim(),
    provider: providerId,
    imapHost: $('inpImapHost').value.trim() || preset.host || '',
    imapPort: Number($('inpImapPort').value) || preset.port || 993,
    email: $('inpMailEmail').value.trim(),
    password: $('inpMailPassword').value,
    bridgeUrl: $('inpBridgeUrl').value.trim() || 'http://127.0.0.1:19527',
    accessToken: $('inpMailAccessToken').value.trim(),
    allowInvalidCert: $('chkAllowInvalidCert').checked,
    enabled: true,
  };
}

async function saveAccountFormToDraft({ silent = false } = {}) {
  const form = $('mailAccountForm');
  if (!form || form.classList.contains('hidden')) return false;
  const entry = readAccountFormValues();
  const preset = getMailApiPreset(entry.provider);
  const isOauth = preset.protocol === 'gmail' || preset.protocol === 'graph';
  const oauthRecord = state.pendingOauthRecord || state.oauthTokens?.[entry.id] || null;

  if (isOauth && !entry.accessToken && !oauthRecord) {
    if (!silent) showToast('请先点击「一键获取 Access Token」完成授权，或手动粘贴 Token');
    return false;
  }
  if (!isOauth && (!entry.email || !entry.password || !entry.imapHost)) {
    if (!silent) showToast('请填写完整的 IMAP 服务器、邮箱账号与授权码');
    return false;
  }

  const idx = state.draftAccounts.findIndex((a) => a.id === entry.id);
  if (idx >= 0) {
    entry.enabled = state.draftAccounts[idx].enabled !== false;
    state.draftAccounts[idx] = entry;
  } else {
    state.draftAccounts.push(entry);
  }

  // Bind a one-click authorization that was obtained before the account had an id.
  if (state.pendingOauthRecord) {
    await saveOAuthToken(entry.id, state.pendingOauthRecord);
    state.oauthTokens = { ...state.oauthTokens, [entry.id]: state.pendingOauthRecord };
    state.pendingOauthRecord = null;
  }

  renderMailAccountsList();
  closeAccountEditor();
  return true;
}

function openSettingsDrawer() {
  const s = state.settings;
  state.draftAccounts = (s.mailAccounts || []).map((a) => ({ ...a }));

  renderMailAccountsList();
  if (state.draftAccounts.length === 0) {
    // Opening the editor already re-evaluates the bridge card (and probes once).
    openAccountEditor(null);
  } else {
    closeAccountEditor();
    renderBridgeCardVisibility({ refresh: true });
  }

  document.querySelectorAll('input[name="engine"]').forEach((r) => {
    r.checked = r.value === (s.engine || 'local');
  });
  $('selPreset').value = s.preset || 'deepseek';
  $('inpBaseUrl').value = s.apiBaseUrl || '';
  $('inpApiKey').value = s.apiKey || '';
  $('inpModel').value = s.model || '';
  $('selLanguage').value = s.language || 'zh-CN';
  $('inpOutlookClientId').value = s.outlookClientId || '';
  $('selOutlookTenant').value = s.outlookTenant || 'common';
  $('inpGmailClientId').value = s.gmailClientId || '';
  $('inpGmailClientSecret').value = s.gmailClientSecret || '';
  const refreshEnabled = s.autoRefreshEnabled !== false;
  $('chkAutoRefresh').checked = refreshEnabled;
  $('inpAutoRefreshMinutes').value = String(normalizeRefreshIntervalMinutes(s.autoRefreshMinutes));
  $('autoRefreshIntervalGroup').classList.toggle('hidden', !refreshEnabled);
  $('apiConfigFields').classList.toggle('hidden', s.engine !== 'api');
  $('testApiStatus').textContent = '';
  renderOAuthStatus();
  $('settingsDrawer').classList.remove('hidden');
}

function closeSettingsDrawer() {
  $('settingsDrawer').classList.add('hidden');
}

function populatePresets() {
  $('selPreset').innerHTML = AI_PRESETS.map(
    (p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`
  ).join('');

  $('selMailApiProvider').innerHTML = MAIL_API_PROVIDERS.map(
    (p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`
  ).join('');

  $('selOutlookTenant').innerHTML = OUTLOOK_TENANTS.map(
    (t) => `<option value="${t.id}">${escapeHtml(t.label)}</option>`
  ).join('');
}

function bindNavigationAndHeaderEvents() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.querySelectorAll('.subtab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchSubtab(btn.dataset.subtab));
  });

  $('btnRefreshEmail').addEventListener('click', () => {
    switchTab('organizer');
    switchSubtab('inbox');
    scanInboxList();
  });
  $('btnGoInboxScan').addEventListener('click', () => {
    switchTab('organizer');
    switchSubtab('inbox');
    scanInboxList();
  });
  $('btnQuickApiMode').addEventListener('click', openSettingsDrawer);

  $('btnToggleTheme').addEventListener('click', async () => {
    const current = document.documentElement.getAttribute('data-theme');
    const next = current === 'dark' ? 'light' : 'dark';
    state.settings = await saveSettings({ theme: next });
    applyAppTheme(next);
  });

  $('btnOpenSettings').addEventListener('click', openSettingsDrawer);
  $('btnCloseSettings').addEventListener('click', closeSettingsDrawer);
  $('drawerBackdrop').addEventListener('click', closeSettingsDrawer);
}

function bindSummaryEvents() {
  $('summaryModePills').addEventListener('click', (e) => {
    const pill = e.target.closest('.pill');
    if (!pill) return;
    state.summaryMode = pill.dataset.mode;
    document.querySelectorAll('#summaryModePills .pill').forEach((p) => {
      p.classList.toggle('active', p === pill);
    });
    if (state.email) generateSummary();
  });

  $('btnSummarize').addEventListener('click', generateSummary);

  $('btnArchiveEmail').addEventListener('click', async () => {
    if (!state.email) return;
    if (isEmailArchived(state.email.emailKey)) {
      switchTab('organizer');
      switchSubtab('archive');
      return;
    }
    try {
      const summary = state.summary || analyzeEmailLocally(state.email);
      await saveEmailToArchive({
        ...state.email,
        summary,
        category: summary.category,
        priority: summary.priority,
        todos: summary.todos,
      });
      await refreshArchiveState();
      showToast('已整理保存到归档库');
    } catch (err) {
      showToast(`归档失败：${err.message}`);
    }
  });

  $('btnServerArchive').addEventListener('click', async () => {
    if (!state.email || state.email.source !== 'api') return;
    const account =
      (state.settings?.mailAccounts || []).find((a) => a.id === state.email.accountId) ||
      state.settings;
    const btn = $('btnServerArchive');
    btn.disabled = true;
    btn.textContent = '归档中...';
    try {
      await archiveMailboxMessage(account, state.email.uid || state.email.id, {
        folder: state.email.folder || 'INBOX',
      });
      state.inboxItems = state.inboxItems.filter(
        (it) => it.id !== state.email.id && it.rawId !== state.email.id
      );
      await persistCurrentInboxSnapshot();
      renderInboxResults();
      showToast('已在邮箱服务器上归档此邮件');
    } catch (err) {
      showToast(`服务器归档失败：${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '邮箱归档';
    }
  });

  $('btnCopySummary').addEventListener('click', () => {
    if (!state.email || !state.summary) return;
    const text = [
      `【${state.email.subject || '邮件总结'}】`,
      '核心要点：',
      ...(state.summary.keyPoints || []).map((p) => `- ${p}`),
      ...(state.summary.todos?.length
        ? ['', '待办事项：', ...state.summary.todos.map((t) => `- [ ] ${t.text}${t.deadline ? ` (截止: ${t.deadline})` : ''}`)]
        : []),
    ].join('\n');
    copyToClipboard(text, '已复制总结内容');
  });

  $('summaryResult').addEventListener('change', async (e) => {
    const chk = e.target.closest('.summary-todo-chk');
    if (!chk || !state.summary) return;
    const idx = Number(chk.dataset.idx);
    if (state.summary.todos?.[idx]) {
      state.summary.todos[idx].done = chk.checked;
      chk.closest('.todo-item')?.classList.toggle('done', chk.checked);
      if (state.email?.emailKey) {
        await setSummaryCache(state.email.emailKey, state.summary);
      }
    }
  });

  $('quickAskRow').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip-btn');
    if (!chip) return;
    handleAskQuestion(chip.dataset.q);
  });

  $('qaForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('qaInput');
    const q = input.value;
    if (!q.trim()) return;
    input.value = '';
    handleAskQuestion(q);
  });

  $('btnClearQa').addEventListener('click', () => {
    state.qaHistory = [];
    renderQaHistory();
  });
}

function bindReaderEvents() {
  $('btnFontDec').addEventListener('click', async () => {
    const next = Math.max(12, (state.settings.readerFontSize || 15) - 1);
    state.settings = await saveSettings({ readerFontSize: next });
    renderReader();
  });

  $('btnFontInc').addEventListener('click', async () => {
    const next = Math.min(22, (state.settings.readerFontSize || 15) + 1);
    state.settings = await saveSettings({ readerFontSize: next });
    renderReader();
  });

  document.querySelectorAll('.theme-dot').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.settings = await saveSettings({ readerTheme: btn.dataset.rtheme });
      renderReader();
    });
  });

  $('chkStripQuotes').addEventListener('change', async (e) => {
    state.settings = await saveSettings({ stripQuotes: e.target.checked });
    renderReader();
  });

  $('chkShowImages').addEventListener('change', async (e) => {
    state.settings = await saveSettings({ showImages: e.target.checked });
    renderReader();
  });

  $('chkHighlight').addEventListener('change', async (e) => {
    state.settings = await saveSettings({ highlightEntities: e.target.checked });
    renderReader();
  });

  $('readerBody').addEventListener('click', (e) => {
    const link = e.target.closest('a.reader-link[href]');
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      openExternalUrl(href);
    }
  });

  $('readerBody').addEventListener(
    'error',
    (e) => {
      const img = e.target;
      if (!img || img.tagName !== 'IMG' || !img.classList.contains('reader-img')) return;
      const alt = (img.getAttribute('alt') || '').trim();
      if (alt && alt !== '内嵌图片' && alt !== '邮件图片') {
        const span = document.createElement('span');
        span.className = 'reader-img-fallback';
        span.textContent = `[图片无法显示: ${alt}]`;
        img.replaceWith(span);
      } else {
        img.remove();
      }
    },
    true
  );

  $('btnCopyReader').addEventListener('click', () => {
    if (!state.email) return;
    const cleaned = cleanEmailText(state.email.bodyText, {
      stripQuotes: state.settings.stripQuotes !== false,
    });
    copyToClipboard(`${state.email.subject}\n\n${cleaned}`, '已复制纯净正文');
  });

  $('btnTranslateReader').addEventListener('click', async () => {
    if (!state.email) return;
    if (state.settings?.engine !== 'api' || !state.settings?.apiBaseUrl) {
      showToast('全文翻译需要配置大模型 API（请点击右上角设置按钮）');
      openSettingsDrawer();
      return;
    }
    const box = $('readerTranslationBox');
    const body = $('readerTranslationBody');
    box.classList.remove('hidden');
    body.textContent = '正在翻译...';
    try {
      const cleaned = cleanEmailText(state.email.bodyText, {
        stripQuotes: state.settings.stripQuotes !== false,
      });
      const res = await translateEmailText(cleaned, state.settings.language, state.settings, {
        onDelta: (_d, full) => {
          body.textContent = full;
        },
      });
      body.textContent = res;
    } catch (err) {
      body.textContent = `翻译失败：${err.message}`;
    }
  });

  $('btnCloseTranslation').addEventListener('click', () => {
    $('readerTranslationBox').classList.add('hidden');
  });
}

function bindInboxEvents() {
  $('btnScanInbox').addEventListener('click', scanInboxList);
  $('btnLoadMoreInbox').addEventListener('click', loadMoreApiInbox);
  $('selInboxPageSize').addEventListener('change', async (e) => {
    const size = Number(e.target.value) || 30;
    state.settings = await saveSettings({ inboxPageSize: size });
    scanInboxList();
  });
  $('btnAiClassifyInbox').addEventListener('click', runAiBatchClassify);

  $('inboxViewModeBar').addEventListener('click', (e) => {
    const btn = e.target.closest('.view-mode-btn');
    if (!btn) return;
    const nextView = btn.dataset.view === 'groups' ? 'groups' : 'overview';
    state.inboxViewMode = nextView;
    if (nextView === 'groups') {
      state.activeMailboxGroup = null;
    }
    state.inboxStatFilter = 'all';
    state.inboxFilter = 'all';
    renderInboxResults();
  });

  $('inboxSyncAccountsBar').addEventListener('click', async (e) => {
    const enabledAccounts = getEnabledMailAccounts();
    if (!enabledAccounts.length) return;

    const actionBtn = e.target.closest('[data-sync-action]');
    if (actionBtn) {
      const action = actionBtn.dataset.syncAction;
      const nextExcluded =
        action === 'clear-all' ? enabledAccounts.map((acc) => String(acc.id)) : [];
      state.settings = await saveSettings({ excludedSyncAccountIds: nextExcluded });
      renderInboxResults();
      showToast(
        action === 'clear-all'
          ? '已取消全部勾选，拉取时将保留上次缓存'
          : '已全选所有已启用邮箱 API'
      );
      return;
    }

    const chip = e.target.closest('.sync-account-chip[data-sync-acc-id]');
    if (!chip) return;
    const accId = String(chip.dataset.syncAccId || '');
    if (!accId) return;

    const { excludedIds } = getInboxSyncPartition(enabledAccounts);
    const nextSet = new Set(excludedIds);
    if (nextSet.has(accId)) {
      nextSet.delete(accId);
    } else {
      nextSet.add(accId);
    }
    const normalized = normalizeExcludedSyncAccountIds(Array.from(nextSet), enabledAccounts);
    state.settings = await saveSettings({ excludedSyncAccountIds: normalized });
    renderInboxResults();
  });

  $('inboxGroupNav').addEventListener('click', (e) => {
    const backBtn = e.target.closest('[data-action="back-groups"]');
    if (backBtn) {
      state.activeMailboxGroup = null;
      state.inboxStatFilter = 'all';
      state.inboxFilter = 'all';
      renderInboxResults();
      return;
    }

    const groupPill = e.target.closest('.filter-pill[data-group-id]');
    if (!groupPill) return;
    state.activeMailboxGroup = groupPill.dataset.groupId;
    state.inboxStatFilter = 'all';
    state.inboxFilter = 'all';
    renderInboxResults();
  });

  $('inboxStats').addEventListener('click', (e) => {
    const chip = e.target.closest('.stat-chip[data-stat]');
    if (!chip) return;
    const stat = chip.dataset.stat || 'all';
    if (stat === 'all') {
      state.inboxStatFilter = 'all';
    } else {
      state.inboxStatFilter = state.inboxStatFilter === stat ? 'all' : stat;
    }
    state.inboxFilter = 'all';
    renderInboxResults();
  });

  $('inboxCategoryFilter').addEventListener('click', (e) => {
    const pill = e.target.closest('.filter-pill');
    if (!pill) return;
    state.inboxFilter = pill.dataset.cat;
    renderInboxResults();
  });

  $('inboxList').addEventListener('click', async (e) => {
    const groupUrgentBtn = e.target.closest('.group-urgent-btn[data-group-id]');
    if (groupUrgentBtn) {
      e.stopPropagation();
      state.inboxViewMode = 'groups';
      state.activeMailboxGroup = groupUrgentBtn.dataset.groupId;
      state.inboxStatFilter = 'urgent';
      state.inboxFilter = 'all';
      renderInboxResults();
      return;
    }

    const groupCard = e.target.closest('.mailbox-group-card[data-group-id]');
    if (groupCard) {
      state.inboxViewMode = 'groups';
      state.activeMailboxGroup = groupCard.dataset.groupId;
      state.inboxStatFilter = 'all';
      state.inboxFilter = 'all';
      renderInboxResults();
      return;
    }

    const resetBtn = e.target.closest('.reset-inbox-filter-btn');
    if (resetBtn) {
      state.inboxStatFilter = 'all';
      state.inboxFilter = 'all';
      renderInboxResults();
      return;
    }

    const saveBtn = e.target.closest('.save-inbox-btn');
    if (saveBtn) {
      e.stopPropagation();
      const id = saveBtn.dataset.inboxId;
      const item = state.inboxItems.find((i) => String(i.id) === String(id));
      if (!item) return;

      const archiveKey = item._archiveKey || getInboxArchiveKey(item);
      if (saveBtn.dataset.archived === '1' || isEmailArchived(archiveKey)) {
        switchSubtab('archive');
        return;
      }

      saveBtn.disabled = true;
      saveBtn.textContent = '保存中...';
      try {
        await saveEmailToArchive({
          id: archiveKey,
          emailKey: archiveKey,
          provider: item.provider || 'generic',
          providerName: item.accountLabel || item.providerName || 'API 邮箱',
          subject: item.subject,
          sender: item.sender,
          senderEmail: item.senderEmail,
          date: item.date,
          bodyText: item.snippet || '',
          category: item.category,
          priority: item.priority,
          summary: {
            tldr: item.snippet || item.subject,
            category: item.category,
            priority: item.priority,
            todos: [],
          },
        });
        await refreshArchiveState();
        showToast('已存入整理归档库');
      } catch (err) {
        saveBtn.disabled = false;
        saveBtn.textContent = '存入归档';
        showToast(`归档失败：${err.message}`);
      }
      return;
    }

    const openBtn = e.target.closest('.open-api-btn');
    const card = e.target.closest('.inbox-card.is-api-item');
    if (openBtn || card) {
      const id = (openBtn || card).dataset.inboxId;
      const item = state.inboxItems.find((i) => String(i.id) === String(id));
      if (item) {
        await openApiInboxItem(item);
      }
    }
  });
}

function bindArchiveAndTodoEvents() {
  $('archiveSearch').addEventListener('input', renderArchiveList);
  $('archiveCategoryFilter').addEventListener('change', renderArchiveList);
  $('archivePriorityFilter').addEventListener('change', renderArchiveList);

  $('archiveList').addEventListener('change', async (e) => {
    const input = e.target.closest('.archive-note-input');
    if (!input) return;
    await updateArchiveItem(input.dataset.archId, { note: input.value });
    showToast('备注已保存');
  });

  $('archiveList').addEventListener('click', async (e) => {
    const delBtn = e.target.closest('.arch-del-btn');
    if (delBtn) {
      await deleteArchiveItem(delBtn.dataset.archId);
      await refreshArchiveState();
      showToast('已从归档库移除');
    }
  });

  $('btnExportArchiveJson').addEventListener('click', () => {
    if (!state.archive.length) {
      showToast('归档库为空');
      return;
    }
    downloadTextFile(
      `邮简AI_邮件归档_${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(state.archive, null, 2),
      'application/json;charset=utf-8'
    );
    showToast('已导出 JSON');
  });

  $('allTodosList').addEventListener('change', async (e) => {
    const chk = e.target.closest('.agg-todo-chk');
    if (!chk) return;
    await toggleTodoInArchive(chk.dataset.emailId, Number(chk.dataset.todoIdx));
    await refreshArchiveState();
  });
}

function bindSettingsAndOAuthEvents() {
  $('btnCheckBridge').addEventListener('click', refreshBridgeHealthUI);
  $('btnCopyExtId').addEventListener('click', () => {
    const id = typeof chrome !== 'undefined' ? chrome.runtime?.id : '';
    if (id) copyToClipboard(id, '已复制扩展 ID');
  });
  $('btnAddMailAccount').addEventListener('click', () => openAccountEditor(null));
  $('btnCancelAccount').addEventListener('click', closeAccountEditor);
  $('btnSaveAccount').addEventListener('click', async () => {
    const saved = await saveAccountFormToDraft({ silent: false });
    if (saved) showToast('账号已加入列表，请点击底部「保存设置」生效');
  });

  $('mailAccountList').addEventListener('change', (e) => {
    const chk = e.target.closest('.acc-enable-chk');
    if (!chk) return;
    const acc = state.draftAccounts.find((a) => a.id === chk.dataset.accId);
    if (acc) acc.enabled = chk.checked;
  });

  $('mailAccountList').addEventListener('click', (e) => {
    const editBtn = e.target.closest('.acc-edit-btn');
    if (editBtn) {
      const acc = state.draftAccounts.find((a) => a.id === editBtn.dataset.accId);
      if (acc) openAccountEditor(acc);
      return;
    }

    const delBtn = e.target.closest('.acc-del-btn');
    if (delBtn) {
      const accId = delBtn.dataset.accId;
      state.draftAccounts = state.draftAccounts.filter((a) => a.id !== accId);
      if (state.editingAccountId === accId) closeAccountEditor();
      renderMailAccountsList();
      deleteOAuthToken(accId)
        .then(() => loadOAuthTokens())
        .catch(() => {});
    }
  });

  $('selMailApiProvider').addEventListener('change', (e) => {
    const preset = getMailApiPreset(e.target.value);
    if (preset.protocol === 'imap') {
      $('inpImapHost').value = preset.host || '';
      $('inpImapPort').value = preset.port || 993;
    }
    syncMailApiFieldVisibility(e.target.value);
  });

  $('mailApiQuickLinks').addEventListener('click', (e) => {
    const btn = e.target.closest('.mail-api-link-btn');
    if (btn?.dataset.url) openExternalUrl(btn.dataset.url);
  });

  $('btnTestMailApi').addEventListener('click', async () => {
    const statusEl = $('testMailApiStatus');
    statusEl.textContent = '正在测试邮箱连接...';
    statusEl.style.color = 'var(--text-muted)';
    try {
      const formValues = readAccountFormValues();
      // A brand-new account may already hold an unsaved one-click authorization.
      const pendingToken = state.pendingOauthRecord?.accessToken;
      const target =
        pendingToken && !formValues.accessToken
          ? { ...formValues, accessToken: pendingToken }
          : formValues;
      const res = await testMailboxApi(target);
      statusEl.textContent = `连接成功: ${res.label}`;
      statusEl.style.color = 'var(--success)';
    } catch (err) {
      statusEl.textContent = `连接失败: ${err.message}`;
      statusEl.style.color = 'var(--danger)';
      if (err?.code === 'CERT_INVALID') {
        openCertTrustDialog({
          accountId: state.editingAccountId || '',
          label: $('inpMailEmail').value.trim() || $('inpImapHost').value.trim(),
          host: err.cert?.host || $('inpImapHost').value.trim(),
          cert: err.cert || {},
        });
      }
    }
  });

  // IMAP certificate trust dialog
  $('btnCertTrustAccept').addEventListener('click', () => {
    acceptCertTrust();
  });
  $('btnCertTrustCancel').addEventListener('click', closeCertTrustDialog);
  $('certTrustDialog').addEventListener('click', (event) => {
    if (event.target?.id === 'certTrustDialog') closeCertTrustDialog();
  });

  // One-click OAuth authorization
  $('btnCopyRedirectUri').addEventListener('click', () => {
    const uri = getExtensionRedirectUrl();
    if (!uri) {
      showToast('无法获取重定向地址，请在扩展页面内操作');
      return;
    }
    copyToClipboard(uri, '已复制重定向 URI');
  });

  $('btnCopyOAuthDiagnostic').addEventListener('click', () => {
    const entries = getLastTokenDiagnostics();
    if (!entries.length) return;
    const text = [
      `扩展 ID: ${typeof chrome !== 'undefined' ? chrome.runtime?.id || '' : ''}`,
      `重定向 URI: ${getExtensionRedirectUrl()}`,
      ...entries.map(
        (entry) =>
          `[${entry.transport === 'native' ? '本地服务' : '浏览器'}] ${entry.code}${
            entry.description && entry.description !== entry.code ? ` | ${entry.description}` : ''
          }`
      ),
    ].join('\n');
    copyToClipboard(text, '已复制诊断信息');
  });

  $('btnOpenOAuthConsole').addEventListener('click', () => {
    const preset = getMailApiPreset($('selMailApiProvider').value);
    const oauthProvider = getOAuthProviderForPreset(preset);
    const target = OAUTH_CONSOLE_LINKS[oauthProvider] || OAUTH_CONSOLE_LINKS.microsoft;
    openExternalUrl(target.url);
  });

  $('btnOauthSignIn').addEventListener('click', async () => {
    const preset = getMailApiPreset($('selMailApiProvider').value);
    const oauthProvider = getOAuthProviderForPreset(preset);
    if (!oauthProvider) {
      showToast('当前邮箱类型暂不支持一键授权，请手动粘贴 Token');
      return;
    }
    const isGoogle = oauthProvider === 'google';
    const clientIdInput = isGoogle ? $('inpGmailClientId') : $('inpOutlookClientId');
    const clientId = clientIdInput.value.trim();
    if (!clientId) {
      showToast(
        isGoogle ? '请先填写 Google OAuth 客户端 ID' : '请先填写 Azure 客户端 ID'
      );
      clientIdInput.focus();
      return;
    }
    const clientSecret = isGoogle ? $('inpGmailClientSecret').value.trim() : '';

    const btn = $('btnOauthSignIn');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = isGoogle ? '等待 Google 登录...' : '等待 Microsoft 登录...';
    try {
      const record = await signInWithOAuth({
        providerId: oauthProvider,
        clientId,
        clientSecret,
        tenant: isGoogle ? undefined : $('selOutlookTenant').value || 'common',
        loginHint: $('inpMailEmail').value.trim(),
      });
      await applyOAuthRecord(record);
      const viaNative = record.transport === 'native' ? '（经本地托管服务兑换）' : '';
      showToast(
        record.accountEmail
          ? `授权成功：${record.accountEmail}${viaNative}`
          : `授权成功，Token 已保存${viaNative}`
      );
    } catch (err) {
      showToast(authErrorMessage(err));
    } finally {
      btn.disabled = false;
      btn.textContent = original;
      renderOAuthStatus();
    }
  });

  $('btnOauthRefresh').addEventListener('click', async () => {
    const record = currentOAuthRecord();
    if (!record?.refreshToken) {
      showToast('当前授权缺少 refresh_token，请重新点击一键授权');
      return;
    }
    const btn = $('btnOauthRefresh');
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = '续期中...';
    try {
      await applyOAuthRecord(await refreshOAuthToken(record));
      showToast('Token 已续期');
    } catch (err) {
      const msg = String(err?.message || '未知错误').replace(/^授权失败：/, '');
      showToast(`续期失败：${msg}`);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
      renderOAuthStatus();
    }
  });

  $('btnOauthSignOut').addEventListener('click', async () => {
    const accId = state.editingAccountId;
    state.pendingOauthRecord = null;
    if (accId) {
      await deleteOAuthToken(accId);
      const next = { ...state.oauthTokens };
      delete next[accId];
      state.oauthTokens = next;
      renderMailAccountsList();
    }
    $('inpMailAccessToken').value = '';
    renderOAuthStatus();
    showToast('已清除本机保存的授权信息');
  });

  // AI engine & refresh interval settings
  document.querySelectorAll('input[name="engine"]').forEach((r) => {
    r.addEventListener('change', () => {
      $('apiConfigFields').classList.toggle('hidden', r.value !== 'api' || !r.checked);
    });
  });

  $('selPreset').addEventListener('change', (e) => {
    const preset = AI_PRESETS.find((p) => p.id === e.target.value);
    if (!preset) return;
    if (preset.baseUrl) $('inpBaseUrl').value = preset.baseUrl;
    if (preset.defaultModel) $('inpModel').value = preset.defaultModel;
  });

  $('btnToggleKeyVis').addEventListener('click', () => {
    const inp = $('inpApiKey');
    const isPwd = inp.type === 'password';
    inp.type = isPwd ? 'text' : 'password';
    $('btnToggleKeyVis').textContent = isPwd ? '隐藏' : '显示';
  });

  $('btnTestApi').addEventListener('click', async () => {
    const statusEl = $('testApiStatus');
    statusEl.textContent = '正在测试连接...';
    statusEl.style.color = 'var(--text-muted)';
    try {
      await testAIConnection({
        apiBaseUrl: $('inpBaseUrl').value.trim(),
        apiKey: $('inpApiKey').value.trim(),
        model: $('inpModel').value.trim(),
      });
      statusEl.textContent = '连接成功';
      statusEl.style.color = 'var(--success)';
    } catch (err) {
      statusEl.textContent = `失败: ${err.message}`;
      statusEl.style.color = 'var(--danger)';
    }
  });

  $('btnEditRefreshInterval').addEventListener('click', () => {
    openSettingsDrawer();
    if ($('chkAutoRefresh').checked) {
      $('inpAutoRefreshMinutes').focus();
    }
  });

  $('chkAutoRefresh').addEventListener('change', (e) => {
    $('autoRefreshIntervalGroup').classList.toggle('hidden', !e.target.checked);
  });

  $('autoRefreshIntervalGroup').addEventListener('click', (e) => {
    const presetBtn = e.target.closest('.refresh-preset-btn[data-mins]');
    if (!presetBtn) return;
    $('inpAutoRefreshMinutes').value = presetBtn.dataset.mins;
  });

  $('btnSaveSettings').addEventListener('click', async () => {
    await saveAccountFormToDraft({ silent: true });
    const engine = document.querySelector('input[name="engine"]:checked')?.value || 'local';
    const firstAcc = state.draftAccounts[0] || null;
    const autoRefreshEnabled = $('chkAutoRefresh').checked;
    const rawMinutes = Number($('inpAutoRefreshMinutes').value);
    const autoRefreshMinutes = normalizeRefreshIntervalMinutes(rawMinutes);
    const wasClamped =
      autoRefreshEnabled && (!Number.isFinite(rawMinutes) || rawMinutes < MIN_AUTO_REFRESH_MINUTES);
    const excludedSyncAccountIds = normalizeExcludedSyncAccountIds(
      state.settings?.excludedSyncAccountIds || [],
      state.draftAccounts
    );

    state.settings = await saveSettings({
      mailAccounts: state.draftAccounts,
      excludedSyncAccountIds,
      mailApiEmail: firstAcc?.email || '',
      mailApiPassword: firstAcc?.password || '',
      mailApiAccessToken: firstAcc?.accessToken || '',
      mailApiBridgeUrl: firstAcc?.bridgeUrl || state.settings?.mailApiBridgeUrl || 'http://127.0.0.1:19527',
      engine,
      preset: $('selPreset').value,
      apiBaseUrl: $('inpBaseUrl').value.trim(),
      apiKey: $('inpApiKey').value.trim(),
      model: $('inpModel').value.trim(),
      language: $('selLanguage').value,
      outlookClientId: $('inpOutlookClientId').value.trim(),
      outlookTenant: $('selOutlookTenant').value || 'common',
      gmailClientId: $('inpGmailClientId').value.trim(),
      gmailClientSecret: $('inpGmailClientSecret').value.trim(),
      autoRefreshEnabled,
      autoRefreshMinutes,
    });

    const pruned = pruneInboxSnapshotForAccounts(
      getCurrentInboxSnapshot(),
      getEnabledMailAccounts()
    );
    applyInboxSnapshot(pruned);
    await persistCurrentInboxSnapshot();

    renderEngineAndSourceTags();
    scheduleAutoRefresh();
    closeSettingsDrawer();
    showToast(wasClamped ? '自动拉取间隔最小为 10 分钟，已调整为 10 分钟' : '设置已保存');

    switchTab('organizer');
    switchSubtab('inbox');
    scanInboxList();
  });

  $('btnClearCache').addEventListener('click', async () => {
    await clearSummaryCache();
    showToast('已清空总结缓存');
  });

  $('btnClearArchive').addEventListener('click', async () => {
    await clearArchive();
    await refreshArchiveState();
    showToast('已清空归档库');
  });
}

function bindRuntimeMessageEvents() {
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === 'AUTO_REFRESH_INBOX') {
        triggerAutoRefresh();
      }
      if (msg?.type === 'NATIVE_HOST_DISCONNECTED') {
        // Paint the truth directly. Re-probing here would call connectNative again, and a
        // failing connect re-emits this event — that is what made the label flicker.
        state.nativeHostReady = false;
        renderOAuthTransport();
        const dot = $('bridgeStatusDot');
        if (dot) {
          dot.classList.remove('ok');
          dot.classList.add('off');
        }
        const text = $('bridgeHealthText');
        if (text) text.textContent = '本地 IMAP 托管服务：未连接';
      }
    });
  }
}

function bindEvents() {
  bindNavigationAndHeaderEvents();
  bindSummaryEvents();
  bindReaderEvents();
  bindInboxEvents();
  bindArchiveAndTodoEvents();
  bindSettingsAndOAuthEvents();
  bindRuntimeMessageEvents();
}

async function init() {
  state.settings = await getSettings();
  applyAppTheme(state.settings.theme);
  renderEngineAndSourceTags();
  populatePresets();
  populateArchiveFilterOptions();
  bindEvents();
  scheduleAutoRefresh();
  await refreshArchiveState();
  await loadOAuthTokens();

  const enabledAccounts = getEnabledMailAccounts();
  const cachedInbox = await getInboxCache();
  const prunedCache = pruneInboxSnapshotForAccounts(cachedInbox, enabledAccounts);
  if (prunedCache.items.length > 0 || prunedCache.accountSummaries.length > 0) {
    applyInboxSnapshot(prunedCache);
    state.lastInboxRefreshAt = prunedCache.updatedAt || 0;
    updateInboxProviderBadge(enabledAccounts, prunedCache.accountSummaries);
    renderAutoRefreshStatus();
  }

  switchTab('organizer');
  switchSubtab('inbox');

  const { selectedAccounts } = getInboxSyncPartition(enabledAccounts);
  if (selectedAccounts.length > 0) {
    await scanInboxList();
  } else {
    renderInboxResults();
  }
}

init();
