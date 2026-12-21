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
} from './lib/browserData.js';

const AUTO_SYNC_ALARM = 'tabgo_auto_sync_poll';
const STORAGE_AUTO_SYNC = 'tabgo_auto_sync_enabled';
const STORAGE_SEEN_GROUPS = 'tabgo_seen_remote_group_ids';

let isSyncRunning = false;
let isApplyingRemote = false;
let localChangeTimer = null;

async function isAutoSyncEnabled() {
  const res = await chrome.storage.local.get(STORAGE_AUTO_SYNC);
  return res[STORAGE_AUTO_SYNC] !== false; // Enabled by default
}

async function ensureAutoSyncAlarm() {
  const enabled = await isAutoSyncEnabled();
  if (enabled) {
    chrome.alarms.create(AUTO_SYNC_ALARM, { periodInMinutes: 1 });
  } else {
    chrome.alarms.clear(AUTO_SYNC_ALARM);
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
    const [localData, remoteRes] = await Promise.all([
      readLocalSyncData(),
      loadRemoteData({ interactive: false }),
    ]);

    let latestRemoteData = remoteRes.data;
    let didChange = false;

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

        // Only auto-open brand-new remote tab groups we haven't seen before
        const remoteGroups = latestRemoteData.tabGroups || [];
        const stored = await chrome.storage.local.get(STORAGE_SEEN_GROUPS);
        const seenList = stored[STORAGE_SEEN_GROUPS];

        if (!Array.isArray(seenList)) {
          // First run: record existing remote group IDs so we don't pop open old groups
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

          // Update seen IDs
          for (const g of remoteGroups) {
            if (g.id) seenSet.add(g.id);
          }
          await chrome.storage.local.set({
            [STORAGE_SEEN_GROUPS]: Array.from(seenSet),
          });
        }
      } finally {
        // Brief cooldown so async browser onCreated events from our own pull are ignored
        setTimeout(() => {
          isApplyingRemote = false;
        }, 1200);
      }
    }

    if (didChange) {
      await saveLastSyncMeta({
        time: new Date().toISOString(),
        action: 'auto_sync',
      });
    }
  } catch (err) {
    console.warn('[TabGo AutoSync] skipped:', err?.message || err);
  } finally {
    isSyncRunning = false;
  }
}

function scheduleLocalPush() {
  if (isApplyingRemote) return;
  clearTimeout(localChangeTimer);
  localChangeTimer = setTimeout(() => {
    runAutoSyncCycle({ pullRemote: false });
  }, 5000); // 5s debounce to batch rapid additions
}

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

// Local addition listeners -> auto-push to Drive
chrome.bookmarks.onCreated.addListener(() => {
  scheduleLocalPush();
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
    performSignIn(message.options || {})
      .then(async (authState) => {
        await ensureAutoSyncAlarm();
        sendResponse({ ok: true, authState });
      })
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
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
});
