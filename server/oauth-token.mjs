/**
 * OAuth token exchange executed by the local native host (Node), never by the browser.
 *
 * Why this exists: a browser page (including an extension page) sends an `Origin` header on
 * cross-origin POSTs, and Microsoft rejects such token redemption with AADSTS90023 unless the
 * app is registered as a Single-Page Application. Node sends no `Origin`, so the redemption is
 * treated as a plain server-side call and succeeds for standard "native" app registrations.
 *
 * Safety: the endpoint is NOT caller-supplied. Only the fixed Microsoft v2.0 / Google token
 * endpoints are reachable (the Microsoft tenant segment is charset-validated), so this cannot
 * be abused as an open proxy.
 */

const TOKEN_ENDPOINTS = {
  microsoft: (tenant) => {
    const value = String(tenant || 'common').trim();
    const safe = /^[A-Za-z0-9.-]+$/.test(value) && value ? value : 'common';
    return `https://login.microsoftonline.com/${safe}/oauth2/v2.0/token`;
  },
  google: () => 'https://oauth2.googleapis.com/token',
};

export function buildTokenEndpoint(providerId = 'microsoft', tenant = 'common') {
  const factory = TOKEN_ENDPOINTS[String(providerId || '').toLowerCase()];
  return (factory || TOKEN_ENDPOINTS.microsoft)(tenant);
}

/**
 * POSTs an application/x-www-form-urlencoded token request and returns the raw status + body.
 *
 * Error responses are returned (not thrown) so the caller can reuse its humanized error mapping.
 */
export async function requestOAuthToken(
  { provider = 'microsoft', tenant = 'common', form = '' } = {},
  { fetchImpl = globalThis.fetch } = {}
) {
  const body = String(form || '').trim();
  if (!body) {
    throw new Error('缺少 OAuth 令牌请求参数');
  }

  const resp = await fetchImpl(buildTokenEndpoint(provider, tenant), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body,
  });

  const data = await resp.json().catch(() => ({}));
  return {
    status: resp.status,
    ok: resp.ok,
    body: data,
  };
}
