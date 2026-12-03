import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildEmailKey,
  cleanEmailText,
  escapeHtml,
  highlightTextToHtml,
  isSafeImageUrl,
  isSafeLinkUrl,
  linkifyTextToHtml,
  sanitizeEmailHtml,
  stripInvalidText,
} from '../src/shared/sanitizer.js';

test('buildEmailKey generates deterministic hash keys from email metadata', () => {
  const k1 = buildEmailKey({
    provider: 'qq',
    subject: '周报汇总',
    senderEmail: 'alice@qq.com',
    bodyText: '请查收本周项目进展。',
  });
  const k2 = buildEmailKey({
    provider: 'qq',
    subject: '周报汇总',
    senderEmail: 'alice@qq.com',
    bodyText: '请查收本周项目进展。',
  });
  const k3 = buildEmailKey({
    provider: 'netease',
    subject: '另一封邮件',
    senderEmail: 'bob@163.com',
    bodyText: '不同内容',
  });

  assert.match(k1, /^mail_/);
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
});

test('escapeHtml escapes XSS characters safely', () => {
  const input = `<script>alert("xss")</script> & 'test'`;
  const escaped = escapeHtml(input);
  assert.equal(escaped, '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;test&#39;');
});

test('cleanEmailText strips quoted reply chains when stripQuotes=true', () => {
  const raw = [
    '您好，本周五前请确认最终报价单。',
    '',
    '谢谢！',
    '',
    '------------------ 原始邮件 ------------------',
    '发件人: 张三 <zhangsan@example.com>',
    '> 之前的旧内容',
  ].join('\n');

  const stripped = cleanEmailText(raw, { stripQuotes: true });
  assert.match(stripped, /本周五前请确认最终报价单/);
  assert.doesNotMatch(stripped, /之前的旧内容/);
  assert.doesNotMatch(stripped, /原始邮件/);

  const kept = cleanEmailText(raw, { stripQuotes: false });
  assert.match(kept, /原始邮件/);
});

test('highlightTextToHtml escapes HTML, linkifies URLs, and highlights dates, money, and codes', () => {
  const input = '请于 2026年12月15日 前支付 ¥1,280.00，验证码: AB1234，详情 (https://example.com/pay). <img src=x onerror=alert(1)>';
  const html = highlightTextToHtml(input);

  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<mark class="hl-date">2026年12月15日<\/mark>/);
  assert.match(html, /<mark class="hl-money">¥1,280\.00<\/mark>/);
  assert.match(html, /<mark class="hl-code">验证码: AB1234<\/mark>/);
  assert.match(
    html,
    /\(<a href="https:\/\/example\.com\/pay" target="_blank" rel="noopener noreferrer" class="reader-link hl-url">https:\/\/example\.com\/pay<\/a>\)\./
  );

  const plainLinked = linkifyTextToHtml('访问 https://mail.qq.com/，获取详情');
  assert.match(
    plainLinked,
    /<a href="https:\/\/mail\.qq\.com\/" target="_blank" rel="noopener noreferrer" class="reader-link">https:\/\/mail\.qq\.com\/<\/a>，获取详情/
  );
});

test('isSafeLinkUrl and isSafeImageUrl allow safe protocols and block dangerous schemes', () => {
  assert.equal(isSafeLinkUrl('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(isSafeLinkUrl('mailto:hr@company.com'), 'mailto:hr@company.com');
  assert.equal(isSafeLinkUrl('javascript:alert(1)'), '');
  assert.equal(isSafeLinkUrl('vbscript:msgbox(1)'), '');
  assert.equal(isSafeLinkUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(isSafeLinkUrl('file:///C:/Windows/win.ini'), '');

  assert.equal(isSafeImageUrl('https://cdn.example.com/banner.png'), 'https://cdn.example.com/banner.png');
  assert.equal(isSafeImageUrl('data:image/png;base64,iVBORw0KGgo='), 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(isSafeImageUrl('data:image/svg+xml;base64,PHN2Zz4='), '');
  assert.equal(isSafeImageUrl('cid:logo@example.com'), '');
  assert.equal(isSafeImageUrl('javascript:alert(1)'), '');
});

test('sanitizeEmailHtml keeps safe images and clickable links while stripping XSS, tracking pixels, and quotes', () => {
  const rawHtml = [
    '<script>evil()</script>',
    '<p style="color:red" onclick="steal()">请点击 <a href="https://example.com/confirm" onclick="evil()">确认订单</a> 或 <a href="javascript:alert(1)">危险文本</a>。</p>',
    '<p><img src="https://cdn.example.com/photo.jpg" alt="商品图" onerror="xss()" /></p>',
    '<p><img src="data:image/svg+xml;base64,PHN2Zz4=" alt="badsvg" /></p>',
    '<img src="https://track.example.com/pixel.gif" width="1" height="1" alt="tracker" />',
    '<div class="gmail_quote"><div>旧回复引用内容</div></div>',
  ].join('');

  const withImages = sanitizeEmailHtml(rawHtml, { showImages: true, highlight: true, stripQuotes: true });
  assert.doesNotMatch(withImages, /<script|onclick=|onerror=|style=|javascript:|data:image\/svg\+xml/);
  assert.doesNotMatch(withImages, /track\.example\.com\/pixel\.gif/);
  assert.doesNotMatch(withImages, /旧回复引用内容/);
  assert.match(
    withImages,
    /<a href="https:\/\/example\.com\/confirm" target="_blank" rel="noopener noreferrer" class="reader-link">确认订单<\/a>/
  );
  assert.match(withImages, /危险文本/);
  assert.match(
    withImages,
    /<img src="https:\/\/cdn\.example\.com\/photo\.jpg" alt="商品图" class="reader-img" loading="lazy" referrerpolicy="no-referrer" \/>/
  );

  const withoutImages = sanitizeEmailHtml(rawHtml, { showImages: false, stripQuotes: false });
  assert.doesNotMatch(withoutImages, /<img/);
  assert.match(withoutImages, /旧回复引用内容/);
  assert.match(withoutImages, /href="https:\/\/example\.com\/confirm"/);
});

test('stripInvalidText skips PUA icon glyphs, replacement chars, control chars, and lone surrogates', () => {
  const loneHigh = String.fromCharCode(0xd800);
  const loneLow = String.fromCharCode(0xdc00);
  const dirty = `\uE711Outlook\uF2B7\uFFFD正文\u200B测试${loneHigh}A${loneLow}\x00\x07完成`;
  const cleaned = stripInvalidText(dirty);
  assert.equal(cleaned, 'Outlook正文测试A完成');
  assert.equal(cleanEmailText(dirty), 'Outlook正文测试A完成');
});
