import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeEmailLocally, classifyInboxItemLocally } from '../src/shared/local-analyzer.js';

test('analyzeEmailLocally extracts TL;DR, keyPoints, todos with deadlines, and finance/urgent classification', () => {
  const email = {
    subject: '【紧急】12月服务器账单与发票核对通知',
    sender: '财务部',
    senderEmail: 'finance@vendor.com',
    bodyText: [
      '您好，',
      '本月云服务账单金额为 ¥12,500.00，请务必于 2026年12月5日 前完成对账并确认付款。',
      '请将增值税开票信息发送至 finance@vendor.com，以免影响下月服务续费。',
      '如有疑问请尽快回复本邮件。',
    ].join('\n'),
  };

  const res = analyzeEmailLocally(email, { mode: 'brief' });
  assert.equal(res.engine, 'local');
  assert.equal(res.category, 'finance');
  assert.equal(res.priority, 'urgent');
  assert.ok(res.tldr.length > 10);
  assert.ok(res.keyPoints.length >= 2);
  assert.ok(res.todos.length >= 1);
  assert.equal(res.todos[0].deadline, '2026年12月5日 前');
  assert.ok(res.replySuggestions.length >= 2);
});

test('analyzeEmailLocally supports English emails and meeting classification', () => {
  const email = {
    subject: 'Project Sync Meeting Invitation & Agenda',
    sender: 'Alice Wang',
    senderEmail: 'alice@corp.com',
    bodyText: [
      'Hi team,',
      'Please review the attached agenda before tomorrow.',
      'We will discuss the Q1 release schedule in the Zoom meeting.',
      'Action required: submit your status update by Friday.',
    ].join('\n'),
  };

  const res = analyzeEmailLocally(email, { mode: 'todos' });
  assert.equal(res.category, 'meeting');
  assert.equal(res.priority, 'urgent');
  assert.ok(res.todos.some((t) => /submit|review/i.test(t.text)));
});

test('classifyInboxItemLocally identifies promo newsletters as low priority', () => {
  const item = {
    subject: '限时折扣！双十二会员专享优惠券',
    sender: '商城精选 <noreply@shop.example.com>',
    snippet: '点击立即抢购，如不希望继续接收请点击退订 unsubscribe。',
  };

  const classified = classifyInboxItemLocally(item);
  assert.equal(classified.category, 'promo');
  assert.equal(classified.priority, 'low');
});
