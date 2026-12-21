// TabGo Google OAuth 2.0 helper (compatible with Chrome and Ego)
// Supports two modes:
// 1. Authorization Code + PKCE + refresh_token (when Client Secret is configured in local settings)
//    -> Silently refreshes access_token in background forever without re-login popups!
// 2. Implicit Token flow fallback (when no Client Secret is set)

const DEFAULT_CLIENT_ID = '948690555393-qek0787rac9er5fjpgd7lhdtfnkf9tto.apps.googleusercontent.com';

const STORAGE_KEYS = {
  CLIENT_ID: 'tabgo_oauth_client_id',
  CLIENT_SECRET: 'tabgo_oauth_client_secret',
  AUTH_STATE: 'tabgo_oauth_auth_state',
  LAST_SYNC: 'tabgo_last_sync_meta',
};

const OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'openid',
  'email',
  'profile',
].join(' ');

export function getRedirectUri() {
  return chrome.identity.getRedirectURL();
}

export async function getClientId() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CLIENT_ID);
  return (res[STORAGE_KEYS.CLIENT_ID] || DEFAULT_CLIENT_ID).trim();
}

export async function getClientSecret() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CLIENT_SECRET);
  return (res[STORAGE_KEYS.CLIENT_SECRET] || '').trim();
}

export async function isCustomClientId() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CLIENT_ID);
  const custom = (res[STORAGE_KEYS.CLIENT_ID] || '').trim();
  return Boolean(custom && custom !== DEFAULT_CLIENT_ID);
}

export async function saveClientId(clientId) {
  await chrome.storage.local.set({ [STORAGE_KEYS.CLIENT_ID]: clientId.trim() });
}

export async function saveClientSecret(clientSecret) {
  const val = (clientSecret || '').trim();
  if (val) {
    await chrome.storage.local.set({ [STORAGE_KEYS.CLIENT_SECRET]: val });
  } else {
    await chrome.storage.local.remove(STORAGE_KEYS.CLIENT_SECRET);
  }
}

export async function resetClientId() {
  await chrome.storage.local.remove([STORAGE_KEYS.CLIENT_ID, STORAGE_KEYS.CLIENT_SECRET]);
  return DEFAULT_CLIENT_ID;
}

export async function getAuthState() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.AUTH_STATE);
  return res[STORAGE_KEYS.AUTH_STATE] || null;
}

export async function clearAuthState() {
  await chrome.storage.local.remove(STORAGE_KEYS.AUTH_STATE);
}

export async function getLastSyncMeta() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.LAST_SYNC);
  return res[STORAGE_KEYS.LAST_SYNC] || null;
}

export async function saveLastSyncMeta(meta) {
  await chrome.storage.local.set({ [STORAGE_KEYS.LAST_SYNC]: meta });
}

function base64UrlEncode(bytes) {
  let str = '';
  for (const b of bytes) str += String.fromCharCode(b);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function createPkcePair() {
  const randomBytes = new Uint8Array(32);
  crypto.getRandomValues(randomBytes);
  const verifier = base64UrlEncode(randomBytes);
  const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(hashBuf));
  return { verifier, challenge };
}

function parseHashParams(urlString) {
  const hashIndex = urlString.indexOf('#');
  if (hashIndex === -1) return {};
  const params = new URLSearchParams(urlString.slice(hashIndex + 1));
  const result = {};
  for (const [k, v] of params.entries()) result[k] = v;
  return result;
}

function parseQueryParams(urlString) {
  try {
    const u = new URL(urlString);
    const result = {};
    for (const [k, v] of u.searchParams.entries()) result[k] = v;
    return result;
  } catch {
    return {};
  }
}

async function fetchUserProfile(accessToken) {
  const resp = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!resp.ok) {
    throw new Error(`获取 Google 用户信息失败 (${resp.status})`);
  }
  return resp.json();
}

async function exchangeCodeForTokens({ code, clientId, clientSecret, redirectUri, codeVerifier }) {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: codeVerifier,
  });

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.access_token) {
    throw new Error(
      `换取登录令牌失败 (${resp.status}): ${json.error_description || json.error || '请检查 Client Secret 是否正确'}`
    );
  }
  return json;
}

async function refreshAccessTokenSilently(authState) {
  const [clientId, clientSecret] = await Promise.all([getClientId(), getClientSecret()]);
  if (!authState?.refreshToken || !clientId || !clientSecret) {
    return null;
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: authState.refreshToken,
    grant_type: 'refresh_token',
  });

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok || !json.access_token) {
    return null;
  }

  const expiresInSec = Number(json.expires_in || 3600);
  const updatedState = {
    ...authState,
    accessToken: json.access_token,
    refreshToken: json.refresh_token || authState.refreshToken,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.AUTH_STATE]: updatedState });
  return updatedState;
}

export async function performSignIn({ interactive = true, promptConsent = false } = {}) {
  const [clientId, clientSecret] = await Promise.all([getClientId(), getClientSecret()]);
  if (!clientId) {
    throw new Error('请先点击右上角设置图标，填写 Google OAuth Client ID');
  }

  const redirectUri = getRedirectUri();
  const state = crypto.randomUUID();
  const useAuthCodeFlow = Boolean(clientSecret);

  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', OAUTH_SCOPES);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('include_granted_scopes', 'true');

  let pkce = null;
  if (useAuthCodeFlow) {
    pkce = await createPkcePair();
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('code_challenge', pkce.challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    // Force consent when interactive so Google always returns a refresh_token
    if (interactive) {
      authUrl.searchParams.set('prompt', promptConsent ? 'select_account consent' : 'consent');
    }
  } else {
    authUrl.searchParams.set('response_type', 'token');
    if (promptConsent) {
      authUrl.searchParams.set('prompt', 'select_account consent');
    }
  }

  const responseUrl = await new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow(
      { url: authUrl.toString(), interactive },
      (redirectedTo) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!redirectedTo) {
          reject(new Error('登录已取消或未返回授权结果'));
          return;
        }
        resolve(redirectedTo);
      }
    );
  });

  let accessToken = '';
  let refreshToken = null;
  let expiresInSec = 3600;

  if (useAuthCodeFlow) {
    const q = parseQueryParams(responseUrl);
    if (q.error) throw new Error(`Google 授权失败: ${q.error}`);
    if (!q.code) throw new Error('未获取到授权码，请检查 OAuth 配置');
    if (q.state && q.state !== state) throw new Error('OAuth state 校验失败，请重试');

    const tokens = await exchangeCodeForTokens({
      code: q.code,
      clientId,
      clientSecret,
      redirectUri,
      codeVerifier: pkce.verifier,
    });
    if (tokens.scope && !tokens.scope.includes('drive.file')) {
      throw new Error('登录时未勾选 Google 云端硬盘权限，请重新登录并勾选「Google 云端硬盘」复选框');
    }
    accessToken = tokens.access_token;
    refreshToken = tokens.refresh_token || null;
    expiresInSec = Number(tokens.expires_in || 3600);
  } else {
    const params = parseHashParams(responseUrl);
    if (params.error) throw new Error(`Google 授权失败: ${params.error}`);
    if (!params.access_token) {
      throw new Error('未获取到 access_token，请检查 OAuth Client ID 和重定向 URI 配置');
    }
    if (params.scope && !params.scope.includes('drive.file')) {
      throw new Error('登录时未勾选 Google 云端硬盘权限，请重新登录并勾选「Google 云端硬盘」复选框');
    }
    if (params.state && params.state !== state) throw new Error('OAuth state 校验失败，请重试');
    accessToken = params.access_token;
    expiresInSec = Number(params.expires_in || 3600);
  }

  const expiresAt = Date.now() + expiresInSec * 1000;
  const user = await fetchUserProfile(accessToken);

  // Preserve existing refreshToken if Google didn't send a new one
  const prevAuth = await getAuthState();
  const authState = {
    accessToken,
    refreshToken: refreshToken || prevAuth?.refreshToken || null,
    expiresAt,
    user: {
      email: user.email || '',
      name: user.name || user.email || 'Google User',
      picture: user.picture || '',
    },
  };
  await chrome.storage.local.set({ [STORAGE_KEYS.AUTH_STATE]: authState });
  return authState;
}

export async function signIn(options = {}) {
  if (typeof window === 'undefined') {
    return performSignIn(options);
  }
  const resp = await chrome.runtime.sendMessage({
    type: 'TABGO_SIGN_IN',
    options,
  });
  if (!resp) {
    throw new Error('后台服务未响应，请在扩展管理页点击刷新 TabGo 后重试');
  }
  if (!resp.ok) {
    throw new Error(resp.error || '登录失败');
  }
  return resp.authState;
}

export async function getValidToken(interactiveIfNeeded = true) {
  const authState = await getAuthState();
  const bufferMs = 120 * 1000;
  if (authState && authState.accessToken && authState.expiresAt > Date.now() + bufferMs) {
    return authState.accessToken;
  }

  // 1. Prefer silent refresh_token exchange (zero popups, works in Chrome & Ego!)
  if (authState?.refreshToken) {
    const refreshed = await refreshAccessTokenSilently(authState);
    if (refreshed?.accessToken) {
      return refreshed.accessToken;
    }
  }

  // 2. Fallback to silent launchWebAuthFlow
  try {
    const refreshed = await signIn({ interactive: false });
    return refreshed.accessToken;
  } catch (_) {
    if (!interactiveIfNeeded) {
      throw new Error('登录已过期，请点击「重试」或重新登录 Google 账号');
    }
    const interactiveState = await signIn({ interactive: true });
    return interactiveState.accessToken;
  }
}

export async function signOut() {
  const authState = await getAuthState();
  const tokenToRevoke = authState?.refreshToken || authState?.accessToken;
  if (tokenToRevoke) {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokenToRevoke)}`, {
        method: 'POST',
      });
    } catch (_) {
      // Ignore network errors during revoke
    }
  }
  await clearAuthState();
  await chrome.storage.local.remove(['tabgo_drive_cache_v1', 'tabgo_last_remote_modified_time']);
}
