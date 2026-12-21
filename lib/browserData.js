// TabGo Browser Data Reader & Overwriter
// Interfaces with chrome.bookmarks, chrome.tabs, and chrome.tabGroups APIs.

import { genId, VALID_GROUP_COLORS } from './merge.js';

function convertBookmarkNode(chromeNode) {
  if (chromeNode.url) {
    return {
      id: genId('bm'),
      type: 'bookmark',
      title: chromeNode.title || chromeNode.url,
      url: chromeNode.url,
    };
  }
  return {
    id: genId('fld'),
    type: 'folder',
    title: chromeNode.title || '',
    children: (chromeNode.children || []).map(convertBookmarkNode),
  };
}

function findRootFolders(rootChildren) {
  const roots = {
    bookmarksBar: null,
    otherBookmarks: null,
    mobileBookmarks: null,
  };

  for (const child of rootChildren || []) {
    if (child.id === '1' || child.folderType === 'bookmarks-bar') {
      roots.bookmarksBar = child;
    } else if (child.id === '2' || child.folderType === 'other') {
      roots.otherBookmarks = child;
    } else if (child.id === '3' || child.folderType === 'mobile') {
      roots.mobileBookmarks = child;
    }
  }

  // Fallback by index if a Chromium fork uses non-standard IDs
  if (!roots.bookmarksBar && rootChildren?.[0]) roots.bookmarksBar = rootChildren[0];
  if (!roots.otherBookmarks && rootChildren?.[1]) roots.otherBookmarks = rootChildren[1];
  if (!roots.mobileBookmarks && rootChildren?.[2]) roots.mobileBookmarks = rootChildren[2];

  return roots;
}

export async function readLocalBookmarks() {
  const tree = await chrome.bookmarks.getTree();
  const rootChildren = tree?.[0]?.children || [];
  const roots = findRootFolders(rootChildren);

  return {
    bookmarksBar: (roots.bookmarksBar?.children || []).map(convertBookmarkNode),
    otherBookmarks: (roots.otherBookmarks?.children || []).map(convertBookmarkNode),
    mobileBookmarks: (roots.mobileBookmarks?.children || []).map(convertBookmarkNode),
  };
}

function isSyncableTabUrl(url) {
  if (!url) return false;
  // Skip TabGo's own extension pages so we don't duplicate manager.html
  if (url.startsWith(`chrome-extension://${chrome.runtime.id}/`)) return false;
  return true;
}

export async function readLocalTabGroups() {
  if (!chrome.tabGroups) return [];

  const [groups, tabs] = await Promise.all([
    chrome.tabGroups.query({}),
    chrome.tabs.query({}),
  ]);

  const groupMap = new Map();
  for (const g of groups) {
    groupMap.set(g.id, {
      id: genId('grp'),
      title: g.title || '',
      color: VALID_GROUP_COLORS.includes(g.color) ? g.color : 'blue',
      collapsed: Boolean(g.collapsed),
      tabs: [],
    });
  }

  // Keep tabs in their natural window/index order
  const sortedTabs = [...tabs].sort((a, b) => (a.windowId - b.windowId) || (a.index - b.index));
  for (const tab of sortedTabs) {
    if (tab.groupId !== undefined && tab.groupId !== -1 && groupMap.has(tab.groupId)) {
      const url = tab.url || tab.pendingUrl || '';
      if (!isSyncableTabUrl(url)) continue;
      groupMap.get(tab.groupId).tabs.push({
        id: genId('tab'),
        title: tab.title || url,
        url,
      });
    }
  }

  // Merge duplicate groups with the same title across windows/instances
  const mergedByTitle = new Map();
  for (const g of groupMap.values()) {
    if (g.tabs.length === 0) continue;
    const key = (g.title || '').trim();
    if (!mergedByTitle.has(key)) {
      const seenUrls = new Set();
      const uniqueTabs = [];
      for (const t of g.tabs) {
        const u = t.url.trim();
        if (!seenUrls.has(u)) {
          seenUrls.add(u);
          uniqueTabs.push(t);
        }
      }
      mergedByTitle.set(key, { ...g, title: key, tabs: uniqueTabs });
    } else {
      const existing = mergedByTitle.get(key);
      const seenUrls = new Set(existing.tabs.map((t) => t.url.trim()));
      for (const t of g.tabs) {
        const u = t.url.trim();
        if (!seenUrls.has(u)) {
          seenUrls.add(u);
          existing.tabs.push(t);
        }
      }
    }
  }

  return Array.from(mergedByTitle.values());
}

export async function readLocalSyncData() {
  const [bookmarks, tabGroups] = await Promise.all([
    readLocalBookmarks(),
    readLocalTabGroups(),
  ]);
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    bookmarks,
    tabGroups,
  };
}

async function clearFolderChildren(parentId) {
  if (!parentId) return;
  const children = await chrome.bookmarks.getChildren(parentId);
  for (const child of children) {
    if (child.url) {
      await chrome.bookmarks.remove(child.id);
    } else {
      await chrome.bookmarks.removeTree(child.id);
    }
  }
}

async function createBookmarkNodes(parentId, nodes) {
  if (!parentId) return;
  for (const node of nodes || []) {
    if (node.type === 'folder') {
      const created = await chrome.bookmarks.create({
        parentId,
        title: node.title || '',
      });
      await createBookmarkNodes(created.id, node.children || []);
    } else if (node.type === 'bookmark' && node.url) {
      await chrome.bookmarks.create({
        parentId,
        title: node.title || node.url,
        url: node.url,
      });
    }
  }
}

export async function overwriteLocalBookmarks(remoteBookmarks) {
  const tree = await chrome.bookmarks.getTree();
  const rootChildren = tree?.[0]?.children || [];
  const roots = findRootFolders(rootChildren);

  if (roots.bookmarksBar) {
    await clearFolderChildren(roots.bookmarksBar.id);
    await createBookmarkNodes(roots.bookmarksBar.id, remoteBookmarks?.bookmarksBar || []);
  }
  if (roots.otherBookmarks) {
    await clearFolderChildren(roots.otherBookmarks.id);
    await createBookmarkNodes(roots.otherBookmarks.id, remoteBookmarks?.otherBookmarks || []);
  }
  if (roots.mobileBookmarks && Array.isArray(remoteBookmarks?.mobileBookmarks) && remoteBookmarks.mobileBookmarks.length > 0) {
    await clearFolderChildren(roots.mobileBookmarks.id);
    await createBookmarkNodes(roots.mobileBookmarks.id, remoteBookmarks.mobileBookmarks);
  }
}

export async function overwriteLocalTabGroups(remoteTabGroups) {
  if (!chrome.tabGroups) return;

  const currentWindow = await chrome.windows.getCurrent();
  const windowId = currentWindow.id;

  // Record existing grouped tabs in this window so we can remove them AFTER creating new ones
  // (Prevents the browser window from accidentally closing if all tabs were grouped)
  const existingTabs = await chrome.tabs.query({ windowId });
  const oldGroupedTabIds = existingTabs
    .filter((t) => t.groupId !== undefined && t.groupId !== -1 && isSyncableTabUrl(t.url || t.pendingUrl || ''))
    .map((t) => t.id);

  // Create new groups from remote
  for (const group of remoteTabGroups || []) {
    const validTabs = (group.tabs || []).filter((t) => t.url);
    if (validTabs.length === 0) continue;

    const createdTabIds = [];
    for (const tab of validTabs) {
      try {
        const created = await chrome.tabs.create({
          windowId,
          url: tab.url,
          active: false,
        });
        if (created?.id) createdTabIds.push(created.id);
      } catch (err) {
        console.warn('Skipping invalid tab URL:', tab.url, err);
      }
    }

    if (createdTabIds.length > 0) {
      const newGroupId = await chrome.tabs.group({
        tabIds: createdTabIds,
        createProperties: { windowId },
      });
      await chrome.tabGroups.update(newGroupId, {
        title: group.title || '',
        color: VALID_GROUP_COLORS.includes(group.color) ? group.color : 'blue',
        collapsed: true, // Always keep recreated tab groups neatly collapsed
      });
    }
  }

  // Remove old grouped tabs
  if (oldGroupedTabIds.length > 0) {
    try {
      await chrome.tabs.remove(oldGroupedTabIds);
    } catch (err) {
      console.warn('Could not remove some old grouped tabs:', err);
    }
  }
}

export function triggerJsonDownload(data, filenamePrefix = 'tabgo-backup') {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${filenamePrefix}-${ts}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ==================== ADDITIVE PULL (Remote -> Local, NEVER deletes) ====================
async function mergeRemoteNodesIntoLocalFolder(parentId, remoteNodes) {
  let addedCount = 0;
  if (!parentId || !Array.isArray(remoteNodes) || remoteNodes.length === 0) return 0;

  const localChildren = await chrome.bookmarks.getChildren(parentId);

  for (const rNode of remoteNodes) {
    if (rNode.type === 'folder') {
      const targetTitle = (rNode.title || '').trim();
      let match = localChildren.find((c) => !c.url && (c.title || '').trim() === targetTitle);
      if (!match) {
        match = await chrome.bookmarks.create({
          parentId,
          title: rNode.title || '',
        });
        localChildren.push(match);
        addedCount += 1;
      }
      addedCount += await mergeRemoteNodesIntoLocalFolder(match.id, rNode.children || []);
    } else if (rNode.type === 'bookmark' && rNode.url) {
      const targetUrl = rNode.url.trim();
      const exists = localChildren.some((c) => c.url && c.url.trim() === targetUrl);
      if (!exists) {
        const created = await chrome.bookmarks.create({
          parentId,
          title: rNode.title || targetUrl,
          url: targetUrl,
        });
        localChildren.push(created);
        addedCount += 1;
      }
    }
  }
  return addedCount;
}

export async function applyAdditiveBookmarksToLocal(remoteBookmarks) {
  const tree = await chrome.bookmarks.getTree();
  const rootChildren = tree?.[0]?.children || [];
  const roots = findRootFolders(rootChildren);
  let totalAdded = 0;

  if (roots.bookmarksBar) {
    totalAdded += await mergeRemoteNodesIntoLocalFolder(
      roots.bookmarksBar.id,
      remoteBookmarks?.bookmarksBar || []
    );
  }
  if (roots.otherBookmarks) {
    totalAdded += await mergeRemoteNodesIntoLocalFolder(
      roots.otherBookmarks.id,
      remoteBookmarks?.otherBookmarks || []
    );
  }
  if (roots.mobileBookmarks && Array.isArray(remoteBookmarks?.mobileBookmarks) && remoteBookmarks.mobileBookmarks.length > 0) {
    totalAdded += await mergeRemoteNodesIntoLocalFolder(
      roots.mobileBookmarks.id,
      remoteBookmarks.mobileBookmarks
    );
  }
  return totalAdded;
}

export async function applyNewTabGroupsToLocal(newGroups) {
  if (!chrome.tabGroups || !Array.isArray(newGroups) || newGroups.length === 0) return 0;

  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const targetWindow = windows.find((w) => w.focused) || windows[0];
  if (!targetWindow) return 0;

  let addedGroups = 0;
  for (const group of newGroups) {
    const validTabs = (group.tabs || []).filter((t) => t.url);
    if (validTabs.length === 0) continue;

    const createdTabIds = [];
    for (const tab of validTabs) {
      try {
        const created = await chrome.tabs.create({
          windowId: targetWindow.id,
          url: tab.url,
          active: false,
        });
        if (created?.id) createdTabIds.push(created.id);
      } catch (_) {
        // Skip invalid URLs
      }
    }

    if (createdTabIds.length > 0) {
      const groupId = await chrome.tabs.group({
        tabIds: createdTabIds,
        createProperties: { windowId: targetWindow.id },
      });
      await chrome.tabGroups.update(groupId, {
        title: group.title || '',
        color: VALID_GROUP_COLORS.includes(group.color) ? group.color : 'blue',
        collapsed: true, // Keep auto-synced groups neatly collapsed so they don't clutter the tab bar
      });
      addedGroups += 1;
    }
  }
  return addedGroups;
}
