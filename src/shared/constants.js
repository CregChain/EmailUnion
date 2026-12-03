export const AI_PRESETS = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    needsApiKey: true,
  },
  {
    id: 'openai',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    needsApiKey: true,
  },
  {
    id: 'qwen',
    name: '通义千问 (Qwen)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    needsApiKey: true,
  },
  {
    id: 'moonshot',
    name: 'Kimi (Moonshot)',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    needsApiKey: true,
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    needsApiKey: true,
  },
  {
    id: 'siliconflow',
    name: '硅基流动 (SiliconFlow)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-72B-Instruct',
    needsApiKey: true,
  },
  {
    id: 'ollama',
    name: 'Ollama (本地模型)',
    baseUrl: 'http://localhost:11434/v1',
    defaultModel: 'qwen2.5:7b',
    needsApiKey: false,
  },
  {
    id: 'custom',
    name: '自定义 OpenAI 兼容接口',
    baseUrl: '',
    defaultModel: '',
    needsApiKey: true,
  },
];

export const EMAIL_CATEGORIES = [
  { id: 'work', label: '工作项目', color: '#3b82f6' },
  { id: 'meeting', label: '会议日程', color: '#8b5cf6' },
  { id: 'finance', label: '账单财务', color: '#10b981' },
  { id: 'notice', label: '通知公告', color: '#f59e0b' },
  { id: 'security', label: '安全验证', color: '#ef4444' },
  { id: 'promo', label: '推广订阅', color: '#6b7280' },
  { id: 'personal', label: '个人往来', color: '#ec4899' },
];

export const CATEGORY_MAP = Object.fromEntries(
  EMAIL_CATEGORIES.map((c) => [c.id, c])
);

export const PRIORITY_LEVELS = {
  urgent: { id: 'urgent', label: '紧急', color: '#dc2626', weight: 4 },
  high: { id: 'high', label: '重要', color: '#ea580c', weight: 3 },
  normal: { id: 'normal', label: '普通', color: '#2563eb', weight: 2 },
  low: { id: 'low', label: '低优先', color: '#64748b', weight: 1 },
};

export const SUMMARY_MODES = [
  { id: 'brief', label: '精简速览', hint: '3条核心要点 + 待办' },
  { id: 'detailed', label: '深度拆解', hint: '完整脉络、关键数据与风险点分析' },
  { id: 'translate', label: '中英互译', hint: '自动识别语种并输出双语要点总结' },
  { id: 'todos', label: '待办提取', hint: '聚焦行动项、责任人与截止时间' },
];

export const PROVIDERS = {
  gmail: { id: 'gmail', name: 'Gmail', badgeColor: '#ea4335' },
  outlook: { id: 'outlook', name: 'Outlook', badgeColor: '#0078d4' },
  qq: { id: 'qq', name: 'QQ邮箱', badgeColor: '#12b7f5' },
  netease: { id: 'netease', name: '网易邮箱', badgeColor: '#d43c33' },
  generic: { id: 'generic', name: 'API 邮箱', badgeColor: '#6366f1' },
};

export const MAIL_API_PROVIDERS = [
  {
    id: 'imap_qq',
    name: 'QQ邮箱 IMAP 授权码',
    protocol: 'imap',
    providerId: 'qq',
    providerName: 'QQ邮箱 API',
    host: 'imap.qq.com',
    port: 993,
    hint: '需在 QQ邮箱 设置 -> 账户 -> 开启 IMAP/SMTP 服务并生成授权码；IMAP 需开启静默后台桥接服务。',
    links: [
      { label: '前往 QQ 邮箱获取授权码', url: 'https://mail.qq.com/' },
      { label: 'QQ邮箱帮助系统', url: 'https://service.mail.qq.com/detail/0/141' },
    ],
  },
  {
    id: 'imap_163',
    name: '网易 163 邮箱 IMAP 授权码',
    protocol: 'imap',
    providerId: 'netease',
    providerName: '163邮箱 API',
    host: 'imap.163.com',
    port: 993,
    hint: '需在 163 邮箱 设置 -> POP3/SMTP/IMAP 中开启 IMAP 并获取授权密码；IMAP 需开启静默后台桥接服务。',
    links: [
      { label: '前往 163 邮箱获取授权码', url: 'https://mail.163.com/' },
      { label: '网易邮箱帮助中心', url: 'https://help.mail.163.com/' },
    ],
  },
  {
    id: 'imap_126',
    name: '网易 126 邮箱 IMAP 授权码',
    protocol: 'imap',
    providerId: 'netease',
    providerName: '126邮箱 API',
    host: 'imap.126.com',
    port: 993,
    hint: '需在 126 邮箱设置中开启 IMAP 并获取授权密码；IMAP 需开启静默后台桥接服务。',
    links: [
      { label: '前往 126 邮箱获取授权码', url: 'https://mail.126.com/' },
      { label: '网易邮箱帮助中心', url: 'https://help.mail.163.com/' },
    ],
  },
  {
    id: 'imap_exmail',
    name: '腾讯企业邮 IMAP',
    protocol: 'imap',
    providerId: 'qq',
    providerName: '企业邮 API',
    host: 'imap.exmail.qq.com',
    port: 993,
    hint: '填入企业邮箱地址与客户端专用密码/授权码；IMAP 需开启静默后台桥接服务。',
    links: [
      { label: '前往腾讯企业邮获取密码', url: 'https://exmail.qq.com/' },
      { label: '查看企业邮开启指南', url: 'https://open.work.weixin.qq.com/help2/pc/19886' },
    ],
  },
  {
    id: 'imap_custom',
    name: '自定义 IMAP 邮箱',
    protocol: 'imap',
    providerId: 'generic',
    providerName: 'IMAP API',
    host: '',
    port: 993,
    hint: '支持阿里云、Outlook/Gmail IMAP 等任意 TLS IMAP 服务器；IMAP 需开启静默后台桥接服务。',
    links: [
      { label: '前往阿里云邮箱', url: 'https://mail.aliyun.com/' },
      { label: '阿里邮箱官方文档', url: 'https://help.aliyun.com/zh/alibaba-mail/' },
    ],
  },
  {
    id: 'outlook_api',
    name: 'Outlook Microsoft Graph API 直连',
    protocol: 'graph',
    providerId: 'outlook',
    providerName: 'Outlook API',
    host: 'https://graph.microsoft.com/v1.0',
    port: 443,
    hint: '浏览器直连 Microsoft Graph REST API，无需本地桥接，请填入具备 Mail.Read / Mail.ReadWrite 权限的 OAuth2 Access Token。',
    links: [
      { label: '前往 Graph Explorer 获取 Token', url: 'https://developer.microsoft.com/en-us/graph/graph-explorer' },
      { label: '前往 Azure 应用注册', url: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' },
    ],
  },
  {
    id: 'gmail_api',
    name: 'Gmail REST API 直连',
    protocol: 'gmail',
    providerId: 'gmail',
    providerName: 'Gmail API',
    host: 'https://gmail.googleapis.com/gmail/v1',
    port: 443,
    hint: '浏览器直连 Gmail REST API，无需本地桥接，请填入具备 gmail.readonly / gmail.modify 权限的 OAuth2 Access Token。',
    links: [
      { label: '前往 OAuth Playground 获取 Token', url: 'https://developers.google.com/oauthplayground/' },
      { label: '前往 Google Cloud 凭据', url: 'https://console.cloud.google.com/apis/credentials' },
    ],
  },
];

/** OAuth configuration for the one-click sign-in flow (Microsoft + Google). */
export const OAUTH_PROVIDERS = {
  microsoft: {
    id: 'microsoft',
    label: 'Microsoft',
    defaultTenant: 'common',
    // offline_access unlocks refresh_token so an access token can be renewed silently.
    scopes: [
      'openid',
      'profile',
      'email',
      'offline_access',
      'https://graph.microsoft.com/User.Read',
      'https://graph.microsoft.com/Mail.Read',
      'https://graph.microsoft.com/Mail.ReadWrite',
    ],
    authorizeParams: {
      response_mode: 'query',
      prompt: 'select_account',
    },
    // Web-app style clients need the secret on every token call; the value is user-supplied.
    needsClientSecret: false,
    authorizeUrl: (tenant) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize`,
    tokenUrl: (tenant) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`,
  },
  google: {
    id: 'google',
    label: 'Google',
    defaultTenant: '',
    scopes: [
      'openid',
      'email',
      'profile',
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.modify',
    ],
    authorizeParams: {
      // access_type=offline + prompt=consent are what make Google return a refresh_token.
      access_type: 'offline',
      prompt: 'consent select_account',
      include_granted_scopes: 'true',
    },
    needsClientSecret: true,
    authorizeUrl: () => 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: () => 'https://oauth2.googleapis.com/token',
  },
};

/** Where users create the OAuth client for each provider. */
export const OAUTH_CONSOLE_LINKS = {
  microsoft: {
    label: '前往 Azure 应用注册',
    url: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
  },
  google: {
    label: '前往 Google Cloud 凭据',
    url: 'https://console.cloud.google.com/apis/credentials',
  },
};

export const OUTLOOK_TENANTS = [
  { id: 'common', label: '个人 + 工作/学校账号' },
  { id: 'organizations', label: '仅工作/学校账号' },
  { id: 'consumers', label: '仅个人账号' },
];

export const MIN_AUTO_REFRESH_MINUTES = 10;
export const MAX_AUTO_REFRESH_MINUTES = 1440;
export const DEFAULT_AUTO_REFRESH_MINUTES = 15;

export function normalizeRefreshIntervalMinutes(value) {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num < MIN_AUTO_REFRESH_MINUTES) {
    return MIN_AUTO_REFRESH_MINUTES;
  }
  return Math.min(num, MAX_AUTO_REFRESH_MINUTES);
}

export const DEFAULT_SETTINGS = {
  engine: 'local', // 'local' | 'api'
  preset: 'deepseek',
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  language: 'zh-CN',
  inboxPageSize: 30,
  autoRefreshEnabled: true,
  autoRefreshMinutes: DEFAULT_AUTO_REFRESH_MINUTES,
  mailAccounts: [],
  excludedSyncAccountIds: [],
  outlookClientId: '',
  outlookTenant: 'common',
  gmailClientId: '',
  gmailClientSecret: '',
  mailApiProvider: 'imap_qq',
  mailApiBridgeUrl: 'http://127.0.0.1:19527',
  mailApiImapHost: 'imap.qq.com',
  mailApiImapPort: 993,
  mailApiEmail: '',
  mailApiPassword: '',
  mailApiAccessToken: '',
  theme: 'auto', // 'auto' | 'light' | 'dark'
  readerFontSize: 15,
  readerTheme: 'default', // 'default' | 'sepia' | 'dark'
  stripQuotes: true,
  showImages: true,
  highlightEntities: true,
};

export const STORAGE_KEYS = {
  SETTINGS: 'maillens_settings_v1',
  ARCHIVE: 'maillens_archive_v1',
  CACHE: 'maillens_summary_cache_v1',
  OAUTH_TOKENS: 'maillens_oauth_tokens_v1',
  INBOX_CACHE: 'maillens_inbox_cache_v1',
};

export const CACHE_MAX_ENTRIES = 50;
