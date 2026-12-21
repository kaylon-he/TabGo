// TabGo Google OAuth 2.0 helper (compatible with Chrome and Ego)
// Uses chrome.identity.launchWebAuthFlow with minimal drive.file scope.

const DEFAULT_CLIENT_ID = '948690555393-qek0787rac9er5fjpgd7lhdtfnkf9tto.apps.googleusercontent.com';

const STORAGE_KEYS = {
  CLIENT_ID: 'tabgo_oauth_client_id',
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

export async function isCustomClientId() {
  const res = await chrome.storage.local.get(STORAGE_KEYS.CLIENT_ID);
  const custom = (res[STORAGE_KEYS.CLIENT_ID] || '').trim();
  return Boolean(custom && custom !== DEFAULT_CLIENT_ID);
}

export async function saveClientId(clientId) {
  await chrome.storage.local.set({ [STORAGE_KEYS.CLIENT_ID]: clientId.trim() });
}

export async function resetClientId() {
  await chrome.storage.local.remove(STORAGE_KEYS.CLIENT_ID);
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

function parseHashParams(urlString) {
  const hashIndex = urlString.indexOf('#');
  if (hashIndex === -1) return {};
  const hash = urlString.slice(hashIndex + 1);
  const params = new URLSearchParams(hash);
  const result = {};
  for (const [k, v] of params.entries()) {
    result[k] = v;
  }
  return result;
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

export async function performSignIn({ interactive = true, promptConsent = false } = {}) {
  const clientId = await getClientId();
  if (!clientId) {
    throw new Error('请先点击右上角设置图标，填写 Google OAuth Client ID');
  }

  const redirectUri = getRedirectUri();
  const state = crypto.randomUUID();
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'token');
  authUrl.searchParams.set('scope', OAUTH_SCOPES);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('include_granted_scopes', 'true');
  if (promptConsent) {
    authUrl.searchParams.set('prompt', 'select_account consent');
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

  const params = parseHashParams(responseUrl);
  if (params.error) {
    throw new Error(`Google 授权失败: ${params.error}`);
  }
  if (!params.access_token) {
    throw new Error('未获取到 access_token，请检查 OAuth Client ID 和重定向 URI 配置');
  }
  if (params.state && params.state !== state) {
    throw new Error('OAuth state 校验失败，请重试');
  }

  const expiresInSec = Number(params.expires_in || 3600);
  const expiresAt = Date.now() + expiresInSec * 1000;
  const user = await fetchUserProfile(params.access_token);

  const authState = {
    accessToken: params.access_token,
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
  // If running in Service Worker, execute directly
  if (typeof window === 'undefined') {
    return performSignIn(options);
  }
  // Delegate to background service worker so popup blur/close never aborts OAuth callback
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

  try {
    const refreshed = await signIn({ interactive: false });
    return refreshed.accessToken;
  } catch (_) {
    if (!interactiveIfNeeded) {
      throw new Error('登录已过期，请重新点击「登录 Google 账号」');
    }
    const interactiveState = await signIn({ interactive: true });
    return interactiveState.accessToken;
  }
}

export async function signOut() {
  const authState = await getAuthState();
  if (authState?.accessToken) {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(authState.accessToken)}`, {
        method: 'POST',
      });
    } catch (_) {
      // Ignore network errors during revoke
    }
  }
  await clearAuthState();
}
