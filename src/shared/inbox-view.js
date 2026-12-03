const PROVIDER_GROUP_TITLES = {
  imap_qq: 'QQ邮箱',
  qq: 'QQ邮箱',
  imap_163: '163邮箱',
  imap_126: '126邮箱',
  imap_exmail: '腾讯企业邮',
  outlook_api: 'Outlook',
  outlook: 'Outlook',
  gmail_api: 'Gmail',
  gmail: 'Gmail',
  netease: '网易邮箱',
};

const GENERIC_LABELS = new Set(['', '邮箱账号', 'api 邮箱', '未知']);

export function normalizeGroupProvider(rawProvider = '') {
  const p = String(rawProvider || '').toLowerCase();
  if (p === 'imap_qq' || p === 'imap_exmail' || p === 'qq') return 'qq';
  if (p === 'imap_163' || p === 'imap_126' || p === 'netease') return 'netease';
  if (p === 'outlook_api' || p === 'outlook') return 'outlook';
  if (p === 'gmail_api' || p === 'gmail') return 'gmail';
  return 'generic';
}

export function getMailboxGroupTitle(source = {}) {
  const customRaw = String(source.label || source.accountLabel || '').trim();
  const providerKey = String(source.provider || '').toLowerCase();
  const mapped = PROVIDER_GROUP_TITLES[providerKey];

  if (
    customRaw &&
    !customRaw.includes('@') &&
    !GENERIC_LABELS.has(customRaw.toLowerCase()) &&
    !(mapped && customRaw === `${mapped} API`)
  ) {
    return customRaw;
  }

  if (mapped) return mapped;
  return source.providerName || '邮箱账号';
}

export function computeInboxStats(items = []) {
  let unread = 0;
  let urgent = 0;
  let promo = 0;

  for (const it of items || []) {
    if (!it) continue;
    if (it.unread) unread++;
    if (it.priority === 'urgent' || it.priority === 'high') urgent++;
    if (it.category === 'promo') promo++;
  }

  return {
    total: (items || []).length,
    unread,
    urgent,
    promo,
  };
}

export function buildMailboxGroups(items = [], accounts = [], accountSummaries = []) {
  const enabledAccounts = (accounts || []).filter((a) => a && a.enabled !== false);
  const accountMap = new Map(enabledAccounts.map((a) => [a.id, a]));
  const summaryMap = new Map((accountSummaries || []).map((s) => [s.accountId, s]));

  const orderedIds = [];
  const seen = new Set();
  const addId = (id) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    orderedIds.push(id);
  };

  for (const acc of enabledAccounts) addId(acc.id);
  for (const sum of accountSummaries || []) addId(sum.accountId);
  for (const it of items || []) addId(it?.accountId || '__default__');

  return orderedIds.map((id) => {
    const groupItems = (items || []).filter((it) => (it?.accountId || '__default__') === id);
    const stats = computeInboxStats(groupItems);
    const acc = accountMap.get(id);
    const summary = summaryMap.get(id);
    const firstItem = groupItems[0];

    const title = getMailboxGroupTitle({
      label: acc?.label,
      accountLabel: summary?.accountLabel || firstItem?.accountLabel,
      provider: acc?.provider || summary?.provider || firstItem?.provider,
      providerName: summary?.providerName || firstItem?.providerName,
    });

    const email = acc?.email || firstItem?.accountEmail || '';
    const provider = normalizeGroupProvider(
      summary?.provider || acc?.provider || firstItem?.provider
    );

    return {
      id,
      title,
      email,
      provider,
      loadedCount: stats.total,
      totalCount: summary?.total ?? stats.total,
      unreadCount: stats.unread,
      urgentCount: stats.urgent,
      promoCount: stats.promo,
    };
  });
}

export function filterInboxItems(
  items = [],
  { viewMode = 'overview', activeGroupId = null, statFilter = 'all', categoryFilter = 'all' } = {}
) {
  const list = items || [];
  const groupScoped =
    viewMode === 'groups' && activeGroupId
      ? list.filter((it) => (it?.accountId || '__default__') === activeGroupId)
      : [...list];

  let statScoped = groupScoped;
  if (statFilter === 'urgent') {
    statScoped = groupScoped.filter((it) => it.priority === 'urgent' || it.priority === 'high');
  } else if (statFilter === 'unread') {
    statScoped = groupScoped.filter((it) => Boolean(it.unread));
  } else if (statFilter === 'promo') {
    statScoped = groupScoped.filter((it) => it.category === 'promo');
  }

  const visible =
    categoryFilter && categoryFilter !== 'all'
      ? statScoped.filter((it) => it.category === categoryFilter)
      : statScoped;

  return { groupScoped, statScoped, visible };
}
