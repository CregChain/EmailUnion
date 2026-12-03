import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  buildAuthorizeUrl,
  createCodeChallenge,
  createOAuthState,
  createPkceVerifier,
  decodeIdTokenPayload,
  exchangeCodeForTokens,
  humanizeAuthError,
  isTokenExpired,
  parseOAuthRedirect,
  refreshOAuthToken,
  resolveAccessToken,
  signInWithOAuth,
} from '../src/shared/oauth.js';
import {
  clearOAuthTokens,
  deleteOAuthToken,
  getOAuthToken,
  getOAuthTokens,
  saveOAuthToken,
} from '../src/shared/storage.js';
import { OAUTH_PROVIDERS } from '../src/shared/constants.js';

const REDIRECT_URI = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/';

function toBase64Url(value) {
  return Buffer.from(value, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function makeIdToken(claims) {
  const header = toBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = toBase64Url(JSON.stringify(claims));
  return `${header}.${payload}.signature-not-verified`;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

beforeEach(async () => {
  await clearOAuthTokens();
});

test('PKCE verifier and challenge follow RFC 7636', async () => {
  const verifier = createPkceVerifier();
  assert.equal(verifier.length, 64);
  assert.match(verifier, /^[A-Za-z0-9\-_]+$/);

  const challenge = await createCodeChallenge(verifier);
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.equal(challenge, expected);
  assert.match(challenge, /^[A-Za-z0-9\-_]+$/);
  assert.notEqual(createPkceVerifier(), verifier, 'verifiers must be random');
  assert.equal(createOAuthState().length, 24);
});

test('buildAuthorizeUrl requests a code with S256, offline_access and account picker', () => {
  const url = buildAuthorizeUrl({
    providerId: 'microsoft',
    clientId: 'client-123',
    tenant: 'organizations',
    redirectUri: REDIRECT_URI,
    state: 'state-abc',
    codeChallenge: 'challenge-xyz',
    loginHint: 'me@outlook.com',
  });

  assert.ok(url.startsWith('https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?'));
  const params = new URL(url).searchParams;
  assert.equal(params.get('client_id'), 'client-123');
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('redirect_uri'), REDIRECT_URI);
  assert.equal(params.get('code_challenge'), 'challenge-xyz');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('prompt'), 'select_account');
  assert.equal(params.get('login_hint'), 'me@outlook.com');

  const scope = params.get('scope');
  assert.ok(scope.includes('offline_access'));
  assert.ok(scope.includes('https://graph.microsoft.com/Mail.ReadWrite'));
  assert.deepEqual(scope.split(' '), OAUTH_PROVIDERS.microsoft.scopes);
});

test('unsafe tenant values fall back to the default tenant', () => {
  const url = buildAuthorizeUrl({
    clientId: 'c',
    tenant: 'evil.example/../@x',
    redirectUri: REDIRECT_URI,
    state: 's',
    codeChallenge: 'c',
  });
  assert.ok(url.startsWith('https://login.microsoftonline.com/common/oauth2/v2.0/authorize?'));
});

test('parseOAuthRedirect reads success and error callbacks', () => {
  const ok = parseOAuthRedirect(`${REDIRECT_URI}?code=the-code&state=the-state`);
  assert.deepEqual(ok, { code: 'the-code', state: 'the-state', error: '', errorDescription: '' });

  const failed = parseOAuthRedirect(
    `${REDIRECT_URI}?error=access_denied&error_description=User%20cancelled`
  );
  assert.equal(failed.code, '');
  assert.equal(failed.error, 'access_denied');
  assert.equal(failed.errorDescription, 'User cancelled');

  assert.equal(parseOAuthRedirect('').code, '');
  assert.equal(parseOAuthRedirect(undefined).error, '');
});

test('humanizeAuthError maps common AADSTS codes to actionable hints', () => {
  assert.match(humanizeAuthError('AADSTS50011'), /重定向 URI/);
  assert.match(humanizeAuthError('AADSTS7000218'), /公共客户端/);
  assert.match(humanizeAuthError('AADSTS65001'), /同意/);
  assert.match(humanizeAuthError('AADSTS700016'), /客户端 ID/);
  assert.match(humanizeAuthError('access_denied'), /取消授权/);
  assert.match(humanizeAuthError('invalid_grant'), /重新点击/);
  assert.equal(humanizeAuthError(''), '授权失败，请重试');
});

test('exchangeCodeForTokens posts a form-encoded PKCE exchange and normalizes the record', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, opts });
    return jsonResponse({
      access_token: 'at_1',
      refresh_token: 'rt_1',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid offline_access',
      id_token: makeIdToken({ preferred_username: 'me@outlook.com', name: 'Me', tid: 'tenant-1' }),
    });
  };

  const record = await exchangeCodeForTokens({
    providerId: 'microsoft',
    clientId: 'client-123',
    tenant: 'common',
    code: 'code-1',
    redirectUri: REDIRECT_URI,
    codeVerifier: 'verifier-1',
    fetchImpl: mockFetch,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://login.microsoftonline.com/common/oauth2/v2.0/token');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/x-www-form-urlencoded');

  const body = new URLSearchParams(calls[0].opts.body);
  assert.equal(body.get('grant_type'), 'authorization_code');
  assert.equal(body.get('code'), 'code-1');
  assert.equal(body.get('code_verifier'), 'verifier-1');
  assert.equal(body.get('redirect_uri'), REDIRECT_URI);
  assert.equal(body.get('client_id'), 'client-123');

  assert.equal(record.accessToken, 'at_1');
  assert.equal(record.refreshToken, 'rt_1');
  assert.equal(record.accountEmail, 'me@outlook.com');
  assert.equal(record.accountName, 'Me');
  assert.equal(record.tokenType, 'Bearer');
  assert.ok(record.expiresAt > Date.now(), 'expiry must be in the future');
});

test('token endpoint errors surface as friendly messages', async () => {
  const denied = async () =>
    jsonResponse({ error: 'invalid_grant', error_description: 'AADSTS70000: bad code' }, 400);

  await assert.rejects(
    () =>
      exchangeCodeForTokens({
        clientId: 'c',
        tenant: 'common',
        code: 'x',
        redirectUri: REDIRECT_URI,
        codeVerifier: 'v',
        fetchImpl: denied,
      }),
    /重新点击/
  );

  const noToken = async () => jsonResponse({ expires_in: 100 }, 200);
  await assert.rejects(
    () =>
      exchangeCodeForTokens({
        clientId: 'c',
        tenant: 'common',
        code: 'x',
        redirectUri: REDIRECT_URI,
        codeVerifier: 'v',
        fetchImpl: noToken,
      }),
    /access_token/
  );
});

test('refreshOAuthToken keeps the previous refresh token when the response omits it', async () => {
  const record = {
    providerId: 'microsoft',
    clientId: 'client-123',
    tenant: 'common',
    redirectUri: REDIRECT_URI,
    accessToken: 'old',
    refreshToken: 'rt_keep',
    expiresAt: Date.now() - 1000,
    accountEmail: 'me@outlook.com',
  };

  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, body: new URLSearchParams(opts.body) });
    return jsonResponse({ access_token: 'new', expires_in: 1800, token_type: 'Bearer' });
  };

  const next = await refreshOAuthToken(record, { fetchImpl: mockFetch });
  assert.equal(calls[0].body.get('grant_type'), 'refresh_token');
  assert.equal(calls[0].body.get('refresh_token'), 'rt_keep');
  assert.equal(next.accessToken, 'new');
  assert.equal(next.refreshToken, 'rt_keep');
  assert.equal(next.accountEmail, 'me@outlook.com');
});

test('isTokenExpired honours the refresh skew window', () => {
  const now = 1_700_000_000_000;
  assert.equal(isTokenExpired({ accessToken: 'a', expiresAt: now + 600000 }, { now }), false);
  assert.equal(isTokenExpired({ accessToken: 'a', expiresAt: now + 60000 }, { now }), true);
  assert.equal(isTokenExpired({ accessToken: 'a', expiresAt: 0 }, { now }), false);
  assert.equal(isTokenExpired({ accessToken: '' }, { now }), true);
});

test('resolveAccessToken prefers a valid OAuth record and never calls fetch', async () => {
  await saveOAuthToken('acc_valid', {
    providerId: 'microsoft',
    accessToken: 'stored_tok',
    refreshToken: 'rt',
    expiresAt: Date.now() + 3600_000,
  });

  const res = await resolveAccessToken(
    { id: 'acc_valid', accessToken: 'manual_tok' },
    {
      fetchImpl: async () => {
        throw new Error('should not refresh a valid token');
      },
    }
  );
  assert.equal(res.token, 'stored_tok');
  assert.equal(res.source, 'oauth');
});

test('resolveAccessToken refreshes an expired record and persists the new token', async () => {
  await saveOAuthToken('acc_expired', {
    providerId: 'microsoft',
    clientId: 'client-123',
    tenant: 'common',
    accessToken: 'stale_tok',
    refreshToken: 'rt_live',
    expiresAt: Date.now() - 5000,
  });

  let refreshCount = 0;
  const mockFetch = async () => {
    refreshCount += 1;
    return jsonResponse({ access_token: 'fresh_tok', expires_in: 3600 });
  };

  const res = await resolveAccessToken({ id: 'acc_expired' }, { fetchImpl: mockFetch });
  assert.equal(res.token, 'fresh_tok');
  assert.equal(res.source, 'oauth-refreshed');
  assert.equal(refreshCount, 1);

  const stored = await getOAuthToken('acc_expired');
  assert.equal(stored.accessToken, 'fresh_tok');
  assert.equal(stored.refreshToken, 'rt_live');
  assert.ok(stored.expiresAt > Date.now());
});

test('concurrent requests share a single refresh call', async () => {
  await saveOAuthToken('acc_parallel', {
    providerId: 'microsoft',
    clientId: 'client-123',
    tenant: 'common',
    accessToken: 'stale',
    refreshToken: 'rt',
    expiresAt: Date.now() - 1000,
  });

  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 10));
    return jsonResponse({ access_token: 'shared_tok', expires_in: 3600 });
  };

  const results = await Promise.all([
    resolveAccessToken({ id: 'acc_parallel' }, { fetchImpl: mockFetch }),
    resolveAccessToken({ id: 'acc_parallel' }, { fetchImpl: mockFetch }),
    resolveAccessToken({ id: 'acc_parallel' }, { fetchImpl: mockFetch }),
  ]);

  assert.equal(calls, 1);
  assert.deepEqual(
    results.map((r) => r.token),
    ['shared_tok', 'shared_tok', 'shared_tok']
  );
});

test('resolveAccessToken falls back to a manual token when no record exists', async () => {
  const manual = await resolveAccessToken({ id: 'acc_none', accessToken: 'manual_tok' });
  assert.equal(manual.token, 'manual_tok');
  assert.equal(manual.source, 'manual');

  const missing = await resolveAccessToken({ id: '', accessToken: '' });
  assert.equal(missing.token, '');
  assert.equal(missing.source, 'none');
});

test('resolveAccessToken returns a stale token when it cannot refresh and no manual fallback exists', async () => {
  await saveOAuthToken('acc_stale', {
    providerId: 'microsoft',
    clientId: 'c',
    tenant: 'common',
    accessToken: 'only_tok',
    refreshToken: '',
    expiresAt: Date.now() - 1000,
  });

  const res = await resolveAccessToken({ id: 'acc_stale' });
  assert.equal(res.token, 'only_tok');
  assert.equal(res.source, 'oauth-stale');
});

test('OAuth token vault stores, lists and removes records per account', async () => {
  await saveOAuthToken('acc_a', { providerId: 'microsoft', accessToken: 'a' });
  await saveOAuthToken('acc_b', { providerId: 'microsoft', accessToken: 'b' });

  const all = await getOAuthTokens();
  assert.deepEqual(Object.keys(all).sort(), ['acc_a', 'acc_b']);
  assert.equal(all.acc_a.accountId, 'acc_a');

  assert.equal(await deleteOAuthToken('acc_a'), true);
  assert.equal(await deleteOAuthToken('acc_a'), false);
  assert.equal(await getOAuthToken('acc_a'), null);
  assert.equal((await getOAuthToken('acc_b')).accessToken, 'b');

  await clearOAuthTokens();
  assert.deepEqual(await getOAuthTokens(), {});
});

test('decodeIdTokenPayload tolerates malformed tokens', () => {
  assert.deepEqual(decodeIdTokenPayload(''), {});
  assert.deepEqual(decodeIdTokenPayload('not-a-jwt'), {});
  assert.deepEqual(decodeIdTokenPayload('a.!!!.c'), {});
  assert.deepEqual(decodeIdTokenPayload(makeIdToken({ oid: 'oid-1' })), { oid: 'oid-1' });
});

function withChromeStub(stub, fn) {
  const original = globalThis.chrome;
  globalThis.chrome = stub;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (original === undefined) delete globalThis.chrome;
      else globalThis.chrome = original;
    });
}

test('signInWithOAuth runs the full flow and falls back to Graph for the account identity', async () => {
  let launchedUrl = '';
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push(url);
    if (url.includes('/oauth2/v2.0/token')) {
      return jsonResponse({
        access_token: 'at_live',
        refresh_token: 'rt_live',
        expires_in: 3600,
        token_type: 'Bearer',
        id_token: makeIdToken({ tid: 'tenant-1' }),
      });
    }
    if (url.includes('graph.microsoft.com/v1.0/me')) {
      assert.equal(opts.headers.Authorization, 'Bearer at_live');
      return jsonResponse({ mail: 'oneclick@outlook.com', displayName: 'One Click' });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  await withChromeStub(
    {
      identity: {
        getRedirectURL: () => REDIRECT_URI,
        launchWebAuthFlow: ({ url }, cb) => {
          launchedUrl = url;
          const state = new URL(url).searchParams.get('state');
          cb(`${REDIRECT_URI}?code=code_live&state=${state}`);
        },
      },
      runtime: {},
    },
    async () => {
      const record = await signInWithOAuth({
        clientId: 'client-live',
        tenant: 'common',
        loginHint: 'oneclick@outlook.com',
        fetchImpl: mockFetch,
      });

      assert.equal(record.accessToken, 'at_live');
      assert.equal(record.refreshToken, 'rt_live');
      assert.equal(record.accountEmail, 'oneclick@outlook.com');
      assert.equal(record.accountName, 'One Click');
      assert.equal(record.clientId, 'client-live');
      assert.equal(record.redirectUri, REDIRECT_URI);
    }
  );

  const authorize = new URL(launchedUrl);
  assert.equal(authorize.searchParams.get('client_id'), 'client-live');
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authorize.searchParams.get('code_challenge'));
  assert.equal(authorize.searchParams.get('login_hint'), 'oneclick@outlook.com');
  assert.deepEqual(calls.map((u) => (u.includes('/token') ? 'token' : 'me')), ['token', 'me']);
});

test('signInWithOAuth rejects a mismatched state and a cancelled window', async () => {
  await withChromeStub(
    {
      identity: {
        getRedirectURL: () => REDIRECT_URI,
        launchWebAuthFlow: ({ url }, cb) => {
          void url;
          cb(`${REDIRECT_URI}?code=code_x&state=tampered-state`);
        },
      },
      runtime: {},
    },
    async () => {
      await assert.rejects(
        () => signInWithOAuth({ clientId: 'c', fetchImpl: async () => jsonResponse({}) }),
        /state/
      );
    }
  );

  await withChromeStub(
    {
      identity: {
        getRedirectURL: () => REDIRECT_URI,
        launchWebAuthFlow: (_options, cb) => cb(''),
      },
      runtime: {},
    },
    async () => {
      await assert.rejects(
        () => signInWithOAuth({ clientId: 'c', fetchImpl: async () => jsonResponse({}) }),
        /授权窗口已关闭/
      );
    }
  );
});

test('signInWithOAuth reports missing client id and unsupported environments', async () => {
  await assert.rejects(() => signInWithOAuth({ clientId: '  ' }), /客户端/);

  await withChromeStub({ identity: { getRedirectURL: () => REDIRECT_URI }, runtime: {} }, async () => {
    await assert.rejects(
      () => signInWithOAuth({ clientId: 'c' }),
      /chrome\.identity/
    );
  });
});

test('resolveAccessToken surfaces a friendly error when renewal fails without a manual fallback', async () => {
  await saveOAuthToken('acc_broken', {
    providerId: 'microsoft',
    clientId: 'c',
    tenant: 'common',
    accessToken: 'stale',
    refreshToken: 'rt_revoked',
    expiresAt: Date.now() - 1000,
  });

  const revoked = async () => jsonResponse({ error: 'invalid_grant' }, 400);
  await assert.rejects(
    () => resolveAccessToken({ id: 'acc_broken' }, { fetchImpl: revoked }),
    /自动续期失败/
  );

  // With a manual token present the request can still proceed.
  const res = await resolveAccessToken(
    { id: 'acc_broken', accessToken: 'manual_ok' },
    { fetchImpl: revoked }
  );
  assert.equal(res.token, 'manual_ok');
  assert.equal(res.source, 'manual-fallback');
});

test('humanizeAuthError explains audience mismatch and cross-origin rejection', () => {
  assert.match(
    humanizeAuthError(
      "The request is not valid for the application's 'userAudience' configuration. " +
        "The userAudience should be configured with 'All' to use /common/ endpoint."
    ),
    /账号类型/
  );
  assert.match(
    humanizeAuthError('AADSTS90023', 'Cross-origin token redemption is permitted only for SPA'),
    /90023/
  );
  assert.match(humanizeAuthError('AADSTS90023'), /托管服务/);
});

function nativeStub(sendMessage) {
  return { runtime: { id: 'test-extension', sendMessage } };
}

test('browser redemption is attempted first and settles without touching the native host', async () => {
  const messages = [];
  const stub = nativeStub(async (msg) => {
    messages.push(msg);
    return { ok: true, status: 200, body: { access_token: 'should_not_be_used', expires_in: 3600 } };
  });

  const record = await withChromeStub(stub, () =>
    exchangeCodeForTokens({
      clientId: 'client-1',
      tenant: 'common',
      code: 'code-1',
      redirectUri: REDIRECT_URI,
      codeVerifier: 'verifier-1',
      fetchImpl: async (url, opts) => {
        assert.equal(url, 'https://login.microsoftonline.com/common/oauth2/v2.0/token');
        assert.equal(new URLSearchParams(opts.body).get('grant_type'), 'authorization_code');
        return jsonResponse({
          access_token: 'at_browser',
          refresh_token: 'rt_browser',
          expires_in: 3600,
          id_token: makeIdToken({ preferred_username: 'me@outlook.com' }),
        });
      },
    })
  );

  assert.equal(messages.length, 0, 'a successful browser redemption must not spawn the local service');
  assert.equal(record.transport, 'browser');
  assert.equal(record.accessToken, 'at_browser');
  assert.equal(record.accountEmail, 'me@outlook.com');
});

test('a cross-origin rejection retries through the native host', async () => {
  const messages = [];
  const stub = nativeStub(async (msg) => {
    messages.push(msg);
    return {
      ok: true,
      status: 200,
      body: {
        access_token: 'at_native',
        refresh_token: 'rt_native',
        expires_in: 3600,
        id_token: makeIdToken({ preferred_username: 'native@outlook.com', name: 'Native User' }),
      },
    };
  });

  const record = await withChromeStub(stub, () =>
    exchangeCodeForTokens({
      clientId: 'client-native',
      tenant: 'common',
      code: 'code-1',
      redirectUri: REDIRECT_URI,
      codeVerifier: 'verifier-1',
      fetchImpl: async () =>
        jsonResponse(
          {
            error: 'invalid_grant',
            error_description: 'AADSTS90023: Cross-origin token redemption is permitted only for SPA',
          },
          400
        ),
    })
  );

  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'NATIVE_OAUTH_REQUEST');
  assert.equal(messages[0].action, 'oauth_token');
  assert.equal(messages[0].payload.tenant, 'common');
  assert.match(messages[0].payload.form, /grant_type=authorization_code/);
  assert.match(messages[0].payload.form, /code_verifier=verifier-1/);

  assert.equal(record.accessToken, 'at_native');
  assert.equal(record.transport, 'native');
  assert.equal(record.accountEmail, 'native@outlook.com');
  assert.equal(record.accountName, 'Native User');
});

test('token redemption falls back to the browser transport when the host is not bound', async () => {
  const stub = nativeStub(async () => ({
    ok: false,
    nativeNotRegistered: true,
    error: 'Specified native messaging host not found.',
  }));

  let browserCalls = 0;
  const record = await withChromeStub(stub, () =>
    exchangeCodeForTokens({
      clientId: 'c',
      tenant: 'common',
      code: 'code-1',
      redirectUri: REDIRECT_URI,
      codeVerifier: 'v',
      fetchImpl: async (url, opts) => {
        browserCalls += 1;
        assert.equal(url, 'https://login.microsoftonline.com/common/oauth2/v2.0/token');
        assert.equal(new URLSearchParams(opts.body).get('grant_type'), 'authorization_code');
        return jsonResponse({ access_token: 'at_browser', expires_in: 3600 });
      },
    })
  );

  assert.equal(browserCalls, 1);
  assert.equal(record.accessToken, 'at_browser');
  assert.equal(record.transport, 'browser');
});

test('a non-retryable browser error is surfaced without a second attempt', async () => {
  // invalid_grant means the code was already consumed/expired — retrying elsewhere is pointless.
  const nativeMessages = [];
  const stub = nativeStub(async (msg) => {
    nativeMessages.push(msg);
    return { ok: true, status: 200, body: { access_token: 'should_not_be_used', expires_in: 3600 } };
  });

  await withChromeStub(stub, async () => {
    await assert.rejects(
      () =>
        exchangeCodeForTokens({
          clientId: 'c',
          tenant: 'common',
          code: 'x',
          redirectUri: REDIRECT_URI,
          codeVerifier: 'v',
          fetchImpl: async () =>
            jsonResponse(
              { error: 'invalid_grant', error_description: 'AADSTS70000: code is not valid' },
              400
            ),
        }),
      /授权凭据/
    );
  });
  assert.equal(nativeMessages.length, 0, 'a spent code must not be retried on another transport');
});

test('cross-origin rejection without a bound host surfaces the binding hint', async () => {
  const stub = nativeStub(async () => ({
    ok: false,
    nativeNotRegistered: true,
    error: 'Specified native messaging host not found.',
  }));

  await withChromeStub(stub, async () => {
    await assert.rejects(
      () =>
        exchangeCodeForTokens({
          clientId: 'c',
          tenant: 'common',
          code: 'x',
          redirectUri: REDIRECT_URI,
          codeVerifier: 'v',
          fetchImpl: async () =>
            jsonResponse(
              { error: 'invalid_grant', error_description: 'AADSTS90023: Cross-origin token redemption' },
              400
            ),
        }),
      /90023|托管服务/
    );
  });
});

test('when both transports are rejected the error names the attempted channels', async () => {
  const stub = nativeStub(async () => ({
    ok: true,
    status: 400,
    body: { error: 'invalid_grant', error_description: 'AADSTS90023: Cross-origin token redemption' },
  }));

  await withChromeStub(stub, async () => {
    await assert.rejects(
      () =>
        exchangeCodeForTokens({
          clientId: 'c',
          tenant: 'common',
          code: 'x',
          redirectUri: REDIRECT_URI,
          codeVerifier: 'v',
          fetchImpl: async () =>
            jsonResponse({ error: 'invalid_grant', error_description: 'AADSTS90023' }, 400),
        }),
      /已尝试/
    );
  });
});

test('native hop failures surface after a cross-origin rejection', async () => {
  const stub = nativeStub(async () => ({ ok: false, error: '本地托管服务请求超时' }));

  await withChromeStub(stub, async () => {
    await assert.rejects(
      () =>
        exchangeCodeForTokens({
          clientId: 'c',
          tenant: 'common',
          code: 'x',
          redirectUri: REDIRECT_URI,
          codeVerifier: 'v',
          fetchImpl: async () =>
            jsonResponse({ error: 'invalid_grant', error_description: 'AADSTS90023' }, 400),
        }),
      /超时/
    );
  });
});

test('refreshOAuthToken keeps rotating refresh tokens over the native fallback', async () => {
  const messages = [];
  const stub = nativeStub(async (msg) => {
    messages.push(msg);
    return {
      ok: true,
      status: 200,
      body: { access_token: 'new_native', refresh_token: 'rt_rotated', expires_in: 1800 },
    };
  });

  const record = {
    providerId: 'microsoft',
    clientId: 'c',
    tenant: 'common',
    redirectUri: REDIRECT_URI,
    accessToken: 'old',
    refreshToken: 'rt_old',
    expiresAt: Date.now() - 1000,
  };

  const next = await withChromeStub(stub, () =>
    refreshOAuthToken(record, {
      fetchImpl: async () =>
        jsonResponse({ error: 'invalid_grant', error_description: 'AADSTS90023: cross-origin' }, 400),
    })
  );

  assert.match(messages[0].payload.form, /grant_type=refresh_token/);
  assert.match(messages[0].payload.form, /refresh_token=rt_old/);
  assert.equal(next.accessToken, 'new_native');
  assert.equal(next.refreshToken, 'rt_rotated');
  assert.equal(next.transport, 'native');
});

test('Google authorize URL requests offline access with consent and Gmail scopes', () => {
  const url = buildAuthorizeUrl({
    providerId: 'google',
    clientId: 'gmail-client.apps.googleusercontent.com',
    redirectUri: REDIRECT_URI,
    state: 'state-g',
    codeChallenge: 'challenge-g',
    loginHint: 'me@gmail.com',
  });

  assert.ok(url.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'));
  const params = new URL(url).searchParams;
  assert.equal(params.get('client_id'), 'gmail-client.apps.googleusercontent.com');
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('redirect_uri'), REDIRECT_URI);
  assert.equal(params.get('access_type'), 'offline');
  assert.match(params.get('prompt'), /consent/);
  assert.match(params.get('prompt'), /select_account/);
  assert.equal(params.get('include_granted_scopes'), 'true');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(params.get('login_hint'), 'me@gmail.com');
  // Microsoft-only extras must not leak into the Google request
  assert.equal(params.get('response_mode'), null);

  const scope = params.get('scope');
  assert.ok(scope.includes('https://www.googleapis.com/auth/gmail.readonly'));
  assert.ok(scope.includes('https://www.googleapis.com/auth/gmail.modify'));
  assert.ok(scope.includes('openid'));
});

test('Google token exchange sends the client secret and records the provider', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, body: new URLSearchParams(opts.body) });
    return jsonResponse({
      access_token: 'g_at',
      refresh_token: 'g_rt',
      expires_in: 3599,
      token_type: 'Bearer',
      id_token: makeIdToken({ email: 'me@gmail.com', name: 'Gmail Me' }),
    });
  };

  const record = await exchangeCodeForTokens({
    providerId: 'google',
    clientId: 'gid',
    clientSecret: 'gsecret',
    code: 'gcode',
    redirectUri: REDIRECT_URI,
    codeVerifier: 'gverifier',
    fetchImpl: mockFetch,
  });

  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].body.get('grant_type'), 'authorization_code');
  assert.equal(calls[0].body.get('client_secret'), 'gsecret');
  assert.equal(calls[0].body.get('code_verifier'), 'gverifier');
  assert.equal(record.providerId, 'google');
  assert.equal(record.clientSecret, 'gsecret');
  assert.equal(record.accountEmail, 'me@gmail.com');
  assert.equal(record.transport, 'browser');
});

test('Google token refresh reuses the stored client secret', async () => {
  const calls = [];
  const record = {
    providerId: 'google',
    clientId: 'gid',
    clientSecret: 'gsecret',
    tenant: '',
    accessToken: 'old_g',
    refreshToken: 'g_rt',
    expiresAt: Date.now() - 1000,
    accountEmail: 'me@gmail.com',
  };

  const next = await refreshOAuthToken(record, {
    fetchImpl: async (url, opts) => {
      calls.push({ url, body: new URLSearchParams(opts.body) });
      return jsonResponse({ access_token: 'new_g', expires_in: 3599 });
    },
  });

  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].body.get('client_secret'), 'gsecret');
  assert.equal(calls[0].body.get('refresh_token'), 'g_rt');
  assert.equal(next.accessToken, 'new_g');
  assert.equal(next.refreshToken, 'g_rt');
  assert.equal(next.clientSecret, 'gsecret');
});

test('Google sign-in sends the provider id to the native host', async () => {
  const messages = [];
  const stub = {
    identity: {
      getRedirectURL: () => REDIRECT_URI,
      launchWebAuthFlow: ({ url }, cb) => {
        const state = new URL(url).searchParams.get('state');
        cb(`${REDIRECT_URI}?code=g_code&state=${state}`);
      },
    },
    runtime: {
      sendMessage: async (msg) => {
        messages.push(msg);
        return {
          ok: true,
          status: 200,
          body: {
            access_token: 'g_at',
            refresh_token: 'g_rt',
            expires_in: 3599,
            id_token: makeIdToken({ email: 'me@gmail.com' }),
          },
        };
      },
    },
  };

  const record = await withChromeStub(stub, () =>
    signInWithOAuth({
      providerId: 'google',
      clientId: 'gid',
      clientSecret: 'gsecret',
      fetchImpl: async () =>
        jsonResponse({ error: 'invalid_request', error_description: 'AADSTS90023' }, 400),
    })
  );

  assert.equal(messages[0].payload.provider, 'google');
  assert.match(messages[0].payload.form, /client_secret=gsecret/);
  assert.equal(record.accountEmail, 'me@gmail.com');
  assert.equal(record.providerId, 'google');
});

test('AADSTS9002313 is reported as an invalid code, not as a cross-origin problem', () => {
  const invalidCode = humanizeAuthError(
    'invalid_grant',
    'AADSTS9002313: Invalid request. Request is malformed or invalid.'
  );
  assert.match(invalidCode, /授权码无效或已过期/);
  assert.match(invalidCode, /AADSTS9002313/);
  assert.doesNotMatch(invalidCode, /Cross-origin|不接受本次兑换/, 'must not be misreported as 90023');

  // The genuine cross-origin error keeps its own message.
  const crossOrigin = humanizeAuthError('AADSTS90023: Cross-origin token redemption');
  assert.match(crossOrigin, /AADSTS90023/);
  assert.match(crossOrigin, /托管服务/);
});

test('cross-origin detection does not confuse AADSTS9002325 with AADSTS90023', async () => {
  const { isCrossOriginTokenRejection } = await import('../src/shared/oauth.js');
  assert.equal(isCrossOriginTokenRejection('AADSTS90023: Cross-origin token redemption'), true);
  assert.equal(isCrossOriginTokenRejection('error AADSTS90023.'), true);
  assert.equal(
    isCrossOriginTokenRejection('AADSTS9002325: Proof Key for Code Exchange is required'),
    false,
    '9002325 is a different error and must not trigger a retry'
  );
  assert.equal(isCrossOriginTokenRejection('invalid_grant'), false);
});

test('failed attempts leave a diagnostic trail for the UI', async () => {
  const { getLastTokenDiagnostics } = await import('../src/shared/oauth.js');
  const stub = nativeStub(async () => ({
    ok: true,
    status: 400,
    body: { error: 'invalid_grant', error_description: 'AADSTS70000: code is not valid' },
  }));

  await withChromeStub(stub, async () => {
    await assert.rejects(() =>
      exchangeCodeForTokens({
        clientId: 'c',
        tenant: 'common',
        code: 'x',
        redirectUri: REDIRECT_URI,
        codeVerifier: 'v',
        fetchImpl: async () =>
          jsonResponse({ error: 'invalid_grant', error_description: 'AADSTS90023: cross-origin' }, 400),
      })
    );
  });

  const trail = getLastTokenDiagnostics();
  assert.equal(trail.length, 2);
  assert.equal(trail[0].transport, 'browser');
  assert.match(trail[0].description, /AADSTS90023/);
  assert.equal(trail[1].transport, 'native');
  assert.match(trail[1].description, /AADSTS70000/);
});

test('Google-specific auth errors get actionable hints', () => {
  assert.match(humanizeAuthError('redirect_uri_mismatch'), /已获授权的重定向 URI/);
  assert.match(humanizeAuthError('invalid_scope', 'Some requested scopes were invalid'), /OAuth 同意屏幕/);
});

test('token endpoints are bounded by a timeout instead of hanging the sign-in button', async () => {
  const neverSettles = () => new Promise(() => {});
  const originalChrome = globalThis.chrome;
  delete globalThis.chrome;
  try {
    await assert.rejects(
      () =>
        exchangeCodeForTokens({
          clientId: 'c',
          tenant: 'common',
          code: 'x',
          redirectUri: REDIRECT_URI,
          codeVerifier: 'v',
          fetchImpl: neverSettles,
          requestTimeoutMs: 40,
        }),
      /授权请求超时/
    );

    const record = {
      providerId: 'microsoft',
      clientId: 'c',
      tenant: 'common',
      accessToken: 'old',
      refreshToken: 'rt',
      expiresAt: Date.now() - 1000,
    };
    await assert.rejects(
      () => refreshOAuthToken(record, { fetchImpl: neverSettles, requestTimeoutMs: 40 }),
      /授权请求超时/
    );
  } finally {
    if (originalChrome !== undefined) globalThis.chrome = originalChrome;
  }
});
