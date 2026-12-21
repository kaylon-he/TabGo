// TabGo Background Service Worker (MV3)
// 1. Handles OAuth sign-in so closing the popup never interrupts login.
// 2. Runs additive-only bidirectional Auto-Sync:
//    - Local additions (bookmarks / folders / tab groups) -> debounced auto-push to Google Drive
//    - Remote additions (polled every 1 min) -> auto-pull into local browser (additive only, loop-safe)

import { performSignIn, getAuthState, saveLastSyncMeta } from './lib/auth.js';
import { loadRemoteData, saveRemoteData } from './lib/drive.js';
import { computeAdditiveMerge } from './lib/merge.js';
import {
  readLocalSyncData,
  applyAdditiveBookmarksToLocal,
  applyNewTabGroupsToLocal,
  overwriteLocalBookmarks,
} from './lib/browserData.js';

const AUTO_SYNC_ALARM = 'tabgo_auto_sync_poll';
const FALLBACK_SYNC_MINUTES = 240; // 4 hours fallback sync
const STORAGE_AUTO_SYNC = 'tabgo_auto_sync_enabled';
const STORAGE_AUTO_DELETE = 'tabgo_auto_sync_delete';
const STORAGE_SEEN_GROUPS = 'tabgo_seen_remote_group_ids';
const STORAGE_SYNC_STATUS = 'tabgo_auto_sync_status';
const STORAGE_LAST_REMOTE_MOD = 'tabgo_last_remote_modified_time';

let isSyncRunning = false;
let isApplyingRemote = false;
let localChangeTimer = null;
let deleteTimer = null;
let lastFocusCheckAt = 0;
let pendingDeletedUrls = new Set();
let pendingDeletedFolderTitles = new Set();

async function setSyncStatus(state, message = '') {
  await chrome.storage.local.set({
    [STORAGE_SYNC_STATUS]: {
      state, // 'ok' | 'auth_expired' | 'error'
      message,
      time: new Date().toISOString(),
    },
  });
  if (state === 'auth_expired' || state === 'error') {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: state === 'auth_expired' ? '#f59e0b' : '#dc2626' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

async function isAutoSyncEnabled() {
  const res = await chrome.storage.local.get(STORAGE_AUTO_SYNC);
  return res[STORAGE_AUTO_SYNC] !== false; // Enabled by default
}

async function isAutoDeleteEnabled() {
  const res = await chrome.storage.local.get(STORAGE_AUTO_DELETE);
  return Boolean(res[STORAGE_AUTO_DELETE]); // OFF by default
}

async function ensureAutoSyncAlarm() {
  const enabled = await isAutoSyncEnabled();
  if (enabled) {
    const existing = await chrome.alarms.get(AUTO_SYNC_ALARM);
    if (!existing || existing.periodInMinutes !== FALLBACK_SYNC_MINUTES) {
      await chrome.alarms.clear(AUTO_SYNC_ALARM);
      chrome.alarms.create(AUTO_SYNC_ALARM, { periodInMinutes: FALLBACK_SYNC_MINUTES });
    }
  } else {
    await chrome.alarms.clear(AUTO_SYNC_ALARM);
  }
}

async function runAutoSyncCycle({ pullRemote = true } = {}) {
  if (isSyncRunning) return;
  const enabled = await isAutoSyncEnabled();
  if (!enabled) return;

  const auth = await getAuthState();
  if (!auth || !auth.user) return;

  isSyncRunning = true;
  try {
    const [localData, remoteRes, deleteOn, lastModObj] = await Promise.all([
      readLocalSyncData(),
      loadRemoteData({ interactive: false }),
      isAutoDeleteEnabled(),
      chrome.storage.local.get(STORAGE_LAST_REMOTE_MOD),
    ]);

    const lastKnownRemoteMod = lastModObj[STORAGE_LAST_REMOTE_MOD] || null;
    const remoteChangedByOther =
      remoteRes.exists &&
      remoteRes.modifiedTime &&
      (!lastKnownRemoteMod || remoteRes.modifiedTime !== lastKnownRemoteMod);

    let latestRemoteData = remoteRes.data;
    let didChange = false;

    // If BOTH sync-add and sync-delete are ON, and remote was updated elsewhere,
    // pull remote deletions to local FIRST so deleted items aren't pushed back to Drive.
    if (pullRemote && deleteOn && remoteChangedByOther) {
      isApplyingRemote = true;
      try {
        await overwriteLocalBookmarks(latestRemoteData.bookmarks);
        await chrome.storage.local.set({
          [STORAGE_LAST_REMOTE_MOD]: remoteRes.modifiedTime,
        });
        didChange = true;
      } finally {
        setTimeout(() => {
          isApplyingRemote = false;
        }, 1200);
      }
    } else {
      // 1. Local -> Remote (Additive Only)
      const mergeRes = computeAdditiveMerge(localData, latestRemoteData, {
        includeBookmarks: true,
        includeTabGroups: true,
      });

      if (mergeRes.hasChanges || !remoteRes.exists) {
        const saved = await saveRemoteData(mergeRes.mergedData, { interactive: false });
        latestRemoteData = saved.data;
        didChange = true;
      }

      // 2. Remote -> Local (Additive Only, loop-guarded)
      if (pullRemote && (remoteRes.exists || didChange)) {
        isApplyingRemote = true;
        try {
          const addedBookmarks = await applyAdditiveBookmarksToLocal(latestRemoteData.bookmarks);
          if (addedBookmarks > 0) didChange = true;

          if (remoteRes.modifiedTime) {
            await chrome.storage.local.set({
              [STORAGE_LAST_REMOTE_MOD]: remoteRes.modifiedTime,
            });
          }

          // Only auto-open brand-new remote tab groups we haven't seen before
          const remoteGroups = latestRemoteData.tabGroups || [];
          const stored = await chrome.storage.local.get(STORAGE_SEEN_GROUPS);
          const seenList = stored[STORAGE_SEEN_GROUPS];

          if (!Array.isArray(seenList)) {
            await chrome.storage.local.set({
              [STORAGE_SEEN_GROUPS]: remoteGroups.map((g) => g.id),
            });
          } else {
            const seenSet = new Set(seenList);
            const localOpenTitles = new Set(
              (localData.tabGroups || []).map((g) => (g.title || '').trim())
            );
            const brandNewGroups = remoteGroups.filter(
              (g) => g.id && !seenSet.has(g.id) && !localOpenTitles.has((g.title || '').trim())
            );

            if (brandNewGroups.length > 0) {
              const addedGroups = await applyNewTabGroupsToLocal(brandNewGroups);
              if (addedGroups > 0) didChange = true;
            }

            for (const g of remoteGroups) {
              if (g.id) seenSet.add(g.id);
            }
            await chrome.storage.local.set({
              [STORAGE_SEEN_GROUPS]: Array.from(seenSet),
            });
          }
        } finally {
          setTimeout(() => {
            isApplyingRemote = false;
          }, 1200);
        }
      }
    }

    if (didChange) {
      await saveLastSyncMeta({
        time: new Date().toISOString(),
        action: 'auto_sync',
      });
    }
    await setSyncStatus('ok', '');
  } catch (err) {
    const msg = err?.message || String(err);
    console.warn('[TabGo AutoSync] skipped:', msg);
    if (msg.includes('过期') || msg.includes('登录') || msg.includes('401')) {
      await setSyncStatus('auth_expired', 'Google 登录凭证已过期（1 小时有效），请点击任意同步或重新登录以恢复自动同步');
    } else {
      await setSyncStatus('error', msg);
    }
  } finally {
    isSyncRunning = false;
  }
}

function scheduleLocalPush() {
  if (isApplyingRemote) return;
  clearTimeout(localChangeTimer);
  localChangeTimer = setTimeout(() => {
    runAutoSyncCycle({ pullRemote: false });
  }, 2000); // 2s debounce to batch rapid additions while staying snappy in MV3
}

function collectDeletedTargets(node) {
  if (!node) return;
  if (node.url) {
    pendingDeletedUrls.add(node.url.trim());
  } else {
    if (node.title) pendingDeletedFolderTitles.add(node.title.trim());
    for (const child of node.children || []) {
      collectDeletedTargets(child);
    }
  }
}

function pruneRemoteNodes(nodes, urlsToDelete, foldersToDelete) {
  let removed = 0;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (n.type === 'bookmark' && n.url && urlsToDelete.has(n.url.trim())) {
      nodes.splice(i, 1);
      removed += 1;
    } else if (n.type === 'folder') {
      if (foldersToDelete.has((n.title || '').trim())) {
        nodes.splice(i, 1);
        removed += 1;
      } else if (Array.isArray(n.children)) {
        removed += pruneRemoteNodes(n.children, urlsToDelete, foldersToDelete);
      }
    }
  }
  return removed;
}

async function flushPendingDeletions() {
  if (isSyncRunning) {
    deleteTimer = setTimeout(flushPendingDeletions, 1500);
    return;
  }
  const [syncOn, deleteOn] = await Promise.all([isAutoSyncEnabled(), isAutoDeleteEnabled()]);
  if (!syncOn || !deleteOn) {
    pendingDeletedUrls.clear();
    pendingDeletedFolderTitles.clear();
    return;
  }
  if (pendingDeletedUrls.size === 0 && pendingDeletedFolderTitles.size === 0) return;

  const auth = await getAuthState();
  if (!auth || !auth.user) return;

  const urlsCopy = new Set(pendingDeletedUrls);
  const foldersCopy = new Set(pendingDeletedFolderTitles);
  pendingDeletedUrls.clear();
  pendingDeletedFolderTitles.clear();

  isSyncRunning = true;
  try {
    const remoteRes = await loadRemoteData({ interactive: false });
    if (!remoteRes.exists) return;

    let totalRemoved = 0;
    for (const rk of ['bookmarksBar', 'otherBookmarks', 'mobileBookmarks']) {
      if (Array.isArray(remoteRes.data.bookmarks?.[rk])) {
        totalRemoved += pruneRemoteNodes(remoteRes.data.bookmarks[rk], urlsCopy, foldersCopy);
      }
    }

    if (totalRemoved > 0) {
      await saveRemoteData(remoteRes.data, { interactive: false });
      await saveLastSyncMeta({
        time: new Date().toISOString(),
        action: 'auto_delete',
      });
    }
    await setSyncStatus('ok', '');
  } catch (err) {
    const msg = err?.message || String(err);
    console.warn('[TabGo AutoDelete] skipped:', msg);
    if (msg.includes('过期') || msg.includes('登录') || msg.includes('401')) {
      await setSyncStatus('auth_expired', 'Google 登录凭证已过期（1 小时有效），请点击同步或重新登录以恢复自动同步');
    } else {
      await setSyncStatus('error', msg);
    }
  } finally {
    isSyncRunning = false;
  }
}

function scheduleRemoteDelete(removedNode) {
  if (isApplyingRemote) return;
  collectDeletedTargets(removedNode);
  clearTimeout(deleteTimer);
  deleteTimer = setTimeout(flushPendingDeletions, 2000);
}

// Ensure alarm exists whenever the Service Worker wakes up
ensureAutoSyncAlarm();

// Lifecycle hooks
chrome.runtime.onInstalled.addListener(async () => {
  await ensureAutoSyncAlarm();
  console.log('TabGo extension installed.');
});

chrome.runtime.onStartup.addListener(async () => {
  await ensureAutoSyncAlarm();
  runAutoSyncCycle({ pullRemote: true });
});

// Periodic remote check (every 1 minute)
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_SYNC_ALARM) {
    runAutoSyncCycle({ pullRemote: true });
  }
});

// Check remote timestamp when user switches back to this browser (20s cooldown, ~120 bytes if unchanged)
if (chrome.windows && chrome.windows.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    const now = Date.now();
    if (now - lastFocusCheckAt < 20 * 1000) return;
    lastFocusCheckAt = now;
    runAutoSyncCycle({ pullRemote: true });
  });
}

// Local addition listeners -> auto-push to Drive
chrome.bookmarks.onCreated.addListener(() => {
  scheduleLocalPush();
});
chrome.bookmarks.onMoved.addListener(() => {
  scheduleLocalPush();
});
chrome.bookmarks.onChanged.addListener(() => {
  scheduleLocalPush();
});
chrome.bookmarks.onRemoved.addListener(async (_id, removeInfo) => {
  if (isApplyingRemote) return;
  const deleteOn = await isAutoDeleteEnabled();
  if (!deleteOn) return;
  scheduleRemoteDelete(removeInfo?.node);
});

if (chrome.tabGroups) {
  chrome.tabGroups.onCreated.addListener(() => {
    scheduleLocalPush();
  });
  chrome.tabGroups.onUpdated.addListener(() => {
    scheduleLocalPush();
  });
}

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab && tab.groupId !== undefined && tab.groupId !== -1) {
    scheduleLocalPush();
  }
});

// Messages from Popup / Manager
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'TABGO_SIGN_IN') {
    chrome.storage.local.remove('tabgo_last_auth_error').catch(() => {});
    performSignIn(message.options || {})
      .then(async (authState) => {
        await chrome.storage.local.remove('tabgo_last_auth_error');
        await setSyncStatus('ok', '');
        await ensureAutoSyncAlarm();
        runAutoSyncCycle({ pullRemote: true });
        sendResponse({ ok: true, authState });
      })
      .catch(async (err) => {
        const msg = err?.message || String(err);
        await chrome.storage.local.set({ tabgo_last_auth_error: msg }).catch(() => {});
        sendResponse({ ok: false, error: msg });
      });
    return true;
  }

  if (message?.type === 'TABGO_SET_AUTO_SYNC') {
    const enabled = Boolean(message.enabled);
    chrome.storage.local
      .set({ [STORAGE_AUTO_SYNC]: enabled })
      .then(async () => {
        await ensureAutoSyncAlarm();
        if (enabled) {
          runAutoSyncCycle({ pullRemote: true });
        }
        sendResponse({ ok: true, enabled });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === 'TABGO_SET_AUTO_DELETE') {
    const enabled = Boolean(message.enabled);
    chrome.storage.local
      .set({ [STORAGE_AUTO_DELETE]: enabled })
      .then(() => sendResponse({ ok: true, enabled }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === 'TABGO_CLEAR_SYNC_ERROR') {
    setSyncStatus('ok', '')
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }

  if (message?.type === 'TABGO_APPLY_REMOTE_BOOKMARKS') {
    (async () => {
      isApplyingRemote = true;
      try {
        await overwriteLocalBookmarks(message.bookmarks);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      } finally {
        setTimeout(() => {
          isApplyingRemote = false;
        }, 1200);
      }
    })();
    return true;
  }
});
