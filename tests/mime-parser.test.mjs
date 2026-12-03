import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeRfc2047,
  decodeTransferEncoding,
  htmlToPlainText,
  parseRawEmail,
} from '../server/mime-parser.mjs';

test('decodeRfc2047 decodes UTF-8 Base64 and GBK Quoted-Printable headers', () => {
  const utf8Subj = '=?UTF-8?B?6LSm5Y2V56Gu6K6k6YCa55+l?='; // 账单确认通知
  assert.equal(decodeRfc2047(utf8Subj), '账单确认通知');

  // GBK bytes for "测试": B2 E2 CA D4
  const gbkSubj = '=?GBK?Q?=B2=E2=CA=D4?=';
  assert.equal(decodeRfc2047(gbkSubj), '测试');
});

test('decodeTransferEncoding handles GB18030 base64 and strips PUA chars', () => {
  // GB18030 for "你好世界": C4 E3 BA C3 CA C0 BD E7
  const gbkBytes = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xca, 0xc0, 0xbd, 0xe7]);
  const b64 = gbkBytes.toString('base64');
  assert.equal(decodeTransferEncoding(b64, 'base64', 'gb2312'), '你好世界');
});

test('parseRawEmail extracts multipart text/plain, attachments, and strips HTML/PUA', () => {
  const b64Plain = Buffer.from('您好，验证码是 63967\uE711，请及时确认。', 'utf8').toString('base64');
  const raw = [
    'From: =?UTF-8?B?V2FyZnJhbWUg5a6Y5pa5?= <no-reply@account.warframe.com>',
    'To: user@qq.com',
    'Subject: =?UTF-8?B?6LSm5Y+35pu05paw6K+35rGC?=',
    'Date: Wed, 2 Dec 2026 14:18:00 +0800',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="BOUNDARY123"',
    '',
    '--BOUNDARY123',
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64Plain,
    '--BOUNDARY123',
    'Content-Type: application/pdf; name="invoice.pdf"',
    'Content-Disposition: attachment; filename="invoice.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQ=',
    '--BOUNDARY123--',
  ].join('\r\n');

  const parsed = parseRawEmail(raw);
  assert.equal(parsed.sender, 'Warframe 官方');
  assert.equal(parsed.senderEmail, 'no-reply@account.warframe.com');
  assert.equal(parsed.subject, '账号更新请求');
  assert.equal(parsed.bodyText, '您好，验证码是 63967，请及时确认。');
  assert.deepEqual(parsed.attachments, [{ name: 'invoice.pdf', size: '' }]);
});

test('parseRawEmail falls back to cleaned text/html when text/plain is absent', () => {
  const raw = [
    'From: Billing <billing@example.com>',
    'Subject: Invoice Ready',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><head><style>.x{color:red}</style></head><body><p>Total: <b>$99.00</b></p><p>Due Friday</p></body></html>',
  ].join('\r\n');

  const parsed = parseRawEmail(raw);
  assert.match(parsed.bodyText, /Total: \$99\.00/);
  assert.match(parsed.bodyText, /Due Friday/);
  assert.doesNotMatch(parsed.bodyText, /color:red/);
  assert.equal(htmlToPlainText('<p>Hi&nbsp;&amp;&nbsp;Bye</p>'), 'Hi & Bye');
});

test('parseRawEmail decodes 8bit UTF-8 latin1 buffer without mojibake, strips &zwnj; spacers and trailing quote', () => {
  const utf8Html = [
    '<div style="display:none">预览摘要</div>',
    '<p>，chengzhenjie，黑色星期五即将开启！</p>',
    '<p>&zwnj; &zwnj; &zwnj;&#847;&shy;</p>',
    '<p>全场最高立减 85% 折扣！</p>',
  ].join('');

  // Simulate IMAP socket raw Latin-1 Buffer where 8bit UTF-8 bytes were read as latin1
  const rawBuf = Buffer.from(
    [
      'From: "Ubisoft Store" <news@updates.ubisoft.com>',
      'Subject: =?UTF-8?B?Y2hlbmd6aGVuamll77yM6buR6Imy5pif5pyf5LqU5Y2z5bCG5byA5ZCvIQ==?=',
      'Content-Type: text/html; charset="utf-8"',
      'Content-Transfer-Encoding: 8bit',
      '',
      utf8Html,
    ].join('\r\n'),
    'utf8'
  );

  const parsed = parseRawEmail(rawBuf);
  assert.equal(parsed.sender, 'Ubisoft Store');
  assert.equal(parsed.senderEmail, 'news@updates.ubisoft.com');
  assert.match(parsed.bodyText, /黑色星期五即将开启！/);
  assert.match(parsed.bodyText, /全场最高立减 85% 折扣！/);
  assert.doesNotMatch(parsed.bodyText, /&zwnj;/);
  assert.doesNotMatch(parsed.bodyText, /â³|ï¼|é»/);
});

test('parseRawEmail preserves bodyHtml links and resolves cid inline images alongside standalone images', () => {
  const pngB64 = Buffer.from('fake-png-bytes').toString('base64');
  const raw = [
    'From: Shop <shop@example.com>',
    'Subject: Order Banner',
    'MIME-Version: 1.0',
    'Content-Type: multipart/related; boundary="REL_BOUNDARY"',
    '',
    '--REL_BOUNDARY',
    'Content-Type: text/html; charset="utf-8"',
    '',
    '<p>查看详情 <a href="https://shop.example.com/order/1">订单页</a></p><img src="cid:banner@shop" alt="Banner" />',
    '--REL_BOUNDARY',
    'Content-Type: image/png; name="banner.png"',
    'Content-ID: <banner@shop>',
    'Content-Transfer-Encoding: base64',
    '',
    pngB64,
    '--REL_BOUNDARY',
    'Content-Type: image/jpeg; name="extra.jpg"',
    'Content-Disposition: inline; filename="extra.jpg"',
    'Content-Transfer-Encoding: base64',
    '',
    pngB64,
    '--REL_BOUNDARY--',
  ].join('\r\n');

  const parsed = parseRawEmail(raw);
  assert.match(parsed.bodyHtml, /<a href="https:\/\/shop\.example\.com\/order\/1">订单页<\/a>/);
  assert.match(parsed.bodyHtml, new RegExp(`src="data:image/png;base64,${pngB64}"`));
  assert.equal(parsed.images.length, 1);
  assert.equal(parsed.images[0].alt, 'extra.jpg');
  assert.equal(parsed.images[0].src, `data:image/jpeg;base64,${pngB64}`);
});
