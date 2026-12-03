import test from 'node:test';
import assert from 'node:assert/strict';

import { describeCertError, inspectPeerCertificate } from '../server/imap-client.mjs';

test('describeCertError turns OpenSSL verification codes into readable reasons', () => {
  assert.equal(describeCertError('CERT_HAS_EXPIRED'), '证书已过期');
  assert.equal(describeCertError('DEPTH_ZERO_SELF_SIGNED_CERT'), '自签名证书');
  assert.match(describeCertError('SELF_SIGNED_CERT_IN_CHAIN'), /自签名/);
  assert.match(describeCertError('UNABLE_TO_GET_ISSUER_CERT_LOCALLY'), /颁发机构/);
  assert.match(describeCertError('ERR_TLS_CERT_ALTNAME_INVALID'), /域名/);
  assert.equal(describeCertError(''), '证书校验失败');
  assert.match(describeCertError('SOME_NEW_CODE'), /SOME_NEW_CODE/);
});

test('inspectPeerCertificate reports an unverified certificate with its details', () => {
  const socket = {
    authorized: false,
    authorizationError: 'CERT_HAS_EXPIRED',
    getPeerCertificate: () => ({
      subject: { CN: 'imap.example.com', O: 'Example Mail' },
      issuer: { CN: 'Example CA' },
      valid_from: 'Jan  1 00:00:00 2024 GMT',
      valid_to: 'Jan  1 00:00:00 2025 GMT',
      fingerprint256: 'AA:BB:CC',
    }),
  };

  const info = inspectPeerCertificate(socket, 'imap.example.com');
  assert.equal(info.authorized, false);
  assert.equal(info.reason, '证书已过期');
  assert.equal(info.error, 'CERT_HAS_EXPIRED');
  assert.equal(info.host, 'imap.example.com');
  assert.match(info.subject, /imap\.example\.com/);
  assert.match(info.subject, /Example Mail/);
  assert.equal(info.issuer, 'Example CA');
  assert.equal(info.validTo, 'Jan  1 00:00:00 2025 GMT');
  assert.equal(info.fingerprint256, 'AA:BB:CC');
  assert.equal(info.selfSigned, false);
});

test('inspectPeerCertificate flags self-signed certificates and tolerant sockets', () => {
  const selfSigned = inspectPeerCertificate(
    {
      authorized: false,
      authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      getPeerCertificate: () => ({ subject: { CN: 'localhost' }, issuer: { CN: 'localhost' } }),
    },
    'localhost'
  );
  assert.equal(selfSigned.selfSigned, true);
  assert.equal(selfSigned.reason, '自签名证书');

  const trusted = inspectPeerCertificate({ authorized: true, getPeerCertificate: () => ({}) }, 'x');
  assert.equal(trusted.authorized, true);
  assert.equal(trusted.reason, '');
});

test('inspectPeerCertificate tolerates a socket that cannot report its certificate', () => {
  const info = inspectPeerCertificate(
    {
      authorized: false,
      authorizationError: 'CERT_UNTRUSTED',
      getPeerCertificate: () => {
        throw new Error('boom');
      },
    },
    'imap.example.com'
  );
  assert.equal(info.subject, '');
  assert.equal(info.issuer, '');
  assert.equal(info.fingerprint256, '');
  assert.equal(info.reason, '证书不受信任');
});
