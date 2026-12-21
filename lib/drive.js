// TabGo Google Drive API v3 client (uses minimal drive.file scope)
// Optimized for minimal bandwidth:
// 1. Caches folderId, fileId, modifiedTime, and last downloaded payload in chrome.storage.local.
// 2. Checks lightweight metadata (~120 bytes) before downloading; skips full download if unchanged.
// 3. Uploads compact JSON (no pretty-print whitespace, ~40% smaller payload).

import { getValidToken, clearAuthState } from './auth.js';

const FOLDER_NAME = 'TabGo';
const FILE_NAME = 'tabgo_sync.json';
const DRIVE_CACHE_KEY = 'tabgo_drive_cache_v1';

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

async function readDriveCache() {
  try {
    const res = await chrome.storage.local.get(DRIVE_CACHE_KEY);
    return res[DRIVE_CACHE_KEY] || {};
  } catch {
    return {};
  }
}

async function writeDriveCache(cache) {
  try {
    await chrome.storage.local.set({ [DRIVE_CACHE_KEY]: cache });
  } catch {
    // Ignore storage errors outside extension context
  }
}

async function clearDriveCache() {
  try {
    await chrome.storage.local.remove(DRIVE_CACHE_KEY);
  } catch {
    // Ignore
  }
}

async function driveFetch(url, options = {}, { interactive = true, allow404 = false } = {}) {
  const token = await getValidToken(interactive);
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);

  const resp = await fetch(url, { ...options, headers });
  if (resp.status === 401) {
    await clearAuthState();
    throw new Error('Google 登录凭证已过期，请重新登录');
  }
  if (allow404 && resp.status === 404) {
    return null;
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    if (resp.status === 403 && errText.includes('insufficient')) {
      await clearAuthState();
      throw new Error('缺少 Google 云端硬盘权限（drive.file）：请重新登录并在 Google 授权页勾选「云端硬盘」权限框');
    }
    throw new Error(`Google Drive API 错误 (${resp.status}): ${errText.slice(0, 200)}`);
  }
  return resp;
}

async function findFolderId(authOpts) {
  const q = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive`;
  const resp = await driveFetch(url, {}, authOpts);
  const json = await resp.json();
  return json.files?.[0]?.id || null;
}

async function ensureFolderId(authOpts, cache) {
  if (cache.folderId) {
    return cache.folderId;
  }
  const existing = await findFolderId(authOpts);
  if (existing) {
    cache.folderId = existing;
    return existing;
  }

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
  cache.folderId = json.id;
  return json.id;
}

async function findDataFile(folderId, authOpts) {
  const q = `name='${FILE_NAME}' and '${folderId}' in parents and trashed=false`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,modifiedTime,webViewLink)&spaces=drive`;
  const resp = await driveFetch(url, {}, authOpts);
  const json = await resp.json();
  return json.files?.[0] || null;
}

async function getFileMetaById(fileId, authOpts) {
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,modifiedTime,webViewLink,trashed`;
  const resp = await driveFetch(url, {}, { ...authOpts, allow404: true });
  if (!resp) return null;
  const meta = await resp.json();
  if (meta.trashed) return null;
  return meta;
}

export async function loadRemoteData({ interactive = true, forceDownload = false } = {}) {
  const authOpts = { interactive };
  const cache = await readDriveCache();

  // Fast path: check tiny metadata (~120 bytes) using cached fileId
  if (cache.fileId) {
    const meta = await getFileMetaById(cache.fileId, authOpts);
    if (meta) {
      if (!forceDownload && cache.data && cache.modifiedTime && meta.modifiedTime === cache.modifiedTime) {
        return {
          exists: true,
          fileId: meta.id,
          webViewLink: meta.webViewLink || cache.webViewLink || null,
          modifiedTime: meta.modifiedTime,
          data: normalizeSyncData(cache.data),
          fromCache: true,
        };
      }
      // File changed remotely -> download updated content
      const downloadResp = await driveFetch(
        `https://www.googleapis.com/drive/v3/files/${meta.id}?alt=media`,
        {},
        authOpts
      );
      const rawJson = await downloadResp.json().catch(() => null);
      const normalized = normalizeSyncData(rawJson);
      await writeDriveCache({
        folderId: cache.folderId || null,
        fileId: meta.id,
        modifiedTime: meta.modifiedTime || null,
        webViewLink: meta.webViewLink || null,
        data: normalized,
      });
      return {
        exists: true,
        fileId: meta.id,
        webViewLink: meta.webViewLink || null,
        modifiedTime: meta.modifiedTime || null,
        data: normalized,
        fromCache: false,
      };
    } else {
      // Cached file was deleted/moved -> clear cache and rediscover
      await clearDriveCache();
    }
  }

  // Discovery path (first run or after cache invalidation)
  const folderId = await findFolderId(authOpts);
  if (!folderId) {
    return { exists: false, fileId: null, webViewLink: null, modifiedTime: null, data: createEmptySyncData() };
  }

  const file = await findDataFile(folderId, authOpts);
  if (!file) {
    await writeDriveCache({ folderId, fileId: null, modifiedTime: null, webViewLink: null, data: null });
    return { exists: false, fileId: null, webViewLink: null, modifiedTime: null, data: createEmptySyncData() };
  }

  const downloadResp = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`,
    {},
    authOpts
  );
  const rawJson = await downloadResp.json().catch(() => null);
  const normalized = normalizeSyncData(rawJson);

  await writeDriveCache({
    folderId,
    fileId: file.id,
    modifiedTime: file.modifiedTime || null,
    webViewLink: file.webViewLink || null,
    data: normalized,
  });

  return {
    exists: true,
    fileId: file.id,
    webViewLink: file.webViewLink || null,
    modifiedTime: file.modifiedTime || null,
    data: normalized,
    fromCache: false,
  };
}

export async function saveRemoteData(syncData, { interactive = true } = {}) {
  const authOpts = { interactive };
  const cache = await readDriveCache();

  const payload = normalizeSyncData(syncData);
  payload.updatedAt = new Date().toISOString();

  // Compact JSON without indentation saves ~40% upload bandwidth
  const compactJson = JSON.stringify(payload);
  const boundary = '-------TabGoSyncBoundary' + Date.now();

  let fileId = cache.fileId || null;
  let folderId = cache.folderId || null;

  if (!fileId) {
    folderId = await ensureFolderId(authOpts, cache);
    const existingFile = await findDataFile(folderId, authOpts);
    fileId = existingFile?.id || null;
  }

  const buildMultipartBody = (metadata) =>
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${compactJson}\r\n` +
    `--${boundary}--`;

  let resp = null;
  if (fileId) {
    // Fast path: direct PATCH using cached fileId (single request!)
    resp = await driveFetch(
      `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=multipart&fields=id,modifiedTime,webViewLink`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: buildMultipartBody({ name: FILE_NAME, mimeType: 'application/json' }),
      },
      { ...authOpts, allow404: true }
    );
  }

  if (!resp) {
    // Fallback if file doesn't exist yet or cached fileId returned 404
    cache.folderId = null;
    folderId = await ensureFolderId(authOpts, cache);
    resp = await driveFetch(
      `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime,webViewLink`,
      {
        method: 'POST',
        headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
        body: buildMultipartBody({
          name: FILE_NAME,
          mimeType: 'application/json',
          parents: [folderId],
        }),
      },
      authOpts
    );
  }

  const saved = await resp.json();
  const modifiedTime = saved.modifiedTime || payload.updatedAt;

  // Update local Drive cache so subsequent checks download 0 bytes if unchanged
  await writeDriveCache({
    folderId,
    fileId: saved.id,
    modifiedTime,
    webViewLink: saved.webViewLink || cache.webViewLink || null,
    data: payload,
  });

  // Record seen remote tabGroup IDs and last known modifiedTime
  try {
    const stored = await chrome.storage.local.get('tabgo_seen_remote_group_ids');
    const seen = new Set(Array.isArray(stored.tabgo_seen_remote_group_ids) ? stored.tabgo_seen_remote_group_ids : []);
    for (const g of payload.tabGroups || []) {
      if (g.id) seen.add(g.id);
    }
    await chrome.storage.local.set({
      tabgo_seen_remote_group_ids: Array.from(seen),
      tabgo_last_remote_modified_time: modifiedTime,
    });
  } catch (_) {
    // Ignore storage errors outside extension context
  }

  return {
    exists: true,
    fileId: saved.id,
    webViewLink: saved.webViewLink || cache.webViewLink || null,
    modifiedTime,
    data: payload,
  };
}
