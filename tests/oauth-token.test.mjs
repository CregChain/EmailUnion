import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTokenEndpoint, requestOAuthToken } from '../server/oauth-token.mjs';

const MS = 'https://login.microsoftonline.com';
const GOOGLE = 'https://oauth2.googleapis.com/token';

test('buildTokenEndpoint only targets whitelisted provider endpoints', () => {
  assert.equal(buildTokenEndpoint('microsoft', 'common'), `${MS}/common/oauth2/v2.0/token`);
  assert.equal(buildTokenEndpoint('microsoft', 'organizations'), `${MS}/organizations/oauth2/v2.0/token`);
  assert.equal(
    buildTokenEndpoint('microsoft', '8eaef023-2b34-4be6-b9ba-9a0f0a2c9b4a'),
    `${MS}/8eaef023-2b34-4be6-b9ba-9a0f0a2c9b4a/oauth2/v2.0/token`
  );
  assert.equal(buildTokenEndpoint('google'), GOOGLE);
});

test('buildTokenEndpoint rejects path traversal, unknown providers and empty tenants', () => {
  const safe = `${MS}/common/oauth2/v2.0/token`;
  assert.equal(buildTokenEndpoint('microsoft', ''), safe);
  assert.equal(buildTokenEndpoint('microsoft', '   '), safe);
  assert.equal(buildTokenEndpoint('microsoft', 'evil.example/../x'), safe);
  assert.equal(buildTokenEndpoint('microsoft', '../../etc/passwd'), safe);
  assert.equal(buildTokenEndpoint('microsoft', 'common?x=1'), safe);
  assert.equal(buildTokenEndpoint('microsoft', 'common#frag'), safe);

  // Unknown / missing provider falls back to Microsoft rather than an arbitrary URL
  assert.equal(buildTokenEndpoint('', 'common'), safe);
  assert.equal(buildTokenEndpoint('attacker.example', 'common'), safe);
});

test('requestOAuthToken posts a form body and returns status + parsed body', async () => {
  const calls = [];
  const result = await requestOAuthToken(
    { provider: 'microsoft', tenant: 'common', form: 'grant_type=authorization_code&code=abc' },
    {
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return { ok: true, status: 200, json: async () => ({ access_token: 'at_1' }) };
      },
    }
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${MS}/common/oauth2/v2.0/token`);
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.equal(calls[0].opts.body, 'grant_type=authorization_code&code=abc');
  assert.deepEqual(result, { status: 200, ok: true, body: { access_token: 'at_1' } });
});

test('requestOAuthToken routes Google token requests to oauth2.googleapis.com', async () => {
  const calls = [];
  await requestOAuthToken(
    { provider: 'google', form: 'grant_type=authorization_code&code=g' },
    {
      fetchImpl: async (url, opts) => {
        calls.push({ url, body: opts.body });
        return { ok: true, status: 200, json: async () => ({ access_token: 'g_at' }) };
      },
    }
  );

  assert.equal(calls[0].url, GOOGLE);
  assert.equal(calls[0].body, 'grant_type=authorization_code&code=g');
});

test('requestOAuthToken returns error bodies instead of throwing', async () => {
  const result = await requestOAuthToken(
    { form: 'grant_type=refresh_token' },
    {
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        json: async () => ({ error: 'invalid_grant', error_description: 'AADSTS70000: revoked' }),
      }),
    }
  );

  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.body.error, 'invalid_grant');
});

test('requestOAuthToken rejects empty forms and propagates network failures', async () => {
  await assert.rejects(
    () => requestOAuthToken({ form: '   ' }, { fetchImpl: async () => ({}) }),
    /缺少 OAuth 令牌请求参数/
  );

  await assert.rejects(
    () =>
      requestOAuthToken(
        { form: 'a=1' },
        {
          fetchImpl: async () => {
            throw new Error('getaddrinfo ENOTFOUND');
          },
        }
      ),
    /ENOTFOUND/
  );
});

test('requestOAuthToken tolerates a non-JSON response body', async () => {
  const result = await requestOAuthToken(
    { form: 'a=1' },
    {
      fetchImpl: async () => ({
        ok: false,
        status: 502,
        json: async () => {
          throw new Error('not json');
        },
      }),
    }
  );

  assert.equal(result.status, 502);
  assert.deepEqual(result.body, {});
});
