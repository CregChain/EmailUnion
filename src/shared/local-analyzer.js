import { cleanEmailText } from './sanitizer.js';

const CATEGORY_RULES = [
  {
    id: 'security',
    keywords: [
      '验证码', '校验码', '动态码', '安全提醒', '异地登录', '密码重置', '找回密码',
      '二次验证', '身份验证', '账号安全', '风险预警', '登录异常',
      'verification code', 'otp', '2fa', 'security alert', 'password reset', 'sign-in', 'unauthorized',
    ],
    weight: 4,
  },
  {
    id: 'finance',
    keywords: [
      '发票', '账单', '付款', '收款', '报销', '结算', '金额', '转账', '对账', '合同金额',
      '续费', '扣款', '订单', '退款', '预算', '打款', '银行', '增值税',
      'invoice', 'payment', 'billing', 'receipt', 'refund', 'subscription', 'order confirmation',
    ],
    weight: 3,
  },
  {
    id: 'meeting',
    keywords: [
      '会议', '日程', '邀约', '议程', '腾讯会议', '飞书会议', 'zoom', 'teams', '会议室',
      '参会', '纪要', '同步会', '评审会', '面谈', '预约',
      'meeting', 'calendar', 'invite', 'agenda', 'schedule', 'webinar',
    ],
    weight: 3,
  },
  {
    id: 'promo',
    keywords: [
      '退订', '取消订阅', '优惠券', '限时折扣', '促销', '特惠', '周报精选', '订阅更新',
      '新品上线', '立即抢购', '免费领取', '双十一', '618', '营销',
      'unsubscribe', 'newsletter', 'promotion', 'discount', 'sale', 'web version', 'view in browser',
    ],
    weight: 2.5,
  },
  {
    id: 'notice',
    keywords: [
      '通知', '公告', '制度', '放假', '维护', '升级', '变更通知', '全员', '温馨提示',
      '政策调整', '版本发布', '系统维护', '运维', 'hr通知',
      'announcement', 'notice', 'maintenance', 'policy update', 'release notes',
    ],
    weight: 2.2,
  },
  {
    id: 'work',
    keywords: [
      '项目', '需求', '方案', '评审', '上线', '进度', '接口', '联调', 'bug', '测试',
      '交付', '汇报', '周报', '日报', '文档', '排期', '客户', '合作', '附件', '请查收',
      'project', 'deadline', 'review', 'deliverable', 'milestone', 'sprint', 'proposal', 'report',
    ],
    weight: 2,
  },
];

const URGENT_KEYWORDS = [
  '紧急', '加急', '立刻', '马上', '尽快', '今天内', '今日内', '截止', '逾期', '故障', '告警',
  'p0', 'p1', '严重', '急需', '请务必', '过期', '失效', '最后期限',
  'urgent', 'asap', 'immediately', 'critical', 'blocker', 'action required', 'due today', 'overdue',
];

const HIGH_KEYWORDS = [
  '重要', '请确认', '请审批', '请回复', '请查收', '明天前', '本周五', '待确认', '需要您',
  '签字', '验收', '安排', '付款', '发票', '面试', 'offer',
  'important', 'please confirm', 'please review', 'approval', 'deadline', 'follow up',
];

const LOW_KEYWORDS = [
  '退订', 'unsubscribe', 'newsletter', '优惠', '折扣', '广告', '推广', '自动发送', '勿回复', 'no-reply', 'noreply',
];

const ACTION_TRIGGER_RE = /(?:请(?:您|各位|务必|帮忙|尽快|于|在)?|需要(?:您|我们)?|麻烦(?:您)?|务必|记得|安排|确认|提交|发送|提供|核对|审批|签署|参加|完成|回复|处理|准备|更新|please|kindly|need you to|action required|remember to|submit|confirm|review|send|complete|reply|approve)/i;

const DEADLINE_RE = /(?:\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?(?:\s*\d{1,2}:\d{2})?(?:\s*前)?|\d{1,2}月\d{1,2}日(?:\s*[上下]午)?(?:\s*\d{1,2}:\d{2})?(?:\s*前)?|(?:今天|今日|明天|明日|后天|本周[一二三四五六日天]|下周[一二三四五六日天]|月底|本月底)(?:\s*[上下]午|\s*\d{1,2}:\d{2})?(?:\s*[之以]?前)?|(?:by|before|due)\s+(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|eod|\d{1,2}[-/]\d{1,2}))/i;

function splitSentences(text) {
  const cleaned = cleanEmailText(text, { stripQuotes: true });
  if (!cleaned) return [];
  return cleaned
    .split(/(?<=[。！？!?；;\n])|(?<=\.)\s+(?=[A-Z0-9\u4e00-\u9fff])/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 6 && !/^[-=_*]{3,}$/.test(s));
}

function tokenizeKeywords(text) {
  const tokens = new Set();
  const cjk = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const seg of cjk) {
    for (let i = 0; i < seg.length - 1; i++) {
      tokens.add(seg.slice(i, i + 2));
    }
  }
  const latin = text.toLowerCase().match(/[a-z0-9]{3,}/g) || [];
  for (const w of latin) tokens.add(w);
  return tokens;
}

function classifyText(subject, senderText, bodyText) {
  const full = `${subject}\n${senderText}\n${bodyText}`.toLowerCase();
  const scores = {};
  for (const rule of CATEGORY_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      const lowerKw = kw.toLowerCase();
      if (subject.toLowerCase().includes(lowerKw)) score += rule.weight * 2.2;
      else if (full.includes(lowerKw)) score += rule.weight;
    }
    scores[rule.id] = score;
  }

  let bestCat = 'work';
  let bestScore = 0;
  for (const [catId, sc] of Object.entries(scores)) {
    if (sc > bestScore) {
      bestScore = sc;
      bestCat = catId;
    }
  }
  if (bestScore === 0) {
    if (/noreply|no-reply|notification|service@|support@/i.test(senderText)) {
      bestCat = 'notice';
    } else {
      bestCat = 'personal';
    }
  }

  // Priority scoring
  let urgentHits = 0;
  let highHits = 0;
  let lowHits = 0;
  for (const kw of URGENT_KEYWORDS) {
    if (full.includes(kw.toLowerCase())) urgentHits++;
  }
  for (const kw of HIGH_KEYWORDS) {
    if (full.includes(kw.toLowerCase())) highHits++;
  }
  for (const kw of LOW_KEYWORDS) {
    if (full.includes(kw.toLowerCase())) lowHits++;
  }

  let priority = 'normal';
  if (bestCat === 'promo' || (lowHits >= 2 && urgentHits === 0)) {
    priority = 'low';
  } else if (urgentHits >= 1 || (bestCat === 'security' && /异常|警告|unauthorized|alert/i.test(full))) {
    priority = 'urgent';
  } else if (highHits >= 1 || bestCat === 'finance' || bestCat === 'meeting') {
    priority = 'high';
  }

  return { category: bestCat, priority };
}

function extractTodos(sentences) {
  const todos = [];
  const seen = new Set();

  for (const sentence of sentences) {
    if (sentence.length > 180) continue;
    const hasAction = ACTION_TRIGGER_RE.test(sentence);
    const ddlMatch = DEADLINE_RE.exec(sentence);
    if (!hasAction && !ddlMatch) continue;
    if (/^(?:祝好|此致|敬礼|谢谢|感谢|best regards|regards|thanks)/i.test(sentence)) continue;

    const cleanTodo = sentence
      .replace(/^[•·\-\d.、\s]+/, '')
      .replace(/[。；;]+$/, '')
      .trim();
    if (cleanTodo.length < 5 || seen.has(cleanTodo)) continue;
    seen.add(cleanTodo);
    todos.push({
      text: cleanTodo,
      deadline: ddlMatch ? ddlMatch[0].trim() : '',
      done: false,
    });
    if (todos.length >= 6) break;
  }

  return todos;
}

function buildQuickReplies(category, todos, subject) {
  if (category === 'promo' || category === 'security') {
    return [
      { label: '已阅归档', text: '已收到相关通知，知悉，谢谢。' },
      { label: '暂不需要', text: '您好，暂时不需要此项服务，感谢您的来信。' },
    ];
  }
  if (category === 'meeting') {
    return [
      { label: '确认参会', text: `您好，关于「${subject || '会议安排'}」我已收到，届时将准时参加。` },
      { label: '申请改期', text: '您好，该时间段我已有其他安排，请问是否可以调整会议时间？谢谢。' },
      { label: '先发议程', text: '收到，请问本次会议是否有相关背景资料或议程可以先同步一下？' },
    ];
  }
  if (category === 'finance') {
    return [
      { label: '已收到待核对', text: '您好，账单/发票信息已收到，我们将尽快核对并推进后续流程。' },
      { label: '补充信息', text: '您好，麻烦提供一下对应的开票信息或合同编号，以便我们进一步处理。' },
    ];
  }
  if (todos.length > 0) {
    return [
      { label: '收到并推进', text: '您好，邮件已收到，相关事项我们正在按计划推进，有进展会及时同步。' },
      { label: '确认截止时间', text: `收到，我们会尽量在${todos[0].deadline || '约定时间'}前完成并向您反馈。` },
      { label: '约时间沟通', text: '感谢说明，部分细节希望进一步对齐，方便的话我们可以约个简短电话/会议沟通。' },
    ];
  }
  return [
    { label: '礼貌已阅', text: '您好，邮件内容已收到，感谢您的同步！' },
    { label: '需要细节', text: '您好，已了解基本情况，能否补充一下更具体的背景或下一步计划？谢谢。' },
  ];
}

/**
 * Fully offline deterministic email analyzer (works without any API key).
 */
export function analyzeEmailLocally(email, { mode = 'brief' } = {}) {
  const subject = (email?.subject || '').trim();
  const sender = `${email?.sender || ''} ${email?.senderEmail || ''}`.trim();
  const bodyText = cleanEmailText(email?.bodyText || '', { stripQuotes: true });
  const sentences = splitSentences(bodyText);
  const subjectTokens = tokenizeKeywords(subject);

  const { category, priority } = classifyText(subject, sender, bodyText);
  const todos = extractTodos(sentences);

  // Score sentences for summary & key points
  const scored = sentences.map((text, idx) => {
    let score = 0;
    if (idx === 0) score += 2.5;
    if (idx <= 2) score += 1.5;
    if (idx === sentences.length - 1) score += 0.5;

    const tokens = tokenizeKeywords(text);
    for (const t of subjectTokens) {
      if (tokens.has(t)) score += 1.4;
    }

    if (ACTION_TRIGGER_RE.test(text)) score += 2.0;
    if (DEADLINE_RE.test(text)) score += 2.2;
    if (/[¥￥$€]\s*\d+|\d+%|\d{4}[-/年]\d{1,2}/.test(text)) score += 1.5;
    if (/总结|结论|核心|重点|注意|建议|通知|决定|结果|summary|conclusion|note/i.test(text)) score += 1.8;
    if (text.length < 12 || text.length > 160) score -= 1.0;
    if (/^(?:您好|你好|各位好|hi|hello|dear|此致|敬礼|祝好|谢谢|best regards)/i.test(text) && text.length < 28) {
      score -= 3;
    }

    return { text, idx, score };
  });

  const maxPoints = mode === 'detailed' ? 6 : 4;
  const ranked = [...scored]
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .filter((item) => item.score > -1);

  const keyPoints = [];
  const usedIdx = new Set();
  for (const item of ranked) {
    const cleanedPt = item.text.replace(/^[•·\-\d.、\s]+/, '').trim();
    if (cleanedPt.length < 6) continue;
    if (keyPoints.some((existing) => existing.includes(cleanedPt) || cleanedPt.includes(existing))) {
      continue;
    }
    keyPoints.push(cleanedPt);
    usedIdx.add(item.idx);
    if (keyPoints.length >= maxPoints) break;
  }

  if (!keyPoints.length && bodyText) {
    keyPoints.push(bodyText.slice(0, 120) + (bodyText.length > 120 ? '...' : ''));
  }

  let tldr = '';
  if (keyPoints.length > 0) {
    tldr = keyPoints[0];
    if (subject && !tldr.includes(subject.slice(0, 8))) {
      tldr = `【${subject}】${tldr}`;
    }
  } else if (subject) {
    tldr = `关于「${subject}」的邮件通知（正文内容较短）。`;
  } else {
    tldr = '未能提取到足够的正文内容，请检查当前页面是否已打开邮件详情。';
  }

  if (mode === 'todos' && todos.length) {
    tldr = `共识别到 ${todos.length} 项待办事项：${todos[0].text}`;
  }

  const replySuggestions = buildQuickReplies(category, todos, subject);

  return {
    engine: 'local',
    modelLabel: '本地智能引擎',
    mode,
    tldr,
    keyPoints,
    todos,
    category,
    priority,
    replySuggestions,
    raw: '',
  };
}

/**
 * Fast inbox row classifier used when scanning the email list without an API key.
 */
export function classifyInboxItemLocally(item) {
  const { category, priority } = classifyText(
    item?.subject || '',
    `${item?.sender || ''} ${item?.senderEmail || ''}`,
    item?.snippet || ''
  );
  return {
    ...item,
    category,
    priority,
  };
}
