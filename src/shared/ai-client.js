import { CATEGORY_MAP, PRIORITY_LEVELS } from './constants.js';
import { analyzeEmailLocally, classifyInboxItemLocally } from './local-analyzer.js';
import { cleanEmailText } from './sanitizer.js';

export function stripThinkTags(text) {
  if (!text) return '';
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

export function normalizeBaseUrl(url) {
  const trimmed = String(url || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/chat/completions`;
}

/**
 * Parses OpenAI-compatible SSE chunk lines cleanly across chunk boundaries.
 */
export function parseSSEChunk(chunkText, state = { buffer: '' }) {
  state.buffer += chunkText;
  const lines = state.buffer.split(/\r?\n/);
  state.buffer = lines.pop() ?? '';

  const deltas = [];
  let done = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;

    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      done = true;
      continue;
    }

    try {
      const parsed = JSON.parse(payload);
      const delta = parsed?.choices?.[0]?.delta?.content ?? parsed?.choices?.[0]?.message?.content ?? '';
      if (delta) deltas.push(delta);
    } catch {
      // Ignore malformed partial SSE frame
    }
  }

  return { deltas, done };
}

function formatHttpError(status, bodyText) {
  if (status === 401 || status === 403) {
    return `API Key 无效或权限不足 (${status})，请在设置中检查 API Key。`;
  }
  if (status === 404) {
    return `接口地址或模型不存在 (404)，请检查 Base URL 与模型名称是否正确。`;
  }
  if (status === 429) {
    return `请求过于频繁或额度不足 (429)，请稍后再试或切换模型。`;
  }
  const snippet = (bodyText || '').slice(0, 180);
  return `AI 接口请求失败 (${status})${snippet ? `: ${snippet}` : ''}`;
}

export async function streamChatCompletion({
  apiBaseUrl,
  apiKey,
  model,
  messages,
  temperature = 0.3,
  signal,
  onDelta,
  fetchImpl = globalThis.fetch,
}) {
  const endpoint = normalizeBaseUrl(apiBaseUrl);
  if (!endpoint) {
    throw new Error('请先在设置中填写 API Base URL');
  }
  if (!model) {
    throw new Error('请先在设置中填写模型名称');
  }

  const headers = {
    'Content-Type': 'application/json',
  };
  if (apiKey && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }

  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model: model.trim(),
      messages,
      temperature,
      stream: true,
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(formatHttpError(response.status, errText));
  }

  const contentType = response.headers?.get?.('content-type') || '';
  if (!response.body || contentType.includes('application/json')) {
    const json = await response.json();
    const content = stripThinkTags(json?.choices?.[0]?.message?.content || '');
    if (content && onDelta) onDelta(content, content);
    return content;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const sseState = { buffer: '' };
  let fullText = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    const { deltas, done: sseDone } = parseSSEChunk(chunk, sseState);
    for (const d of deltas) {
      fullText += d;
      if (onDelta) onDelta(d, stripThinkTags(fullText));
    }
    if (sseDone) break;
  }

  return stripThinkTags(fullText);
}

export function buildSummaryMessages(email, { mode = 'brief', language = 'zh-CN' } = {}) {
  const body = cleanEmailText(email?.bodyText || '', { stripQuotes: true }).slice(0, 12000);
  const modeInstruction = {
    brief: '输出精简高效，提炼核心结论与最关键的 3-5 条信息。',
    detailed: '进行深度拆解，包含背景脉络、关键数据/金额/日期、潜在风险或隐含要求。',
    translate: '若原文为外语请输出中文总结并附核心段落翻译；若原文为中文请附英文摘要。',
    todos: '重点识别所有明确和隐含的行动项、负责人与截止时间。',
  }[mode] || '输出清晰结构化的中文邮件分析。';

  const systemPrompt = [
    '你是「邮简 AI」，一名专业、克制、信息密度极高的商务与日常邮件助理。',
    modeInstruction,
    `请使用${language === 'en' ? '英文' : '简体中文'}回答，并严格按以下 Markdown 二级标题格式输出（不要多余寒暄）：`,
    '',
    '## 核心要点',
    '- 要点1',
    '- 要点2',
    '',
    '## 待办事项',
    '- 待办内容 [截止: 时间或无]',
    '（如果没有待办，写 `- 暂无明确待办`）',
    '',
    '## 分类与优先级',
    '分类: 工作项目 | 会议日程 | 账单财务 | 通知公告 | 安全验证 | 推广订阅 | 个人往来 （从中选一项）',
    '优先级: 紧急 | 重要 | 普通 | 低优先 （从中选一项）',
  ].join('\n');

  const userPrompt = [
    `来源邮箱: ${email?.providerName || '网页邮箱'}`,
    `主题: ${email?.subject || '(无主题)'}`,
    `发件人: ${email?.sender || '未知'}${email?.senderEmail ? ` <${email.senderEmail}>` : ''}`,
    email?.date ? `时间: ${email.date}` : '',
    email?.attachments?.length
      ? `附件: ${email.attachments.map((a) => a.name).join(', ')}`
      : '',
    '',
    '邮件正文:',
    body || '(正文为空)',
  ]
    .filter(Boolean)
    .join('\n');

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

function mapCategoryFromText(text) {
  const lower = String(text || '').toLowerCase();
  for (const [id, info] of Object.entries(CATEGORY_MAP)) {
    if (lower.includes(info.label) || lower.includes(id)) return id;
  }
  if (/工作|项目|project|work/.test(lower)) return 'work';
  if (/会议|日程|meeting/.test(lower)) return 'meeting';
  if (/账单|财务|发票|finance|billing/.test(lower)) return 'finance';
  if (/通知|公告|notice/.test(lower)) return 'notice';
  if (/安全|验证|security/.test(lower)) return 'security';
  if (/推广|订阅|营销|promo/.test(lower)) return 'promo';
  if (/个人|往来|personal/.test(lower)) return 'personal';
  return null;
}

function mapPriorityFromText(text) {
  const lower = String(text || '').toLowerCase();
  for (const [id, info] of Object.entries(PRIORITY_LEVELS)) {
    if (lower.includes(info.label) || lower.includes(id)) return id;
  }
  if (/高|urgent|p0/.test(lower)) return 'urgent';
  if (/中|normal/.test(lower)) return 'normal';
  if (/低|low/.test(lower)) return 'low';
  return null;
}

/**
 * Tolerantly parses structured Markdown headings from LLM output and falls back to local analysis for missing parts.
 */
export function parseSummaryResponse(rawText, fallbackEmail = null) {
  const clean = stripThinkTags(rawText);
  const local = fallbackEmail ? analyzeEmailLocally(fallbackEmail) : null;

  const sections = {};
  const lines = clean.split(/\r?\n/);
  let currentKey = '_preamble';
  sections[currentKey] = [];

  for (const line of lines) {
    const headingMatch = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (headingMatch) {
      currentKey = headingMatch[1].trim();
      if (!sections[currentKey]) sections[currentKey] = [];
      continue;
    }
    sections[currentKey].push(line);
  }

  const findSection = (patterns) => {
    for (const [title, contentLines] of Object.entries(sections)) {
      if (patterns.some((re) => re.test(title))) {
        return contentLines.join('\n').trim();
      }
    }
    return '';
  };

  const tldrRaw = findSection([/一句话|总结|摘要|tl;?dr|summary/i]);
  const keyPointsRaw = findSection([/核心要点|要点|关键点|key\s*points/i]);
  const todosRaw = findSection([/待办|行动项|todo|action/i]);
  const metaRaw = findSection([/分类|优先级|category|priority/i]);
  const repliesRaw = findSection([/回复|reply|replies/i]);

  const parseBullets = (block) =>
    block
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:[-*•+]|\d+[.)、])\s*/, '').trim())
      .filter((l) => l.length > 0);

  const tldr =
    tldrRaw.replace(/\n+/g, ' ').trim() ||
    (sections._preamble?.join(' ').trim()) ||
    local?.tldr ||
    '';

  const keyPoints = parseBullets(keyPointsRaw);

  const todos = [];
  for (const item of parseBullets(todosRaw)) {
    if (/^(?:暂无|无明确待办|无待办|none|n\/a)/i.test(item)) continue;
    const ddlMatch = /[\[（(]\s*(?:截止|deadline|due)[:：]?\s*([^\]）)]+)\s*[\]）)]/i.exec(item);
    const deadline = ddlMatch && !/^(?:无|none|暂无)$/i.test(ddlMatch[1].trim())
      ? ddlMatch[1].trim()
      : '';
    const text = item.replace(/[\[（(]\s*(?:截止|deadline|due)[:：]?[^\]）)]*[\]）)]/gi, '').trim();
    if (text) todos.push({ text, deadline, done: false });
  }

  const category = mapCategoryFromText(metaRaw) || local?.category || 'work';
  const priority = mapPriorityFromText(metaRaw) || local?.priority || 'normal';

  const replySuggestions = [];
  for (const item of parseBullets(repliesRaw)) {
    const labeled = /^[【\[]([^】\]]+)[】\]]\s*(.+)$/.exec(item);
    if (labeled) {
      replySuggestions.push({ label: labeled[1].trim(), text: labeled[2].trim() });
    } else if (item.length > 4) {
      replySuggestions.push({
        label: `建议 ${replySuggestions.length + 1}`,
        text: item,
      });
    }
  }

  return {
    engine: 'api',
    tldr,
    keyPoints: keyPoints.length ? keyPoints : local?.keyPoints || [],
    todos,
    category,
    priority,
    replySuggestions: replySuggestions.length ? replySuggestions : local?.replySuggestions || [],
    raw: clean,
  };
}

export async function summarizeEmailWithAI(
  email,
  settings,
  { mode = 'brief', signal, onDelta, fetchImpl } = {}
) {
  const messages = buildSummaryMessages(email, {
    mode,
    language: settings?.language || 'zh-CN',
  });

  const rawText = await streamChatCompletion({
    apiBaseUrl: settings.apiBaseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    messages,
    signal,
    onDelta,
    fetchImpl,
  });

  const parsed = parseSummaryResponse(rawText, email);
  return {
    ...parsed,
    modelLabel: settings.model || 'AI 模型',
    mode,
  };
}

export async function askEmailQuestion(
  email,
  history = [],
  question,
  settings,
  { signal, onDelta, fetchImpl } = {}
) {
  const body = cleanEmailText(email?.bodyText || '', { stripQuotes: true }).slice(0, 12000);

  if (!settings || settings.engine !== 'api' || !settings.apiBaseUrl) {
    // Offline fallback Q&A
    const local = analyzeEmailLocally(email);
    const q = String(question || '').toLowerCase();
    let answer = '';
    if (/日期|时间|截止|deadline|when|几点/.test(q)) {
      const dates = (body.match(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?|\d{1,2}月\d{1,2}日|今天|明天|本周[一二三四五六日天]|下周[一二三四五六日天]/g) || []);
      answer = dates.length
        ? `文中提到的关键时间点：${Array.from(new Set(dates)).join('、')}。`
        : '当前离线分析未在正文中检测到明确日期或截止时间。';
    } else if (/回复|起草|怎么回|reply/.test(q)) {
      answer = `建议回复参考：\n\n${local.replySuggestions.map((r) => `【${r.label}】${r.text}`).join('\n')}`;
    } else if (/待办|任务|要做|todo/.test(q)) {
      answer = local.todos.length
        ? `识别到的待办事项：\n${local.todos.map((t, i) => `${i + 1}. ${t.text}${t.deadline ? ` (截止: ${t.deadline})` : ''}`).join('\n')}`
        : '当前邮件未发现明确的待办任务。';
    } else {
      answer = `【离线速答】\n核心摘要：${local.tldr}\n\n关键信息：\n${local.keyPoints.map((p) => `• ${p}`).join('\n')}\n\n提示：在设置中配置 DeepSeek / 通义千问 / OpenAI 等 API 后可进行深度自由追问。`;
    }
    if (onDelta) onDelta(answer, answer);
    return answer;
  }

  const messages = [
    {
      role: 'system',
      content: `你是邮件助手「邮简 AI」。请严格根据以下邮件内容回答用户问题，简明准确，不要编造未在邮件中出现的信息。\n\n主题: ${email?.subject || ''}\n发件人: ${email?.sender || ''}\n时间: ${email?.date || ''}\n正文:\n${body}`,
    },
    ...history.slice(-6).map((m) => ({ role: m.role, content: m.content })),
    { role: 'user', content: question },
  ];

  return streamChatCompletion({
    apiBaseUrl: settings.apiBaseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    messages,
    signal,
    onDelta,
    fetchImpl,
  });
}

export async function translateEmailText(
  text,
  targetLang = 'zh-CN',
  settings,
  { signal, onDelta, fetchImpl } = {}
) {
  const clipped = String(text || '').slice(0, 12000);
  if (!clipped) return '';

  const targetName = targetLang === 'en' ? '英文' : '流畅自然的简体中文';
  const messages = [
    {
      role: 'system',
      content: `你是专业邮件翻译助手。请将邮件正文完整、准确地翻译为${targetName}，保留原有的分段结构，不要额外添加解释。`,
    },
    {
      role: 'user',
      content: clipped,
    },
  ];

  return streamChatCompletion({
    apiBaseUrl: settings.apiBaseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    messages,
    signal,
    onDelta,
    fetchImpl,
  });
}

export async function batchClassifyInboxWithAI(items = [], settings, { signal, fetchImpl } = {}) {
  const slice = items.slice(0, 25);
  if (!slice.length) return [];

  if (!settings || settings.engine !== 'api' || !settings.apiBaseUrl) {
    return items.map(classifyInboxItemLocally);
  }

  const compactInput = slice.map((item, idx) => ({
    idx,
    subject: (item.subject || '').slice(0, 80),
    sender: (item.sender || '').slice(0, 40),
    snippet: (item.snippet || '').slice(0, 90),
  }));

  const messages = [
    {
      role: 'system',
      content:
        '你是邮件整理分类助手。请对以下邮件列表逐条分类并返回纯 JSON 数组，格式为 [{"idx":0,"category":"work","priority":"high"}]。' +
        'category 只能取: work, meeting, finance, notice, security, promo, personal；' +
        'priority 只能取: urgent, high, normal, low。只返回 JSON，不要代码块或多余文字。',
    },
    {
      role: 'user',
      content: JSON.stringify(compactInput),
    },
  ];

  try {
    const raw = await streamChatCompletion({
      apiBaseUrl: settings.apiBaseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      messages,
      temperature: 0.1,
      signal,
      fetchImpl,
    });
    const jsonMatch = /\[[\s\S]*\]/.exec(raw);
    if (!jsonMatch) throw new Error('Invalid JSON');
    const results = JSON.parse(jsonMatch[0]);
    const resultMap = new Map(results.map((r) => [r.idx, r]));
    return items.map((item, idx) => {
      const r = resultMap.get(idx);
      if (r && CATEGORY_MAP[r.category] && PRIORITY_LEVELS[r.priority]) {
        return { ...item, category: r.category, priority: r.priority };
      }
      return classifyInboxItemLocally(item);
    });
  } catch {
    return items.map(classifyInboxItemLocally);
  }
}

export async function testAIConnection(settings, { fetchImpl = globalThis.fetch } = {}) {
  const reply = await streamChatCompletion({
    apiBaseUrl: settings.apiBaseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    messages: [{ role: 'user', content: '请只回复：连接成功' }],
    temperature: 0,
    fetchImpl,
  });
  return { ok: true, reply: reply || '连接成功' };
}
