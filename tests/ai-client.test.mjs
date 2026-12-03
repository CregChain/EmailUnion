import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSummaryMessages,
  normalizeBaseUrl,
  parseSSEChunk,
  parseSummaryResponse,
  stripThinkTags,
  summarizeEmailWithAI,
} from '../src/shared/ai-client.js';

test('stripThinkTags removes closed and unclosed reasoning blocks', () => {
  assert.equal(stripThinkTags('<think>internal</think>最终结论'), '最终结论');
  assert.equal(stripThinkTags('前缀<think>partial reasoning'), '前缀');
});

test('normalizeBaseUrl appends /chat/completions cleanly', () => {
  assert.equal(normalizeBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1/chat/completions');
  assert.equal(
    normalizeBaseUrl('https://api.openai.com/v1/chat/completions'),
    'https://api.openai.com/v1/chat/completions'
  );
});

test('parseSSEChunk handles split chunks across boundaries', () => {
  const state = { buffer: '' };
  const p1 = parseSSEChunk('data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: {"choi', state);
  assert.deepEqual(p1.deltas, ['你好']);
  assert.equal(p1.done, false);

  const p2 = parseSSEChunk('ces":[{"delta":{"content":"，世界"}}]}\n\ndata: [DONE]\n', state);
  assert.deepEqual(p2.deltas, ['，世界']);
  assert.equal(p2.done, true);
});

test('parseSummaryResponse parses structured markdown output and handles missing sections gracefully', () => {
  const raw = [
    '<think>reasoning...</think>',
    '## 一句话总结',
    '客户希望下周三前完成接口联调与测试验收。',
    '',
    '## 核心要点',
    '- 接口文档已更新至 v2.1',
    '- 需要补充错误码说明',
    '',
    '## 待办事项',
    '- 完成订单接口联调 [截止: 下周三 18:00]',
    '',
    '## 分类与优先级',
    '分类: 工作项目',
    '优先级: 重要',
    '',
    '## 快捷回复建议',
    '- 【确认排期】收到，我们将在下周三前完成联调并同步测试结果。',
  ].join('\n');

  const parsed = parseSummaryResponse(raw);
  assert.equal(parsed.engine, 'api');
  assert.equal(parsed.tldr, '客户希望下周三前完成接口联调与测试验收。');
  assert.deepEqual(parsed.keyPoints, ['接口文档已更新至 v2.1', '需要补充错误码说明']);
  assert.equal(parsed.todos.length, 1);
  assert.equal(parsed.todos[0].text, '完成订单接口联调');
  assert.equal(parsed.todos[0].deadline, '下周三 18:00');
  assert.equal(parsed.category, 'work');
  assert.equal(parsed.priority, 'high');
  assert.equal(parsed.replySuggestions[0].label, '确认排期');
});

test('summarizeEmailWithAI streams SSE response with mock fetch', async () => {
  const sseBody = [
    'data: {"choices":[{"delta":{"content":"## 一句话总结\\n测试流式总结。\\n"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"## 核心要点\\n- 要点A\\n"}}]}\n\n',
    'data: [DONE]\n\n',
  ].join('');

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sseBody.slice(0, 40)));
      controller.enqueue(encoder.encode(sseBody.slice(40)));
      controller.close();
    },
  });

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: stream,
  });

  const deltas = [];
  const email = { subject: '测试', sender: 'Tester', bodyText: '这是一封测试邮件正文。' };
  const msgs = buildSummaryMessages(email, { mode: 'brief' });
  assert.equal(msgs.length, 2);

  const res = await summarizeEmailWithAI(
    email,
    { apiBaseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', model: 'test-model' },
    {
      fetchImpl: mockFetch,
      onDelta: (d) => deltas.push(d),
    }
  );

  assert.ok(deltas.length >= 2);
  assert.equal(res.tldr, '测试流式总结。');
  assert.deepEqual(res.keyPoints, ['要点A']);
});
