/**
 * OAuth2 helper (Authorization Code + PKCE) for mailbox providers.
 *
 * Design notes:
 * - Everything runs inside the extension: chrome.identity.launchWebAuthFlow opens the provider
 *   login page in a browser window and hands back the redirect URL, so no local server, no
 *   client secret and no manual copy-paste of tokens is required.
 * - Tokens are cached per account id in chrome.storage.local (see storage.js) and refreshed
 *   lazily right before a mailbox request, so long-running sessions keep working.
 * - No DOM / chrome API is touched at import time, which keeps this module unit-testable in Node.
 */

import { OAUTH_PROVIDERS } from './constants.js';
import { getOAuthToken, saveOAuthToken } from './storage.js';

/** Refresh a little before the real expiry so a request never races the deadline. */
const REFRESH_SKEW_MS = 120000;

/** De-duplicates concurrent refreshes for the same account (parallel inbox/message calls). */
const refreshInFlight = new Map();

function getProvider(providerId) {
  return OAUTH_PROVIDERS[providerId] || OAUTH_PROVIDERS.microsoft;
}

/** Tenants are interpolated into provider URLs, so keep them to a safe charset. */
function safeTenant(tenant, provider) {
  const value = String(tenant || '').trim();
  return /^[A-Za-z0-9.-]+$/.test(value) ? value : provider.defaultTenant;
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value) {
  const normalized = String(value || '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
    .replace(/\s+/g, '');
  if (!normalized) return new Uint8Array(0);
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * RFC 7636 code verifier: 64 URL-safe characters (allowed range is 43-128).
 */
export function createPkceVerifier() {
  const bytes = new Uint8Array(48);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function createOAuthState() {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export async function createCodeChallenge(verifier) {
  const data = new TextEncoder().encode(String(verifier || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToBase64Url(new Uint8Array(digest));
}

export function buildAuthorizeUrl({
  providerId = 'microsoft',
  clientId,
  tenant,
  redirectUri,
  state,
  codeChallenge,
  loginHint = '',
}) {
  const provider = getProvider(providerId);
  const params = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: provider.scopes.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  // Provider-specific extras: Microsoft wants response_mode + account picker,
  // Google needs access_type=offline so a refresh_token is issued.
  for (const [key, value] of Object.entries(provider.authorizeParams || {})) {
    params.set(key, value);
  }
  if (loginHint) params.set('login_hint', loginHint);
  return `${provider.authorizeUrl(safeTenant(tenant, provider))}?${params.toString()}`;
}

export function parseOAuthRedirect(redirectUrl) {
  const raw = String(redirectUrl || '');
  const queryIndex = raw.indexOf('?');
  const query = queryIndex >= 0 ? raw.slice(queryIndex + 1) : '';
  const params = new URLSearchParams(query);
  return {
    code: params.get('code') || '',
    state: params.get('state') || '',
    error: params.get('error') || '',
    errorDescription: params.get('error_description') || '',
  };
}

/**
 * Turns raw OAuth / AADSTS failures into actionable Chinese hints.
 */
export function humanizeAuthError(error = '', description = '') {
  const raw = `${String(error || '')} ${String(description || '')}`.trim();
  if (!raw) return '授权失败，请重试';
  if (/redirect_uri_mismatch/i.test(raw)) {
    return '重定向 URI 与 Google Cloud Console 登记的不一致：请把设置面板里的重定向 URI 原样添加到「已获授权的重定向 URI」后重试（末尾的 / 不能少）。';
  }
  if (/invalid_scope/i.test(raw)) {
    return '权限范围（scope）不被接受：请在 Google Cloud Console 的「OAuth 同意屏幕」中确认已添加 Gmail 相关范围，或删除该范围后重新授权。';
  }
  if (/userAudience|\/common\/ endpoint|not valid for the application/i.test(raw)) {
    return '应用的账号类型与授权端点不匹配：Azure 应用被设为「仅个人 Microsoft 账户」，而扩展当前用 /common/ 授权。请把 Azure 应用的「支持的账户类型」改为「任何组织目录中的账户和个人 Microsoft 账户」，或在扩展设置里把「账号类型」改为「仅个人账号」后重试。';
  }
  if (/AADSTS9002313/i.test(raw)) {
    return '授权码无效或已过期（AADSTS9002313）：请重新点击「一键获取 Access Token」，并确保在登录窗口打开后 10 分钟内完成授权（授权码只生效一次）。';
  }
  if (/AADSTS90023(?![0-9])|Cross-origin token redemption/i.test(raw)) {
    return 'AADSTS90023：Azure 应用不接受本次兑换所用的通道。若应用注册为「移动和桌面应用程序」，需先绑定本地托管服务；若注册为「单页应用程序」，应由浏览器兑换。扩展已自动尝试两条通道，仍失败时请检查 Azure 平台类型与扩展是否已重新加载。';
  }
  if (/AADSTS50011/i.test(raw)) {
    return '重定向 URI 不匹配 AADSTS50011：请把设置面板里的重定向 URI 原样添加到 Azure 应用的「身份验证」页后重试。';
  }
  if (/AADSTS7000218|public client/i.test(raw)) {
    return '应用未启用公共客户端：请在 Azure 应用的「身份验证」页开启「允许公共客户端流」后重试。';
  }
  if (/AADSTS65001|AADSTS65004|consent_required/i.test(raw)) {
    return '当前账号尚未同意所需权限：请在授权页勾选同意后重试，或由管理员授予同意。';
  }
  if (/AADSTS700016|unauthorized_client|invalid_client/i.test(raw)) {
    return '客户端 ID 无效或不属于该租户：请检查 Azure 应用的客户端 ID 与「账号类型」选择是否匹配。';
  }
  if (/AADSTS50058|AADSTS50158|login_required|interaction_required/i.test(raw)) {
    return '需要重新登录：请再次点击「一键获取 Access Token」完成交互式授权。';
  }
  if (/AADSTS700003|AADSTS70000|invalid_grant/i.test(raw)) {
    return '授权凭据已失效或被撤销：请重新点击「一键获取 Access Token」。';
  }
  if (/access_denied/i.test(raw)) {
    return '已取消授权，或该账号不被此应用允许。';
  }
  if (/invalid_request/i.test(raw)) {
    return '授权请求被拒绝（invalid_request）：请核对客户端 ID、重定向 URI 与授权码是否匹配。';
  }
  return `授权失败：${description || error}`;
}

/**
 * AADSTS90023 means the request was rejected *before* the code was consumed, so retrying on the
 * other transport is safe. Any other provider error (invalid_grant, …) must NOT be retried:
 * authorization codes are single-use.
 *
 * The code is matched with a boundary on purpose: `AADSTS9002325` (PKCE required) also starts
 * with `AADSTS90023` and must not be treated as the same thing.
 */
export function isCrossOriginTokenRejection(raw = '') {
  return /AADSTS90023(?![0-9])|(?<!code )Cross-origin token redemption/i.test(String(raw || ''));
}

/** Raw error trail of the most recent token attempt, for on-screen diagnostics. */
let lastTokenDiagnostics = [];

export function getLastTokenDiagnostics() {
  return lastTokenDiagnostics.map((entry) => ({ ...entry }));
}

function resetTokenDiagnostics() {
  lastTokenDiagnostics = [];
}

function recordTokenAttempt(transport, data, error) {
  const code = String(data?.error || error?.message || '').slice(0, 120);
  const description = String(data?.error_description || error?.message || '')
    .replace(/\s+/g, ' ')
    .slice(0, 180);
  lastTokenDiagnostics.push({ transport, code, description });
}

/**
 * Sends the token request through the local native host when it is available.
 *
 * Node does not add an `Origin` header, which is exactly what Azure requires for a "native"
 * app registration (browser-side redemption fails with AADSTS90023).
 */
async function tryNativeTokenRequest(provider, tenant, form) {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    return { status: 'unavailable' };
  }

  let res = null;
  try {
    res = await chrome.runtime.sendMessage({
      type: 'NATIVE_OAUTH_REQUEST',
      action: 'oauth_token',
      payload: { provider: provider.id, tenant, form },
    });
  } catch {
    return { status: 'unavailable' };
  }
  if (!res) return { status: 'unavailable' };

  if (!res.ok) {
    // Host not registered (or browser lacks native messaging) → caller falls back.
    if (res.nativeNotRegistered) return { status: 'unavailable' };
    recordTokenAttempt('native', res.body, res);
    const raw = `${res.body?.error || res.error || ''} ${res.body?.error_description || ''}`;
    const error = new Error(humanizeAuthError(res.body?.error || res.error || '', res.body?.error_description || ''));
    error.transport = 'native';
    return { status: isCrossOriginTokenRejection(raw) ? 'retryable' : 'error', error };
  }

  const data = res.body || {};
  if (data.error || !data.access_token) {
    recordTokenAttempt('native', data, null);
    const raw = `${data.error || ''} ${data.error_description || ''}`;
    const error = new Error(
      humanizeAuthError(data.error || `HTTP ${res.status || ''}`, data.error_description || '')
    );
    error.transport = 'native';
    return { status: isCrossOriginTokenRejection(raw) ? 'retryable' : 'error', error };
  }
  return { status: 'ok', data };
}

async function tryBrowserTokenRequest(provider, tenant, form, fetchImpl, timeoutMs) {
  try {
    const resp = await fetchWithTimeout(
      fetchImpl,
      provider.tokenUrl(tenant),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form,
      },
      timeoutMs
    );
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.error) {
      recordTokenAttempt('browser', data, null);
      const raw = `${data.error || ''} ${data.error_description || ''}`;
      const error = new Error(
        humanizeAuthError(data.error || `HTTP ${resp.status}`, data.error_description || '')
      );
      error.transport = 'browser';
      return { status: isCrossOriginTokenRejection(raw) ? 'retryable' : 'error', error };
    }
    if (!data.access_token) {
      recordTokenAttempt('browser', data, null);
      const error = new Error('授权服务器未返回 access_token，请重试或检查应用配置。');
      error.transport = 'browser';
      return { status: 'error', error };
    }
    return { status: 'ok', data };
  } catch (err) {
    if (!err.transport) err.transport = 'browser';
    recordTokenAttempt('browser', null, err);
    return { status: 'error', error: err };
  }
}

async function postTokenRequest(provider, tenant, body, fetchImpl, timeoutMs = TOKEN_REQUEST_TIMEOUT_MS) {
  const safe = safeTenant(tenant, provider);
  const form = body.toString();
  resetTokenDiagnostics();

  // Browser first: a "单页应用程序" registration only accepts browser redemption (AAD rejects a
  // server-side call with a PKCE/cross-origin error that may burn the authorization code).
  const browserAttempt = await tryBrowserTokenRequest(provider, safe, form, fetchImpl, timeoutMs);
  if (browserAttempt.status === 'ok') {
    return { data: browserAttempt.data, transport: 'browser' };
  }

  // A cross-origin rejection happens before the code is consumed, so retrying through the local
  // service (which sends no Origin header) is safe. Anything else must not be retried.
  if (browserAttempt.status === 'retryable') {
    const nativeAttempt = await tryNativeTokenRequest(provider, safe, form);
    if (nativeAttempt.status === 'ok') {
      return { data: nativeAttempt.data, transport: 'native' };
    }
    if (nativeAttempt.status === 'unavailable') {
      recordTokenAttempt('native', null, new Error('本地托管服务不可用（未绑定或已被拒绝）'));
      throw browserAttempt.error;
    }
    const error = nativeAttempt.error || new Error('授权失败，请重试');
    error.message = `${error.message}（浏览器兑换被拒后，本地服务也已尝试）`;
    throw error;
  }

  throw browserAttempt.error;
}

/** Token calls must never leave the sign-in button spinning forever. */
const TOKEN_REQUEST_TIMEOUT_MS = 20000;

async function fetchWithTimeout(
  fetchImpl,
  url,
  options = {},
  timeoutMs = TOKEN_REQUEST_TIMEOUT_MS
) {
  if (typeof AbortController === 'undefined') {
    return fetchImpl(url, options);
  }
  const controller = new AbortController();
  let timer = null;
  const timeoutMessage = `授权请求超时（${Math.round(timeoutMs / 1000)} 秒）：网络无响应，请稍后重试`;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(timeoutMessage));
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      fetchImpl(url, { ...options, signal: controller.signal }),
      guard,
    ]);
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error(timeoutMessage);
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Decodes the id_token payload for display only. Signature is NOT verified here; the token
 * itself was received directly from the provider's TLS token endpoint.
 */
export function decodeIdTokenPayload(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length < 2) return {};
  try {
    const json = new TextDecoder('utf-8').decode(base64UrlToBytes(parts[1]));
    return JSON.parse(json);
  } catch {
    return {};
  }
}

function normalizeTokenResponse(data, meta, previous = null) {
  const claims = decodeIdTokenPayload(data.id_token);
  const expiresIn = Number(data.expires_in) || 3600;
  const now = Date.now();
  const provider = getProvider(meta.providerId);
  return {
    providerId: meta.providerId || 'microsoft',
    clientId: meta.clientId || previous?.clientId || '',
    // Google web-app clients need the (user-supplied) secret again on every refresh,
    // so it travels with the token record instead of only living in settings.
    clientSecret: meta.clientSecret ?? previous?.clientSecret ?? '',
    tenant: meta.tenant ?? previous?.tenant ?? provider.defaultTenant,
    redirectUri: meta.redirectUri || previous?.redirectUri || '',
    accessToken: data.access_token,
    // Providers may omit refresh_token on refresh; keep the previous one in that case.
    refreshToken: data.refresh_token || previous?.refreshToken || '',
    tokenType: data.token_type || 'Bearer',
    scope: data.scope || previous?.scope || '',
    expiresIn,
    expiresAt: now + expiresIn * 1000,
    accountEmail:
      claims.preferred_username ||
      claims.email ||
      claims.upn ||
      previous?.accountEmail ||
      '',
    accountName: claims.name || previous?.accountName || '',
    oid: claims.oid || previous?.oid || '',
    tid: claims.tid || previous?.tid || '',
    obtainedAt: previous?.obtainedAt || now,
    updatedAt: now,
  };
}

export async function exchangeCodeForTokens({
  providerId = 'microsoft',
  clientId,
  clientSecret = '',
  tenant,
  code,
  redirectUri,
  codeVerifier,
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = TOKEN_REQUEST_TIMEOUT_MS,
}) {
  const provider = getProvider(providerId);
  const body = new URLSearchParams({
    client_id: String(clientId || '').trim(),
    grant_type: 'authorization_code',
    code: String(code || ''),
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    scope: provider.scopes.join(' '),
  });
  if (clientSecret) body.set('client_secret', String(clientSecret).trim());
  const { data, transport } = await postTokenRequest(
    provider,
    tenant,
    body,
    fetchImpl,
    requestTimeoutMs
  );
  const record = normalizeTokenResponse(data, {
    providerId,
    clientId,
    clientSecret,
    tenant,
    redirectUri,
  });
  return { ...record, transport };
}

export async function refreshOAuthToken(
  record,
  { fetchImpl = globalThis.fetch, requestTimeoutMs = TOKEN_REQUEST_TIMEOUT_MS } = {}
) {
  if (!record?.refreshToken) {
    throw new Error('当前授权缺少 refresh_token，请重新点击「一键获取 Access Token」');
  }
  const provider = getProvider(record.providerId);
  const body = new URLSearchParams({
    client_id: record.clientId,
    grant_type: 'refresh_token',
    refresh_token: record.refreshToken,
    scope: provider.scopes.join(' '),
  });
  if (record.clientSecret) body.set('client_secret', record.clientSecret);
  const { data, transport } = await postTokenRequest(
    provider,
    record.tenant,
    body,
    fetchImpl,
    requestTimeoutMs
  );
  const next = normalizeTokenResponse(data, { providerId: record.providerId, tenant: record.tenant }, record);
  return { ...next, transport };
}

export function isTokenExpired(record, { now = Date.now(), skewMs = REFRESH_SKEW_MS } = {}) {
  if (!record?.accessToken) return true;
  const expiresAt = Number(record.expiresAt) || 0;
  if (!expiresAt) return false;
  return expiresAt - skewMs <= now;
}

/**
 * Returns a usable bearer token for an account, refreshing it when expired.
 *
 * Precedence: a stored OAuth record wins over a manually pasted token, so users can migrate
 * from the old paste-token flow without clearing their settings.
 */
export async function resolveAccessToken(
  account = {},
  { fetchImpl = globalThis.fetch, now = Date.now() } = {}
) {
  const accountId = String(account.id || account.accountId || '');
  const manual = String(account.accessToken || account.mailApiAccessToken || '').trim();
  if (!accountId) return { token: manual, source: manual ? 'manual' : 'none' };

  const record = await getOAuthToken(accountId);
  if (!record) return { token: manual, source: manual ? 'manual' : 'none' };
  if (!isTokenExpired(record, { now })) return { token: record.accessToken, source: 'oauth' };
  if (!record.refreshToken) {
    return { token: record.accessToken || manual, source: 'oauth-stale' };
  }

  const task =
    refreshInFlight.get(accountId) ||
    (async () => {
      const next = await refreshOAuthToken(record, { fetchImpl });
      await saveOAuthToken(accountId, next);
      return next;
    })();
  refreshInFlight.set(accountId, task);

  try {
    const next = await task;
    return { token: next.accessToken, source: 'oauth-refreshed' };
  } catch (err) {
    if (manual) return { token: manual, source: 'manual-fallback' };
    throw new Error(`Outlook 授权已过期且自动续期失败：${err?.message || err}`);
  } finally {
    if (refreshInFlight.get(accountId) === task) refreshInFlight.delete(accountId);
  }
}

export function getExtensionRedirectUrl() {
  try {
    if (typeof chrome !== 'undefined' && chrome.identity?.getRedirectURL) {
      const url = chrome.identity.getRedirectURL();
      if (url) return url;
    }
  } catch {
    // Fall through to the runtime-id based fallback
  }
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
      return `https://${chrome.runtime.id}.chromiumapp.org/`;
    }
  } catch {
    // Not running inside an extension
  }
  return '';
}

function launchAuthFlow(url) {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.identity?.launchWebAuthFlow) {
      reject(new Error('当前环境不支持 chrome.identity，请改为手动粘贴 Token'));
      return;
    }
    chrome.identity.launchWebAuthFlow({ url, interactive: true }, (redirectUrl) => {
      // chrome.runtime.lastError must be read synchronously inside this callback.
      const lastError = chrome.runtime?.lastError;
      if (lastError) {
        reject(new Error(humanizeAuthError(lastError.message || '', '授权窗口打开失败')));
        return;
      }
      if (!redirectUrl) {
        reject(new Error('授权窗口已关闭，未获得回调地址'));
        return;
      }
      resolve(redirectUrl);
    });
  });
}

async function fetchGraphAccountProfile(accessToken, fetchImpl) {
  try {
    const resp = await fetchWithTimeout(
      fetchImpl,
      'https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName',
      { headers: { Authorization: `Bearer ${accessToken}` } },
      10000
    );
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => ({}));
    const email = String(data.mail || data.userPrincipalName || '');
    if (!email) return null;
    return { email, name: String(data.displayName || '') };
  } catch {
    return null;
  }
}

/**
 * One-click sign-in: opens the provider login page and returns a normalized token record.
 * Persisting the record is the caller's decision (a brand-new account has no id yet).
 */
export async function signInWithOAuth({
  providerId = 'microsoft',
  clientId,
  clientSecret = '',
  tenant,
  loginHint = '',
  fetchImpl = globalThis.fetch,
}) {
  const trimmedClientId = String(clientId || '').trim();
  const provider = getProvider(providerId);
  if (!trimmedClientId) {
    throw new Error(
      providerId === 'google'
        ? '请先填写 Google OAuth 客户端 ID'
        : '请先填写 Azure 应用（客户端）ID'
    );
  }

  const redirectUri = getExtensionRedirectUrl();
  if (!redirectUri) {
    throw new Error('无法获取扩展重定向地址，请在浏览器扩展页面内操作');
  }

  const verifier = createPkceVerifier();
  const codeChallenge = await createCodeChallenge(verifier);
  const state = createOAuthState();
  const authorizeUrl = buildAuthorizeUrl({
    providerId,
    clientId: trimmedClientId,
    tenant,
    redirectUri,
    state,
    codeChallenge,
    loginHint,
  });

  const redirect = await launchAuthFlow(authorizeUrl);
  const parsed = parseOAuthRedirect(redirect);
  if (parsed.error) {
    throw new Error(humanizeAuthError(parsed.error, parsed.errorDescription));
  }
  if (!parsed.code) {
    throw new Error('授权回调中未包含授权码，请重试');
  }
  if (parsed.state && parsed.state !== state) {
    throw new Error('授权状态校验失败 state 不匹配，请重新发起授权');
  }

  let record = await exchangeCodeForTokens({
    providerId,
    clientId: trimmedClientId,
    clientSecret,
    tenant: tenant || provider.defaultTenant,
    code: parsed.code,
    redirectUri,
    codeVerifier: verifier,
    fetchImpl,
  });

  // Microsoft personal accounts sometimes omit an e-mail claim; ask Graph once for an identity.
  if (!record.accountEmail && providerId === 'microsoft') {
    const profile = await fetchGraphAccountProfile(record.accessToken, fetchImpl);
    if (profile) {
      record = { ...record, accountEmail: profile.email, accountName: record.accountName || profile.name };
    }
  }

  return record;
}
