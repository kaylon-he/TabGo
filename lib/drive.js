// TabGo Google Drive API v3 client (uses minimal drive.file scope)
// Stores sync data in: Google Drive / TabGo / tabgo_sync.json

import { getValidToken, clearAuthState } from './auth.js';

const FOLDER_NAME = 'TabGo';
const FILE_NAME = 'tabgo_sync.json';

export function createEmptySyncData() {
  return {
    version: 1,
    updatedAt: null,
    bookmarks: {
      bookmarksBar: [],
      otherBookmarks: [],
      mobileBookmarks: [],
    },
    tabGroups: [],
  };
}

export function normalizeSyncData(raw) {
  const base = createEmptySyncData();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: raw.version || 1,
    updatedAt: raw.updatedAt || null,
    bookmarks: {
      bookmarksBar: Array.isArray(raw.bookmarks?.bookmarksBar) ? raw.bookmarks.bookmarksBar : [],
      otherBookmarks: Array.isArray(raw.bookmarks?.otherBookmarks) ? raw.bookmarks.otherBookmarks : [],
      mobileBookmarks: Array.isArray(raw.bookmarks?.mobileBookmarks) ? raw.bookmarks.mobileBookmarks : [],
    },
    tabGroups: Array.isArray(raw.tabGroups) ? raw.tabGroups : [],
  };
}

async function driveFetch(url, options = {}, { interactive = true } = {}) {
  const token = await getValidToken(interactive);
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);

  const resp = await fetch(url, { ...options, headers });
  if (resp.status === 401) {
    await clearAuthState();
    throw new Error('Google 登录凭证已过期，请重新登录');
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Google Drive API 错误 (${resp.status}): ${errText.slice(0, 200)}`);
  }
  return resp;
}

async function findFolderId(authOpts) {
  const q = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&spaces=drive`;
  const resp = await driveFetch(url, {}, authOpts);
  const json = await resp.json();
  return json.files?.[0]?.id || null;
}

async function ensureFolderId(authOpts) {
  const existing = await findFolderId(authOpts);
  if (existing) return existing;

  const resp = await driveFetch(
    'https://www.googleapis.com/drive/v3/files?fields=id',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: FOLDER_NAME,
        mimeType: 'application/vnd.google-apps.folder',
      }),
    },
    authOpts
  );
  const json = await resp.json();
  return json.id;
}

async function findDataFile(folderId, authOpts) {
  const q = `name='${FILE_NAME}' and '${folderId}' in parents and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime,webViewLink)&spaces=drive`;
  const resp = await driveFetch(url, {}, authOpts);
  const json = await resp.json();
  return json.files?.[0] || null;
}

export async function loadRemoteData({ interactive = true } = {}) {
  const authOpts = { interactive };
  const folderId = await findFolderId(authOpts);
  if (!folderId) {
    return { exists: false, fileId: null, webViewLink: null, modifiedTime: null, data: createEmptySyncData() };
  }

  const file = await findDataFile(folderId, authOpts);
  if (!file) {
    return { exists: false, fileId: null, webViewLink: null, modifiedTime: null, data: createEmptySyncData() };
  }

  const downloadResp = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`,
    {},
    authOpts
  );
  const rawJson = await downloadResp.json().catch(() => null);
  return {
    exists: true,
    fileId: file.id,
    webViewLink: file.webViewLink || null,
    modifiedTime: file.modifiedTime || null,
    data: normalizeSyncData(rawJson),
  };
}

export async function saveRemoteData(syncData, { interactive = true } = {}) {
  const authOpts = { interactive };
  const folderId = await ensureFolderId(authOpts);
  const existingFile = await findDataFile(folderId, authOpts);

  const payload = normalizeSyncData(syncData);
  payload.updatedAt = new Date().toISOString();

  const boundary = '-------TabGoSyncBoundary' + Date.now();
  const metadata = existingFile
    ? { name: FILE_NAME, mimeType: 'application/json' }
    : { name: FILE_NAME, mimeType: 'application/json', parents: [folderId] };

  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(payload, null, 2)}\r\n` +
    `--${boundary}--`;

  const uploadUrl = existingFile
    ? `https://www.googleapis.com/upload/drive/v3/files/${existingFile.id}?uploadType=multipart&fields=id,modifiedTime,webViewLink`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime,webViewLink`;

  const resp = await driveFetch(
    uploadUrl,
    {
      method: existingFile ? 'PATCH' : 'POST',
      headers: {
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    },
    authOpts
  );

  const saved = await resp.json();

  // Record all saved remote tabGroup IDs as already seen by this browser
  // so background auto-sync never bounces our own uploaded groups back open
  try {
    const stored = await chrome.storage.local.get('tabgo_seen_remote_group_ids');
    const seen = new Set(Array.isArray(stored.tabgo_seen_remote_group_ids) ? stored.tabgo_seen_remote_group_ids : []);
    for (const g of payload.tabGroups || []) {
      if (g.id) seen.add(g.id);
    }
    await chrome.storage.local.set({ tabgo_seen_remote_group_ids: Array.from(seen) });
  } catch (_) {
    // Ignore storage errors outside extension context
  }

  return {
    exists: true,
    fileId: saved.id,
    webViewLink: saved.webViewLink || null,
    modifiedTime: saved.modifiedTime || payload.updatedAt,
    data: payload,
  };
}
