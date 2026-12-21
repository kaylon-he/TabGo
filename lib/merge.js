// TabGo Pure Merge & Diff Engine
// Strict additive-only merge (Local -> Remote): ONLY adds missing folders, bookmarks, tab groups, and tabs. NEVER deletes remote items.

export const VALID_GROUP_COLORS = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
];

export const GROUP_COLOR_HEX = {
  grey: '#5f6368',
  blue: '#1a73e8',
  red: '#d93025',
  yellow: '#f9ab00',
  green: '#188038',
  pink: '#d01884',
  purple: '#9334e6',
  cyan: '#007b83',
  orange: '#e8710a',
};

export function genId(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function normalizeUrl(url) {
  return (url || '').trim();
}

export function countBookmarkNodes(nodes) {
  let bookmarks = 0;
  let folders = 0;
  for (const node of nodes || []) {
    if (node.type === 'folder') {
      folders += 1;
      const sub = countBookmarkNodes(node.children || []);
      bookmarks += sub.bookmarks;
      folders += sub.folders;
    } else if (node.type === 'bookmark') {
      bookmarks += 1;
    }
  }
  return { bookmarks, folders };
}

export function countStats(syncData) {
  const bar = countBookmarkNodes(syncData?.bookmarks?.bookmarksBar || []);
  const other = countBookmarkNodes(syncData?.bookmarks?.otherBookmarks || []);
  const mobile = countBookmarkNodes(syncData?.bookmarks?.mobileBookmarks || []);
  const tabGroups = Array.isArray(syncData?.tabGroups) ? syncData.tabGroups : [];
  let groupedTabs = 0;
  for (const g of tabGroups) {
    groupedTabs += Array.isArray(g.tabs) ? g.tabs.length : 0;
  }
  return {
    bookmarks: bar.bookmarks + other.bookmarks + mobile.bookmarks,
    folders: bar.folders + other.folders + mobile.folders,
    tabGroups: tabGroups.length,
    groupedTabs,
  };
}

function mergeBookmarkListAdditive(localNodes, remoteNodes, pathLabel, diff) {
  for (const localNode of localNodes || []) {
    if (localNode.type === 'folder') {
      const folderTitle = (localNode.title || '').trim();
      const existingFolder = remoteNodes.find(
        (r) => r.type === 'folder' && (r.title || '').trim() === folderTitle
      );

      if (existingFolder) {
        if (!Array.isArray(existingFolder.children)) {
          existingFolder.children = [];
        }
        mergeBookmarkListAdditive(
          localNode.children || [],
          existingFolder.children,
          `${pathLabel} / ${folderTitle || '未命名文件夹'}`,
          diff
        );
      } else {
        const clonedFolder = cloneNodeWithFreshIds(localNode);
        remoteNodes.push(clonedFolder);
        const subCounts = countBookmarkNodes(clonedFolder.children || []);
        diff.addedBookmarkFolders += 1 + subCounts.folders;
        diff.addedBookmarks += subCounts.bookmarks;
        diff.details.push({
          kind: 'bookmark_folder',
          path: `${pathLabel} / ${folderTitle || '未命名文件夹'}`,
          label: `${folderTitle || '未命名文件夹'} (含 ${subCounts.bookmarks} 条书签)`,
        });
      }
    } else if (localNode.type === 'bookmark') {
      const localUrl = normalizeUrl(localNode.url);
      if (!localUrl) continue;
      const exists = remoteNodes.some(
        (r) => r.type === 'bookmark' && normalizeUrl(r.url) === localUrl
      );
      if (!exists) {
        remoteNodes.push({
          id: genId('bm'),
          type: 'bookmark',
          title: localNode.title || localUrl,
          url: localUrl,
        });
        diff.addedBookmarks += 1;
        diff.details.push({
          kind: 'bookmark',
          path: pathLabel,
          label: localNode.title || localUrl,
          url: localUrl,
        });
      }
    }
  }
}

function cloneNodeWithFreshIds(node) {
  if (node.type === 'folder') {
    return {
      id: genId('fld'),
      type: 'folder',
      title: node.title || '',
      children: (node.children || []).map(cloneNodeWithFreshIds),
    };
  }
  return {
    id: genId('bm'),
    type: 'bookmark',
    title: node.title || node.url || '',
    url: normalizeUrl(node.url),
  };
}

function mergeTabGroupsAdditive(localGroups, remoteGroups, diff) {
  for (const localGroup of localGroups || []) {
    const groupTitle = (localGroup.title || '').trim();
    const localTabs = (localGroup.tabs || []).filter((t) => normalizeUrl(t.url));
    if (localTabs.length === 0) continue;

    const existingGroup = remoteGroups.find(
      (rg) => (rg.title || '').trim() === groupTitle
    );

    if (existingGroup) {
      if (!Array.isArray(existingGroup.tabs)) {
        existingGroup.tabs = [];
      }
      for (const tab of localTabs) {
        const tabUrl = normalizeUrl(tab.url);
        const exists = existingGroup.tabs.some((rt) => normalizeUrl(rt.url) === tabUrl);
        if (!exists) {
          existingGroup.tabs.push({
            id: genId('tab'),
            title: tab.title || tabUrl,
            url: tabUrl,
          });
          diff.addedTabsInGroups += 1;
          diff.details.push({
            kind: 'tab',
            path: `标签组: ${groupTitle || '未命名分组'}`,
            label: tab.title || tabUrl,
            url: tabUrl,
          });
        }
      }
    } else {
      const color = VALID_GROUP_COLORS.includes(localGroup.color) ? localGroup.color : 'blue';
      const newTabs = localTabs.map((t) => ({
        id: genId('tab'),
        title: t.title || normalizeUrl(t.url),
        url: normalizeUrl(t.url),
      }));
      remoteGroups.push({
        id: genId('grp'),
        title: groupTitle,
        color,
        collapsed: Boolean(localGroup.collapsed),
        tabs: newTabs,
      });
      diff.addedTabGroups += 1;
      diff.addedTabsInGroups += newTabs.length;
      diff.details.push({
        kind: 'tab_group',
        path: '标签页分组',
        label: `${groupTitle || '未命名分组'} (含 ${newTabs.length} 个标签页)`,
      });
    }
  }
}

/**
 * Compute additive-only merge from localData into remoteData.
 * NEVER deletes anything from remoteData.
 */
export function computeAdditiveMerge(
  localData,
  remoteData,
  { includeBookmarks = true, includeTabGroups = true } = {}
) {
  const merged = deepClone({
    version: remoteData?.version || 1,
    updatedAt: remoteData?.updatedAt || null,
    bookmarks: {
      bookmarksBar: remoteData?.bookmarks?.bookmarksBar || [],
      otherBookmarks: remoteData?.bookmarks?.otherBookmarks || [],
      mobileBookmarks: remoteData?.bookmarks?.mobileBookmarks || [],
    },
    tabGroups: remoteData?.tabGroups || [],
  });

  const diff = {
    addedBookmarkFolders: 0,
    addedBookmarks: 0,
    addedTabGroups: 0,
    addedTabsInGroups: 0,
    details: [],
  };

  if (includeBookmarks) {
    mergeBookmarkListAdditive(
      localData?.bookmarks?.bookmarksBar || [],
      merged.bookmarks.bookmarksBar,
      '书签栏',
      diff
    );
    mergeBookmarkListAdditive(
      localData?.bookmarks?.otherBookmarks || [],
      merged.bookmarks.otherBookmarks,
      '其他书签',
      diff
    );
    mergeBookmarkListAdditive(
      localData?.bookmarks?.mobileBookmarks || [],
      merged.bookmarks.mobileBookmarks,
      '移动书签',
      diff
    );
  }

  if (includeTabGroups) {
    mergeTabGroupsAdditive(localData?.tabGroups || [], merged.tabGroups, diff);
  }

  const totalAdditions =
    diff.addedBookmarkFolders +
    diff.addedBookmarks +
    diff.addedTabGroups +
    diff.addedTabsInGroups;

  return {
    mergedData: merged,
    diff,
    hasChanges: totalAdditions > 0,
  };
}
