import {
  getAuthState,
  signIn,
  signOut,
  saveLastSyncMeta,
} from './lib/auth.js';
import {
  loadRemoteData,
  saveRemoteData,
  createEmptySyncData,
} from './lib/drive.js';
import {
  computeAdditiveMerge,
  countStats,
  genId,
  VALID_GROUP_COLORS,
  GROUP_COLOR_HEX,
} from './lib/merge.js';
import {
  readLocalSyncData,
  overwriteLocalBookmarks,
  overwriteLocalTabGroups,
  triggerJsonDownload,
} from './lib/browserData.js';

const el = (id) => document.getElementById(id);

const ROOT_LABELS = {
  bookmarksBar: '书签栏',
  otherBookmarks: '其他书签',
  mobileBookmarks: '移动书签',
};

let remoteData = createEmptySyncData();
let remoteExists = false;
let isDirty = false;
let activeTab = 'bookmarks';
let selectedRootKey = 'bookmarksBar';
let selectedFolderId = null; // null means root of selectedRootKey
let selectedItemIds = new Set();
let collapsedFolderKeys = new Set(); // empty = all expanded by default
let draggedFolderId = null;
let draggedRowIndex = null;
let lastMoveTarget = (() => {
  try {
    return JSON.parse(localStorage.getItem('tabgo_last_move_target') || 'null');
  } catch {
    return null;
  }
})();

function showToast(msg, type = 'info') {
  const t = el('toast');
  t.textContent = msg;
  t.className = `toast ${type}`;
  t.classList.remove('hidden');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), 3500);
}

function setLoading(loading, text = '正在加载...') {
  const overlay = el('loadingOverlay');
  if (!overlay) return;
  if (loading) {
    el('loadingText').textContent = text;
    overlay.classList.remove('hidden');
  } else {
    overlay.classList.add('hidden');
  }
}

function setDirty(dirty) {
  isDirty = dirty;
  el('dirtyBadge').classList.toggle('hidden', !dirty);
  el('btnSaveCloud').disabled = !dirty;
}

function updateCounts() {
  const stats = countStats(remoteData);
  el('tabCountBookmarks').textContent = `${stats.bookmarks}`;
  el('tabCountGroups').textContent = `${stats.tabGroups}`;
}

function getRootChildren(rootKey) {
  if (!remoteData.bookmarks[rootKey]) remoteData.bookmarks[rootKey] = [];
  return remoteData.bookmarks[rootKey];
}

function findFolderById(nodes, targetId, pathParts = []) {
  for (const node of nodes || []) {
    if (node.type === 'folder') {
      const nextPath = [...pathParts, node.title || '未命名文件夹'];
      if (node.id === targetId) {
        return { folder: node, path: nextPath };
      }
      const found = findFolderById(node.children || [], targetId, nextPath);
      if (found) return found;
    }
  }
  return null;
}

function findParentArrayOfNode(nodes, targetId) {
  for (let i = 0; i < (nodes || []).length; i++) {
    if (nodes[i].id === targetId) {
      return { list: nodes, index: i, node: nodes[i] };
    }
    if (nodes[i].type === 'folder') {
      const found = findParentArrayOfNode(nodes[i].children || [], targetId);
      if (found) return found;
    }
  }
  return null;
}

function findNodeAcrossRoots(targetId) {
  for (const rootKey of Object.keys(ROOT_LABELS)) {
    const found = findParentArrayOfNode(getRootChildren(rootKey), targetId);
    if (found) return { rootKey, ...found };
  }
  return null;
}

function getCurrentFolderInfo() {
  const rootChildren = getRootChildren(selectedRootKey);
  if (!selectedFolderId) {
    return {
      isRoot: true,
      folder: null,
      children: rootChildren,
      pathLabel: ROOT_LABELS[selectedRootKey],
    };
  }
  const found = findFolderById(rootChildren, selectedFolderId, [ROOT_LABELS[selectedRootKey]]);
  if (!found) {
    selectedFolderId = null;
    return {
      isRoot: true,
      folder: null,
      children: rootChildren,
      pathLabel: ROOT_LABELS[selectedRootKey],
    };
  }
  if (!Array.isArray(found.folder.children)) found.folder.children = [];
  return {
    isRoot: false,
    folder: found.folder,
    children: found.folder.children,
    pathLabel: found.path.join(' / '),
  };
}

function collectAllFolderTargets() {
  const targets = [];
  for (const rootKey of ['bookmarksBar', 'otherBookmarks', 'mobileBookmarks']) {
    targets.push({ rootKey, folderId: null, label: ROOT_LABELS[rootKey] });
    const walk = (nodes, prefix) => {
      for (const n of nodes || []) {
        if (n.type === 'folder') {
          const nextLabel = `${prefix} / ${n.title || '未命名文件夹'}`;
          targets.push({ rootKey, folderId: n.id, label: nextLabel });
          walk(n.children || [], nextLabel);
        }
      }
    };
    walk(getRootChildren(rootKey), ROOT_LABELS[rootKey]);
  }
  return targets;
}

function isDescendant(folderNode, candidateId) {
  if (!folderNode || folderNode.type !== 'folder') return false;
  if (folderNode.id === candidateId) return true;
  return (folderNode.children || []).some((c) => isDescendant(c, candidateId));
}

// ==================== RENDER: FOLDER TREE ====================
function hasSubfolders(nodes) {
  return (nodes || []).some((n) => n.type === 'folder');
}

function collectAllCollapsibleKeys() {
  const keys = [];
  for (const rootKey of ['bookmarksBar', 'otherBookmarks', 'mobileBookmarks']) {
    const children = getRootChildren(rootKey);
    if (hasSubfolders(children)) keys.push(`root:${rootKey}`);
    const walk = (nodes) => {
      for (const n of nodes || []) {
        if (n.type === 'folder') {
          if (hasSubfolders(n.children)) keys.push(`fld:${n.id}`);
          walk(n.children || []);
        }
      }
    };
    walk(children);
  }
  return keys;
}

function updateToggleAllBtnLabel() {
  const btn = el('btnToggleAllFolders');
  if (!btn) return;
  const allKeys = collectAllCollapsibleKeys();
  const allCollapsed = allKeys.length > 0 && allKeys.every((k) => collapsedFolderKeys.has(k));
  btn.textContent = allCollapsed ? '全部展开' : '全部折叠';
}

function createTreeToggle(key, canExpand) {
  if (!canExpand) {
    const ph = document.createElement('span');
    ph.className = 'tree-toggle-placeholder';
    return ph;
  }
  const btn = document.createElement('button');
  btn.type = 'button';
  const isCollapsed = collapsedFolderKeys.has(key);
  btn.className = `tree-toggle ${isCollapsed ? 'collapsed' : ''}`;
  btn.title = isCollapsed ? '展开' : '折叠';
  btn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (collapsedFolderKeys.has(key)) {
      collapsedFolderKeys.delete(key);
    } else {
      collapsedFolderKeys.add(key);
    }
    renderFolderTree();
  });
  return btn;
}

function moveNodeToTarget(nodeId, destRootKey, destFolderId) {
  const src = findNodeAcrossRoots(nodeId);
  if (!src) return false;
  const node = src.node;

  if (node.type === 'folder' && destFolderId && isDescendant(node, destFolderId)) {
    showToast('不能将目录移动到自身或其子目录中', 'error');
    return false;
  }

  let destList = getRootChildren(destRootKey);
  let destLabel = ROOT_LABELS[destRootKey];
  if (destFolderId) {
    const foundDest = findFolderById(destList, destFolderId);
    if (!foundDest) return false;
    if (!Array.isArray(foundDest.folder.children)) foundDest.folder.children = [];
    destList = foundDest.folder.children;
    destLabel = foundDest.folder.title || '未命名文件夹';
    collapsedFolderKeys.delete(`fld:${destFolderId}`);
  } else {
    collapsedFolderKeys.delete(`root:${destRootKey}`);
  }

  // Already in the exact same parent array
  if (src.list === destList) return false;

  const [moved] = src.list.splice(src.index, 1);
  destList.push(moved);

  if (selectedFolderId === node.id) {
    selectedRootKey = destRootKey;
  }
  setDirty(true);
  renderBookmarksView();
  showToast(`已将「${moved.title || moved.url}」移动到「${destLabel}」（记得保存到云端）`, 'info');
  return true;
}

function reorderFolderRelativeTo(movingId, targetFolderId, position) {
  const src = findNodeAcrossRoots(movingId);
  const dst = findNodeAcrossRoots(targetFolderId);
  if (!src || !dst) return false;
  if (src.node.type === 'folder' && isDescendant(src.node, targetFolderId)) {
    showToast('不能将目录移动到自身或其子目录中', 'error');
    return false;
  }

  const [moved] = src.list.splice(src.index, 1);
  // Re-locate target index after splice (in case src.list === dst.list)
  const freshDst = findNodeAcrossRoots(targetFolderId);
  if (!freshDst) {
    src.list.splice(src.index, 0, moved);
    return false;
  }

  const insertIdx = position === 'after' ? freshDst.index + 1 : freshDst.index;
  freshDst.list.splice(insertIdx, 0, moved);

  if (selectedFolderId === moved.id) {
    selectedRootKey = freshDst.rootKey;
  }
  setDirty(true);
  renderBookmarksView();
  showToast(`已调整目录「${moved.title || '未命名文件夹'}」顺序（记得保存到云端）`, 'info');
  return true;
}

function clearTreeDropClasses(itemEl) {
  itemEl.classList.remove('drag-over', 'tree-drag-top', 'tree-drag-bottom');
}

function attachDropHandlers(itemEl, destRootKey, destFolderId) {
  itemEl.addEventListener('dragover', (e) => {
    if (!draggedFolderId) return;
    if (destFolderId && draggedFolderId === destFolderId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    clearTreeDropClasses(itemEl);

    if (!destFolderId) {
      // Root folders only accept moving inside
      itemEl.classList.add('drag-over');
      return;
    }

    const rect = itemEl.getBoundingClientRect();
    const ratio = (e.clientY - rect.top) / rect.height;
    if (ratio < 0.28) {
      itemEl.classList.add('tree-drag-top');
    } else if (ratio > 0.72) {
      itemEl.classList.add('tree-drag-bottom');
    } else {
      itemEl.classList.add('drag-over');
    }
  });
  itemEl.addEventListener('dragleave', () => {
    clearTreeDropClasses(itemEl);
  });
  itemEl.addEventListener('drop', (e) => {
    e.preventDefault();
    const isTop = itemEl.classList.contains('tree-drag-top');
    const isBottom = itemEl.classList.contains('tree-drag-bottom');
    clearTreeDropClasses(itemEl);
    if (!draggedFolderId) return;
    const movingId = draggedFolderId;
    draggedFolderId = null;

    if (destFolderId && isTop) {
      reorderFolderRelativeTo(movingId, destFolderId, 'before');
    } else if (destFolderId && isBottom) {
      reorderFolderRelativeTo(movingId, destFolderId, 'after');
    } else {
      moveNodeToTarget(movingId, destRootKey, destFolderId);
    }
  });
}

function renderFolderTree() {
  const container = el('folderTree');
  container.innerHTML = '';

  for (const rootKey of ['bookmarksBar', 'otherBookmarks', 'mobileBookmarks']) {
    const children = getRootChildren(rootKey);
    const rootNodeKey = `root:${rootKey}`;
    const rootHasSub = hasSubfolders(children);
    const rootCollapsed = collapsedFolderKeys.has(rootNodeKey);

    const rootDiv = document.createElement('div');
    rootDiv.className = `tree-item ${selectedRootKey === rootKey && !selectedFolderId ? 'active' : ''}`;
    attachDropHandlers(rootDiv, rootKey, null);

    const rootLeft = document.createElement('div');
    rootLeft.className = 'tree-item-left';
    rootLeft.appendChild(createTreeToggle(rootNodeKey, rootHasSub));

    const rootLabel = document.createElement('span');
    rootLabel.className = 'tree-item-label';
    rootLabel.textContent = `📁 ${ROOT_LABELS[rootKey]}`;
    rootLeft.appendChild(rootLabel);

    const rootCount = document.createElement('span');
    rootCount.className = 'tree-count';
    rootCount.textContent = `${children.length}`;

    rootDiv.append(rootLeft, rootCount);
    rootDiv.addEventListener('click', () => {
      selectedRootKey = rootKey;
      selectedFolderId = null;
      selectedItemIds.clear();
      renderBookmarksView();
    });
    container.appendChild(rootDiv);

    const renderSubfolders = (nodes, depth) => {
      for (const node of nodes || []) {
        if (node.type !== 'folder') continue;
        const fldKey = `fld:${node.id}`;
        const canExpand = hasSubfolders(node.children);
        const isCollapsed = collapsedFolderKeys.has(fldKey);

        const item = document.createElement('div');
        item.className = `tree-item ${selectedRootKey === rootKey && selectedFolderId === node.id ? 'active' : ''}`;
        item.style.paddingLeft = `${8 + depth * 16}px`;
        item.draggable = true;
        item.addEventListener('dragstart', (e) => {
          draggedFolderId = node.id;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', node.id);
          item.classList.add('dragging');
        });
        item.addEventListener('dragend', () => {
          draggedFolderId = null;
          item.classList.remove('dragging');
          container
            .querySelectorAll('.drag-over, .tree-drag-top, .tree-drag-bottom')
            .forEach((n) => clearTreeDropClasses(n));
        });
        attachDropHandlers(item, rootKey, node.id);

        const leftWrap = document.createElement('div');
        leftWrap.className = 'tree-item-left';
        leftWrap.appendChild(createTreeToggle(fldKey, canExpand));

        const labelSpan = document.createElement('span');
        labelSpan.className = 'tree-item-label';
        labelSpan.textContent = `📂 ${node.title || '未命名文件夹'}`;
        labelSpan.title = `${node.title || '未命名文件夹'}（可拖拽移动到其他目录）`;
        leftWrap.appendChild(labelSpan);

        const countSpan = document.createElement('span');
        countSpan.className = 'tree-count';
        countSpan.textContent = `${(node.children || []).length}`;

        item.append(leftWrap, countSpan);
        item.addEventListener('click', () => {
          selectedRootKey = rootKey;
          selectedFolderId = node.id;
          selectedItemIds.clear();
          renderBookmarksView();
        });
        container.appendChild(item);

        if (!isCollapsed) {
          renderSubfolders(node.children || [], depth + 1);
        }
      }
    };

    if (!rootCollapsed) {
      renderSubfolders(children, 1);
    }
  }

  updateToggleAllBtnLabel();
}

// ==================== RENDER: BOOKMARKS TABLE ====================
function collectSearchMatches(query) {
  const q = query.toLowerCase();
  const results = [];
  const walk = (nodes, pathStr, rootKey) => {
    for (const n of nodes || []) {
      const titleMatch = (n.title || '').toLowerCase().includes(q);
      const urlMatch = (n.url || '').toLowerCase().includes(q);
      if (titleMatch || urlMatch) {
        results.push({ node: n, path: pathStr, rootKey });
      }
      if (n.type === 'folder') {
        walk(n.children || [], `${pathStr} / ${n.title || '未命名文件夹'}`, rootKey);
      }
    }
  };
  for (const rk of ['bookmarksBar', 'otherBookmarks', 'mobileBookmarks']) {
    walk(getRootChildren(rk), ROOT_LABELS[rk], rk);
  }
  return results;
}

function updateBatchDeleteBtn() {
  const count = selectedItemIds.size;
  el('selectedCount').textContent = `${count}`;
  el('btnBatchDelete').classList.toggle('hidden', count === 0);
}

function renderBookmarksView() {
  renderFolderTree();
  const info = getCurrentFolderInfo();
  el('currentPathLabel').textContent = info.pathLabel;
  el('btnRenameCurrentFolder').classList.toggle('hidden', info.isRoot);
  el('btnMoveCurrentFolder').classList.toggle('hidden', info.isRoot);
  el('btnDeleteCurrentFolder').classList.toggle('hidden', info.isRoot);

  const query = el('searchBookmarks').value.trim();
  const searchAll = el('chkSearchAll').checked;

  let rows = [];
  if (query && searchAll) {
    rows = collectSearchMatches(query);
  } else {
    rows = (info.children || [])
      .filter((n) => {
        if (!query) return true;
        const q = query.toLowerCase();
        return (n.title || '').toLowerCase().includes(q) || (n.url || '').toLowerCase().includes(q);
      })
      .map((n) => ({ node: n, path: info.pathLabel, rootKey: selectedRootKey }));
  }

  const tbody = el('bookmarkTableBody');
  tbody.innerHTML = '';
  el('chkSelectAll').checked = false;

  if (rows.length === 0) {
    el('emptyBookmarks').classList.remove('hidden');
  } else {
    el('emptyBookmarks').classList.add('hidden');
  }

  const canReorder = !query;

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
    const row = rows[rowIdx];
    const { node, path, rootKey } = row;
    const tr = document.createElement('tr');

    // Drag handle cell
    const tdDrag = document.createElement('td');
    tdDrag.className = 'drag-handle';
    if (canReorder) {
      tdDrag.textContent = '⋮⋮';
      tdDrag.title = '按住上下拖拽调整顺序';
      tr.draggable = true;
      tr.addEventListener('dragstart', (e) => {
        draggedRowIndex = rowIdx;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', node.id);
        tr.classList.add('row-dragging');
      });
      tr.addEventListener('dragend', () => {
        draggedRowIndex = null;
        tr.classList.remove('row-dragging');
        tbody
          .querySelectorAll('.row-drag-over-top, .row-drag-over-bottom')
          .forEach((r) => r.classList.remove('row-drag-over-top', 'row-drag-over-bottom'));
      });
      tr.addEventListener('dragover', (e) => {
        if (draggedRowIndex === null || draggedRowIndex === rowIdx) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        const rect = tr.getBoundingClientRect();
        const isBottom = e.clientY > rect.top + rect.height / 2;
        tr.classList.toggle('row-drag-over-bottom', isBottom);
        tr.classList.toggle('row-drag-over-top', !isBottom);
      });
      tr.addEventListener('dragleave', () => {
        tr.classList.remove('row-drag-over-top', 'row-drag-over-bottom');
      });
      tr.addEventListener('drop', (e) => {
        e.preventDefault();
        const isBottom = tr.classList.contains('row-drag-over-bottom');
        tr.classList.remove('row-drag-over-top', 'row-drag-over-bottom');
        if (draggedRowIndex === null || draggedRowIndex === rowIdx) return;
        const list = info.children;
        const [movedItem] = list.splice(draggedRowIndex, 1);
        let insertAt = isBottom ? rowIdx + 1 : rowIdx;
        if (draggedRowIndex < insertAt) insertAt -= 1;
        list.splice(insertAt, 0, movedItem);
        draggedRowIndex = null;
        setDirty(true);
        renderBookmarksView();
        showToast('顺序已调整（记得点击「保存到云端」）', 'info');
      });
    } else {
      tdDrag.textContent = '';
    }

    // Checkbox cell
    const tdChk = document.createElement('td');
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = selectedItemIds.has(node.id);
    chk.addEventListener('change', () => {
      if (chk.checked) selectedItemIds.add(node.id);
      else selectedItemIds.delete(node.id);
      updateBatchDeleteBtn();
    });
    tdChk.appendChild(chk);

    // Type cell
    const tdType = document.createElement('td');
    tdType.textContent = node.type === 'folder' ? '📂' : '🔖';

    // Title cell
    const tdTitle = document.createElement('td');
    const titleSpan = document.createElement('span');
    titleSpan.className = `item-title ${node.type === 'folder' ? 'folder-link' : ''}`;
    titleSpan.textContent = node.title || (node.type === 'folder' ? '未命名文件夹' : node.url);
    if (node.type === 'folder') {
      titleSpan.addEventListener('click', () => {
        selectedRootKey = rootKey;
        selectedFolderId = node.id;
        selectedItemIds.clear();
        el('searchBookmarks').value = '';
        renderBookmarksView();
      });
    }
    tdTitle.appendChild(titleSpan);

    // URL / Path cell
    const tdUrl = document.createElement('td');
    if (node.type === 'bookmark') {
      const a = document.createElement('a');
      a.className = 'item-url';
      a.href = node.url;
      a.target = '_blank';
      a.textContent = node.url;
      a.title = node.url;
      tdUrl.appendChild(a);
      if (query && searchAll) {
        const subPath = document.createElement('div');
        subPath.style.fontSize = '11px';
        subPath.style.color = '#9ca3af';
        subPath.textContent = `位置：${path}`;
        tdUrl.appendChild(subPath);
      }
    } else {
      tdUrl.textContent = `${(node.children || []).length} 项` + (query && searchAll ? ` · ${path}` : '');
      tdUrl.style.color = '#6b7280';
      tdUrl.style.fontSize = '12px';
    }

    // Actions cell
    const tdAct = document.createElement('td');
    const actDiv = document.createElement('div');
    actDiv.className = 'row-actions';

    const btnEdit = document.createElement('button');
    btnEdit.className = 'btn btn-xs btn-ghost';
    btnEdit.textContent = '编辑';
    btnEdit.addEventListener('click', () => {
      if (node.type === 'folder') openFolderModal(node);
      else openBookmarkModal(node);
    });

    const btnMove = document.createElement('button');
    btnMove.className = 'btn btn-xs btn-ghost';
    btnMove.textContent = '移动';
    btnMove.addEventListener('click', () => openMoveBookmarkModal(node));

    const btnDel = document.createElement('button');
    btnDel.className = 'btn btn-xs btn-outline-danger';
    btnDel.textContent = '删除';
    btnDel.addEventListener('click', () => {
      const found = findNodeAcrossRoots(node.id);
      if (found) {
        found.list.splice(found.index, 1);
        selectedItemIds.delete(node.id);
        setDirty(true);
        updateCounts();
        renderBookmarksView();
        showToast('已删除（记得点击「保存到云端」）', 'info');
      }
    });

    actDiv.append(btnEdit, btnMove, btnDel);
    tdAct.appendChild(actDiv);

    tr.append(tdDrag, tdChk, tdType, tdTitle, tdUrl, tdAct);
    tbody.appendChild(tr);
  }

  updateBatchDeleteBtn();
}

// ==================== RENDER: TAB GROUPS ====================
function renderTabGroupsView() {
  const grid = el('groupsGrid');
  grid.innerHTML = '';
  const query = el('searchGroups').value.trim().toLowerCase();

  const groups = (remoteData.tabGroups || []).filter((g) => {
    if (!query) return true;
    if ((g.title || '').toLowerCase().includes(query)) return true;
    return (g.tabs || []).some(
      (t) => (t.title || '').toLowerCase().includes(query) || (t.url || '').toLowerCase().includes(query)
    );
  });

  el('emptyGroups').classList.toggle('hidden', groups.length > 0);

  for (const group of groups) {
    const colorHex = GROUP_COLOR_HEX[group.color] || GROUP_COLOR_HEX.blue;
    const card = document.createElement('div');
    card.className = 'group-card';
    card.style.borderTopColor = colorHex;

    const header = document.createElement('div');
    header.className = 'group-card-header';

    const nameWrap = document.createElement('div');
    nameWrap.className = 'group-name-wrap';
    nameWrap.innerHTML = `<span class="color-dot" style="background:${colorHex}"></span>`;
    const titleEl = document.createElement('span');
    titleEl.className = 'group-title';
    titleEl.textContent = `${group.title || '未命名分组'} (${(group.tabs || []).length})`;
    nameWrap.appendChild(titleEl);

    const actions = document.createElement('div');
    actions.className = 'group-card-actions';

    const btnAddTab = document.createElement('button');
    btnAddTab.className = 'btn btn-xs btn-secondary';
    btnAddTab.textContent = '+ 标签';
    btnAddTab.addEventListener('click', () => openTabModal(group, null));

    const btnEditGroup = document.createElement('button');
    btnEditGroup.className = 'btn btn-xs btn-ghost';
    btnEditGroup.textContent = '编辑';
    btnEditGroup.addEventListener('click', () => openGroupModal(group));

    const btnDelGroup = document.createElement('button');
    btnDelGroup.className = 'btn btn-xs btn-outline-danger';
    btnDelGroup.textContent = '删除';
    btnDelGroup.addEventListener('click', () => {
      remoteData.tabGroups = remoteData.tabGroups.filter((g) => g.id !== group.id);
      setDirty(true);
      updateCounts();
      renderTabGroupsView();
      showToast('已删除标签组（记得点击「保存到云端」）', 'info');
    });

    actions.append(btnAddTab, btnEditGroup, btnDelGroup);
    header.append(nameWrap, actions);

    const ul = document.createElement('ul');
    ul.className = 'group-tabs-list';

    if (!group.tabs || group.tabs.length === 0) {
      const emptyLi = document.createElement('li');
      emptyLi.style.padding = '16px';
      emptyLi.style.textAlign = 'center';
      emptyLi.style.color = '#9ca3af';
      emptyLi.style.fontSize = '12px';
      emptyLi.textContent = '暂无标签页';
      ul.appendChild(emptyLi);
    } else {
      for (const tab of group.tabs) {
        const li = document.createElement('li');
        li.className = 'group-tab-item';

        const infoDiv = document.createElement('div');
        infoDiv.className = 'group-tab-info';

        const tTitle = document.createElement('div');
        tTitle.className = 'group-tab-title';
        tTitle.textContent = tab.title || tab.url;
        tTitle.title = tab.title || tab.url;

        const tUrl = document.createElement('a');
        tUrl.className = 'group-tab-url';
        tUrl.href = tab.url;
        tUrl.target = '_blank';
        tUrl.textContent = tab.url;
        tUrl.title = tab.url;

        infoDiv.append(tTitle, tUrl);

        const tAct = document.createElement('div');
        tAct.className = 'row-actions';

        const bEdit = document.createElement('button');
        bEdit.className = 'btn btn-xs btn-ghost';
        bEdit.textContent = '改';
        bEdit.addEventListener('click', () => openTabModal(group, tab));

        const bDel = document.createElement('button');
        bDel.className = 'btn btn-xs btn-outline-danger';
        bDel.textContent = '删';
        bDel.addEventListener('click', () => {
          group.tabs = group.tabs.filter((t) => t.id !== tab.id);
          setDirty(true);
          updateCounts();
          renderTabGroupsView();
        });

        tAct.append(bEdit, bDel);
        li.append(infoDiv, tAct);
        ul.appendChild(li);
      }
    }

    card.append(header, ul);
    grid.appendChild(card);
  }
}

// ==================== MODAL HELPERS ====================
function openModal({ title, bodyEl, footerButtons = [] }) {
  el('modalTitle').textContent = title;
  const body = el('modalBody');
  body.innerHTML = '';
  body.appendChild(bodyEl);

  const footer = el('modalFooter');
  footer.innerHTML = '';
  for (const btnCfg of footerButtons) {
    const b = document.createElement('button');
    b.className = `btn ${btnCfg.className || 'btn-secondary'}`;
    b.textContent = btnCfg.text;
    b.addEventListener('click', () => btnCfg.onClick?.(closeModal));
    footer.appendChild(b);
  }

  el('modalBackdrop').classList.remove('hidden');
}

function closeModal() {
  el('modalBackdrop').classList.add('hidden');
}

let backdropMouseDown = false;
el('modalCloseBtn').addEventListener('click', closeModal);
el('modalBackdrop').addEventListener('mousedown', (e) => {
  backdropMouseDown = e.target === el('modalBackdrop');
});
el('modalBackdrop').addEventListener('click', (e) => {
  if (backdropMouseDown && e.target === el('modalBackdrop')) {
    closeModal();
  }
  backdropMouseDown = false;
});

// ==================== CRUD MODALS ====================
function openBookmarkModal(existingNode = null) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="form-group">
      <label>书签标题</label>
      <input id="mBmTitle" class="input" type="text" placeholder="例如：GitHub" />
    </div>
    <div class="form-group" style="margin-top:10px;">
      <label>网址 URL</label>
      <input id="mBmUrl" class="input" type="url" placeholder="https://example.com" />
    </div>
  `;
  const titleInput = wrap.querySelector('#mBmTitle');
  const urlInput = wrap.querySelector('#mBmUrl');
  if (existingNode) {
    titleInput.value = existingNode.title || '';
    urlInput.value = existingNode.url || '';
  }

  openModal({
    title: existingNode ? '编辑书签' : '新建书签',
    bodyEl: wrap,
    footerButtons: [
      { text: '取消', className: 'btn-secondary', onClick: (close) => close() },
      {
        text: '确定',
        className: 'btn-primary',
        onClick: (close) => {
          const title = titleInput.value.trim();
          const url = urlInput.value.trim();
          if (!url) {
            showToast('请填写网址 URL', 'error');
            return;
          }
          if (existingNode) {
            existingNode.title = title || url;
            existingNode.url = url;
          } else {
            const info = getCurrentFolderInfo();
            info.children.push({
              id: genId('bm'),
              type: 'bookmark',
              title: title || url,
              url,
            });
          }
          setDirty(true);
          updateCounts();
          renderBookmarksView();
          close();
        },
      },
    ],
  });
}

function openFolderModal(existingFolder = null) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="form-group">
      <label>文件夹名称</label>
      <input id="mFldTitle" class="input" type="text" placeholder="例如：工作常用" />
    </div>
  `;
  const titleInput = wrap.querySelector('#mFldTitle');
  if (existingFolder) titleInput.value = existingFolder.title || '';

  openModal({
    title: existingFolder ? '重命名文件夹' : '新建文件夹',
    bodyEl: wrap,
    footerButtons: [
      { text: '取消', className: 'btn-secondary', onClick: (close) => close() },
      {
        text: '确定',
        className: 'btn-primary',
        onClick: (close) => {
          const title = titleInput.value.trim();
          if (!title) {
            showToast('请输入文件夹名称', 'error');
            return;
          }
          if (existingFolder) {
            existingFolder.title = title;
          } else {
            const info = getCurrentFolderInfo();
            info.children.push({
              id: genId('fld'),
              type: 'folder',
              title,
              children: [],
            });
          }
          setDirty(true);
          updateCounts();
          renderBookmarksView();
          close();
        },
      },
    ],
  });
}

function openMoveBookmarkModal(node) {
  const targets = collectAllFolderTargets().filter((t) => {
    if (node.type === 'folder' && t.folderId && isDescendant(node, t.folderId)) {
      return false;
    }
    return true;
  });

  const remembered = lastMoveTarget
    ? targets.find(
        (t) =>
          (lastMoveTarget.folderId && t.folderId === lastMoveTarget.folderId) ||
          (!lastMoveTarget.folderId && t.rootKey === lastMoveTarget.rootKey && t.folderId === null) ||
          (lastMoveTarget.label && t.label === lastMoveTarget.label)
      )
    : null;
  let selectedTarget = remembered || targets[0] || null;

  const wrap = document.createElement('div');
  wrap.className = 'form-group';

  const label = document.createElement('label');
  label.textContent = `将「${node.title || node.url || '未命名'}」移动到：`;

  const combobox = document.createElement('div');
  combobox.className = 'combobox';

  const inputWrap = document.createElement('div');
  inputWrap.className = 'combobox-input-wrap';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'combobox-input';
  input.placeholder = '点击选择或输入关键词搜索目录...';
  input.value = selectedTarget ? selectedTarget.label : '';

  const arrow = document.createElement('span');
  arrow.className = 'combobox-arrow';
  arrow.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;

  inputWrap.append(input, arrow);

  const menu = document.createElement('ul');
  menu.className = 'combobox-menu hidden';

  let currentFiltered = [...targets];
  let highlightedIndex = Math.max(
    0,
    targets.findIndex(
      (t) =>
        selectedTarget &&
        t.rootKey === selectedTarget.rootKey &&
        t.folderId === selectedTarget.folderId
    )
  );

  const openMenu = () => {
    combobox.classList.add('open');
    menu.classList.remove('hidden');
  };

  const closeMenu = () => {
    combobox.classList.remove('open');
    menu.classList.add('hidden');
  };

  const selectOption = (t) => {
    selectedTarget = t;
    input.value = t.label;
    closeMenu();
  };

  const renderOptions = (filterText = '', resetHighlight = false) => {
    const q = filterText.trim().toLowerCase();
    currentFiltered = targets.filter((t) => !q || t.label.toLowerCase().includes(q));
    menu.innerHTML = '';

    if (currentFiltered.length === 0) {
      highlightedIndex = -1;
      const empty = document.createElement('li');
      empty.className = 'combobox-empty';
      empty.textContent = '未找到匹配的目录';
      menu.appendChild(empty);
      return;
    }

    if (resetHighlight || highlightedIndex < 0 || highlightedIndex >= currentFiltered.length) {
      const selIdx = currentFiltered.findIndex(
        (t) =>
          selectedTarget &&
          t.rootKey === selectedTarget.rootKey &&
          t.folderId === selectedTarget.folderId
      );
      highlightedIndex = selIdx >= 0 ? selIdx : 0;
    }

    currentFiltered.forEach((t, idx) => {
      const li = document.createElement('li');
      const isSelected =
        selectedTarget &&
        selectedTarget.rootKey === t.rootKey &&
        selectedTarget.folderId === t.folderId;
      const isHighlighted = idx === highlightedIndex;
      li.className = `combobox-option ${isSelected ? 'selected' : ''} ${isHighlighted ? 'highlighted' : ''}`;

      const span = document.createElement('span');
      span.className = 'combobox-option-label';
      span.textContent = t.label;
      span.title = t.label;
      li.appendChild(span);

      if (isSelected) {
        const chk = document.createElement('span');
        chk.textContent = '✓';
        li.appendChild(chk);
      }

      li.addEventListener('mouseenter', () => {
        highlightedIndex = idx;
        menu.querySelectorAll('.combobox-option').forEach((elItem, i) => {
          elItem.classList.toggle('highlighted', i === idx);
        });
      });

      li.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        selectOption(t);
      });
      li.addEventListener('click', (e) => {
        e.stopPropagation();
      });
      menu.appendChild(li);
    });

    const activeEl = menu.children[highlightedIndex];
    if (activeEl && typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ block: 'nearest' });
    }
  };

  input.addEventListener('focus', () => {
    input.select();
    renderOptions('', true);
    openMenu();
  });

  input.addEventListener('click', () => {
    if (menu.classList.contains('hidden')) {
      renderOptions('', true);
      openMenu();
    }
  });

  input.addEventListener('input', () => {
    const val = input.value;
    const exact = targets.find((t) => t.label === val.trim());
    selectedTarget = exact || targets.find((t) => t.label.toLowerCase().includes(val.trim().toLowerCase())) || null;
    highlightedIndex = 0;
    renderOptions(val, false);
    openMenu();
  });

  input.addEventListener('keydown', (e) => {
    const isOpen = !menu.classList.contains('hidden');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        renderOptions(input.value, false);
        openMenu();
      } else if (currentFiltered.length > 0) {
        highlightedIndex = (highlightedIndex + 1) % currentFiltered.length;
        renderOptions(input.value, false);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) {
        renderOptions(input.value, false);
        openMenu();
      } else if (currentFiltered.length > 0) {
        highlightedIndex = (highlightedIndex - 1 + currentFiltered.length) % currentFiltered.length;
        renderOptions(input.value, false);
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (isOpen && highlightedIndex >= 0 && currentFiltered[highlightedIndex]) {
        selectOption(currentFiltered[highlightedIndex]);
      } else if (selectedTarget) {
        lastMoveTarget = {
          rootKey: selectedTarget.rootKey,
          folderId: selectedTarget.folderId,
          label: selectedTarget.label,
        };
        try {
          localStorage.setItem('tabgo_last_move_target', JSON.stringify(lastMoveTarget));
        } catch (_) {}
        moveNodeToTarget(node.id, selectedTarget.rootKey, selectedTarget.folderId);
        closeModal();
      }
    } else if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        closeMenu();
        if (selectedTarget) input.value = selectedTarget.label;
      }
    }
  });

  input.addEventListener('blur', () => {
    setTimeout(() => {
      closeMenu();
      if (selectedTarget) {
        input.value = selectedTarget.label;
      }
    }, 120);
  });

  combobox.append(inputWrap, menu);
  wrap.append(label, combobox);

  openModal({
    title: '移动位置',
    bodyEl: wrap,
    footerButtons: [
      { text: '取消', className: 'btn-secondary', onClick: (close) => close() },
      {
        text: '确认移动',
        className: 'btn-primary',
        onClick: (close) => {
          if (!selectedTarget) {
            showToast('请选择一个有效的目标目录', 'error');
            return;
          }
          lastMoveTarget = {
            rootKey: selectedTarget.rootKey,
            folderId: selectedTarget.folderId,
            label: selectedTarget.label,
          };
          try {
            localStorage.setItem('tabgo_last_move_target', JSON.stringify(lastMoveTarget));
          } catch (_) {}
          moveNodeToTarget(node.id, selectedTarget.rootKey, selectedTarget.folderId);
          close();
        },
      },
    ],
  });
}

function openGroupModal(existingGroup = null) {
  let chosenColor = existingGroup?.color || 'blue';
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="form-group">
      <label>标签组名称</label>
      <input id="mGrpTitle" class="input" type="text" placeholder="例如：AI 工具 / 研发文档" />
    </div>
    <div class="form-group" style="margin-top:10px;">
      <label>标签组颜色</label>
      <div id="mSwatches" class="color-swatches"></div>
    </div>
  `;
  const titleInput = wrap.querySelector('#mGrpTitle');
  if (existingGroup) titleInput.value = existingGroup.title || '';

  const swatchesDiv = wrap.querySelector('#mSwatches');
  for (const color of VALID_GROUP_COLORS) {
    const sw = document.createElement('div');
    sw.className = `swatch ${color === chosenColor ? 'selected' : ''}`;
    sw.style.background = GROUP_COLOR_HEX[color];
    sw.title = color;
    sw.addEventListener('click', () => {
      chosenColor = color;
      swatchesDiv.querySelectorAll('.swatch').forEach((s) => s.classList.remove('selected'));
      sw.classList.add('selected');
    });
    swatchesDiv.appendChild(sw);
  }

  openModal({
    title: existingGroup ? '编辑标签页分组' : '新建标签页分组',
    bodyEl: wrap,
    footerButtons: [
      { text: '取消', className: 'btn-secondary', onClick: (close) => close() },
      {
        text: '确定',
        className: 'btn-primary',
        onClick: (close) => {
          const title = titleInput.value.trim();
          if (existingGroup) {
            existingGroup.title = title;
            existingGroup.color = chosenColor;
          } else {
            remoteData.tabGroups.push({
              id: genId('grp'),
              title,
              color: chosenColor,
              collapsed: false,
              tabs: [],
            });
          }
          setDirty(true);
          updateCounts();
          renderTabGroupsView();
          close();
        },
      },
    ],
  });
}

function openTabModal(group, existingTab = null) {
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="form-group">
      <label>网页标题</label>
      <input id="mTabTitle" class="input" type="text" placeholder="网页标题" />
    </div>
    <div class="form-group" style="margin-top:10px;">
      <label>网址 URL</label>
      <input id="mTabUrl" class="input" type="url" placeholder="https://example.com" />
    </div>
    <div class="form-group" style="margin-top:10px;">
      <label>所属分组</label>
      <select id="mTabGroupSelect" class="input"></select>
    </div>
  `;

  const titleInput = wrap.querySelector('#mTabTitle');
  const urlInput = wrap.querySelector('#mTabUrl');
  const select = wrap.querySelector('#mTabGroupSelect');

  for (const g of remoteData.tabGroups) {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = g.title || '未命名分组';
    if (g.id === group.id) opt.selected = true;
    select.appendChild(opt);
  }

  if (existingTab) {
    titleInput.value = existingTab.title || '';
    urlInput.value = existingTab.url || '';
  }

  openModal({
    title: existingTab ? '编辑组内标签页' : '添加标签页到分组',
    bodyEl: wrap,
    footerButtons: [
      { text: '取消', className: 'btn-secondary', onClick: (close) => close() },
      {
        text: '确定',
        className: 'btn-primary',
        onClick: (close) => {
          const title = titleInput.value.trim();
          const url = urlInput.value.trim();
          if (!url) {
            showToast('请填写网址 URL', 'error');
            return;
          }
          const targetGroup = remoteData.tabGroups.find((g) => g.id === select.value) || group;
          if (existingTab) {
            existingTab.title = title || url;
            existingTab.url = url;
            if (targetGroup.id !== group.id) {
              group.tabs = group.tabs.filter((t) => t.id !== existingTab.id);
              targetGroup.tabs.push(existingTab);
            }
          } else {
            targetGroup.tabs.push({
              id: genId('tab'),
              title: title || url,
              url,
            });
          }
          setDirty(true);
          updateCounts();
          renderTabGroupsView();
          close();
        },
      },
    ],
  });
}

// ==================== CLOUD SYNC & INIT ====================
async function loadFromCloud() {
  el('syncMetaLine').textContent = '正在从 Google Drive 加载远端主库...';
  setLoading(true, '正在从 Google Drive 加载远端主库...');
  try {
    const auth = await getAuthState();
    if (!auth || !auth.user) {
      el('btnAuthAction').textContent = '登录 Google';
      el('syncMetaLine').textContent = '未登录 Google 账号，请点击右上角「登录 Google」';
      return;
    }
    el('btnAuthAction').textContent = `退出 (${auth.user.email})`;

    const res = await loadRemoteData();
    remoteData = res.data;
    remoteExists = res.exists;
    setDirty(false);
    updateCounts();
    renderBookmarksView();
    renderTabGroupsView();

    const timeStr = res.modifiedTime
      ? new Date(res.modifiedTime).toLocaleString('zh-CN', { hour12: false })
      : '尚未创建云端文件';
    el('syncMetaLine').textContent = `Google Drive / TabGo / tabgo_sync.json · 最近更新：${timeStr}`;
  } catch (err) {
    el('syncMetaLine').textContent = `加载失败：${err.message}`;
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
}

el('btnSaveCloud').addEventListener('click', async () => {
  try {
    el('btnSaveCloud').disabled = true;
    setLoading(true, '正在保存到 Google Drive...');
    const saved = await saveRemoteData(remoteData);
    remoteData = saved.data;
    remoteExists = true;
    setDirty(false);
    await saveLastSyncMeta({ time: saved.modifiedTime, action: 'crud_save' });
    const timeStr = new Date(saved.modifiedTime).toLocaleString('zh-CN', { hour12: false });
    el('syncMetaLine').textContent = `Google Drive / TabGo / tabgo_sync.json · 最近更新：${timeStr}`;

    // If "同步删除" is enabled, immediately sync saved remote bookmarks (including deletions) to local browser
    const delCfg = await chrome.storage.local.get('tabgo_auto_sync_delete');
    if (delCfg.tabgo_auto_sync_delete) {
      setLoading(true, '正在同步更新到本地浏览器...');
      await chrome.runtime.sendMessage({
        type: 'TABGO_APPLY_REMOTE_BOOKMARKS',
        bookmarks: remoteData.bookmarks,
      });
      showToast('已保存到云端，并同步更新了本地浏览器！', 'success');
    } else {
      showToast('远端主库已保存到 Google Drive！', 'success');
    }
  } catch (err) {
    setDirty(true);
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
});

el('btnReloadCloud').addEventListener('click', async () => {
  if (isDirty && !confirm('当前有未保存的本地编辑，刷新将丢弃这些未保存改动，确定刷新吗？')) {
    return;
  }
  await loadFromCloud();
  showToast('已从 Google Drive 刷新最新数据', 'success');
});

el('btnPushModal').addEventListener('click', async () => {
  try {
    setLoading(true, '正在将本地新增内容同步到 Google Drive...');
    const localData = await readLocalSyncData();
    const res = computeAdditiveMerge(localData, remoteData, {
      includeBookmarks: true,
      includeTabGroups: true,
    });

    const { diff, hasChanges } = res;
    if (!hasChanges && remoteExists) {
      showToast('远端已包含本地全部内容，无需新增。', 'success');
      return;
    }

    const saved = await saveRemoteData(res.mergedData);
    remoteData = saved.data;
    remoteExists = true;
    setDirty(false);
    await saveLastSyncMeta({ time: saved.modifiedTime, action: 'push_additive' });
    updateCounts();
    renderBookmarksView();
    renderTabGroupsView();
    showToast(
      `同步完成！新增书签 +${diff.addedBookmarks}、文件夹 +${diff.addedBookmarkFolders}、标签组 +${diff.addedTabGroups}`,
      'success'
    );
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setLoading(false);
  }
});

el('btnPullModal').addEventListener('click', async () => {
  const rStats = countStats(remoteData);
  const res = await chrome.storage.local.get('tabgo_pull_prefs');
  const p = res.tabgo_pull_prefs || {};
  const prefBm = p.bookmarks !== undefined ? Boolean(p.bookmarks) : true;
  const prefGrp = p.tabGroups !== undefined ? Boolean(p.tabGroups) : false;
  const prefBackup = p.backup !== undefined ? Boolean(p.backup) : true;

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p style="margin:0; color:#991b1b; font-weight:600;">
      将使用当前远端主库（书签 ${rStats.bookmarks} 条、标签组 ${rStats.tabGroups} 组）覆盖本机浏览器数据。
    </p>
    <label class="checkbox-inline" style="margin-top:6px;">
      <input id="mPullBm" type="checkbox" ${prefBm ? 'checked' : ''} />
      <span>覆盖本地书签与书签文件夹</span>
    </label>
    <label class="checkbox-inline">
      <input id="mPullGrp" type="checkbox" ${prefGrp ? 'checked' : ''} />
      <span>同时重建标签页分组（默认折叠收起）</span>
    </label>
    <label class="checkbox-inline" style="margin-top:6px; color:#111827; font-weight:600;">
      <input id="mPullBackup" type="checkbox" ${prefBackup ? 'checked' : ''} />
      <span>覆盖前自动下载本地 JSON 备份（强烈推荐）</span>
    </label>
  `;

  const persistPrefs = () => {
    chrome.storage.local.set({
      tabgo_pull_prefs: {
        bookmarks: wrap.querySelector('#mPullBm').checked,
        tabGroups: wrap.querySelector('#mPullGrp').checked,
        backup: wrap.querySelector('#mPullBackup').checked,
      },
    });
  };
  wrap.querySelector('#mPullBm').addEventListener('change', persistPrefs);
  wrap.querySelector('#mPullGrp').addEventListener('change', persistPrefs);
  wrap.querySelector('#mPullBackup').addEventListener('change', persistPrefs);

  openModal({
    title: '⚠️ 确认远端一键覆盖本地',
    bodyEl: wrap,
    footerButtons: [
      { text: '取消', className: 'btn-secondary', onClick: (close) => close() },
      {
        text: '确认覆盖本地',
        className: 'btn-danger',
        onClick: async (close) => {
          const doBm = wrap.querySelector('#mPullBm').checked;
          const doGrp = wrap.querySelector('#mPullGrp').checked;
          const doBackup = wrap.querySelector('#mPullBackup').checked;
          persistPrefs();
          if (!doBm && !doGrp) {
            showToast('请至少选择一项覆盖范围', 'error');
            return;
          }
          try {
            close();
            setLoading(true, '正在用远端主库覆盖本地浏览器...');
            if (doBackup) {
              const localData = await readLocalSyncData();
              triggerJsonDownload(localData, 'tabgo-local-backup-before-overwrite');
            }
            if (doBm) await overwriteLocalBookmarks(remoteData.bookmarks);
            if (doGrp) await overwriteLocalTabGroups(remoteData.tabGroups);
            await saveLastSyncMeta({ time: new Date().toISOString(), action: 'pull_overwrite' });
            showToast('已成功用远端主库覆盖本地浏览器！', 'success');
          } catch (err) {
            showToast(err.message, 'error');
          } finally {
            setLoading(false);
          }
        },
      },
    ],
  });
});

el('btnExportRemote').addEventListener('click', () => {
  triggerJsonDownload(remoteData, 'tabgo-remote-export');
  showToast('已导出远端 JSON 备份', 'success');
});

el('btnAuthAction').addEventListener('click', async () => {
  const auth = await getAuthState();
  if (auth && auth.user) {
    await signOut();
    remoteData = createEmptySyncData();
    setDirty(false);
    updateCounts();
    renderBookmarksView();
    renderTabGroupsView();
    el('btnAuthAction').textContent = '登录 Google';
    el('syncMetaLine').textContent = '已退出 Google 账号';
    showToast('已退出登录', 'info');
  } else {
    try {
      await signIn({ interactive: true, promptConsent: true });
      await loadFromCloud();
      showToast('Google 登录成功', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }
});

// Tab switching
document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b === btn));
    el('panelBookmarks').classList.toggle('hidden', activeTab !== 'bookmarks');
    el('panelTabGroups').classList.toggle('hidden', activeTab !== 'tabGroups');
  });
});

// Bookmark toolbar events
el('btnNewBookmark').addEventListener('click', () => openBookmarkModal(null));
el('btnNewFolder').addEventListener('click', () => openFolderModal(null));
el('btnAddSubfolderSidebar').addEventListener('click', () => openFolderModal(null));

// Sort Menu
function sortNodeArray(nodes, mode) {
  if (!Array.isArray(nodes) || nodes.length <= 1) return;
  const cmpName = (a, b) =>
    (a.title || a.url || '').localeCompare(b.title || b.url || '', 'zh-CN', { numeric: true });

  if (mode === 'folders-first') {
    const folders = nodes.filter((n) => n.type === 'folder');
    const bookmarks = nodes.filter((n) => n.type !== 'folder');
    nodes.length = 0;
    nodes.push(...folders, ...bookmarks);
  } else if (mode === 'name-asc') {
    const folders = nodes.filter((n) => n.type === 'folder').sort(cmpName);
    const bookmarks = nodes.filter((n) => n.type !== 'folder').sort(cmpName);
    nodes.length = 0;
    nodes.push(...folders, ...bookmarks);
  } else if (mode === 'name-desc') {
    const folders = nodes.filter((n) => n.type === 'folder').sort((a, b) => cmpName(b, a));
    const bookmarks = nodes.filter((n) => n.type !== 'folder').sort((a, b) => cmpName(b, a));
    nodes.length = 0;
    nodes.push(...folders, ...bookmarks);
  }
}

function sortAllFoldersFirst(nodes) {
  sortNodeArray(nodes, 'folders-first');
  for (const n of nodes || []) {
    if (n.type === 'folder' && Array.isArray(n.children)) {
      sortAllFoldersFirst(n.children);
    }
  }
}

el('btnSortMenu').addEventListener('click', (e) => {
  e.stopPropagation();
  el('sortMenuPanel').classList.toggle('hidden');
});

document.addEventListener('click', () => {
  el('sortMenuPanel')?.classList.add('hidden');
});

document.querySelectorAll('.sort-menu-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode = btn.dataset.sort;
    el('sortMenuPanel').classList.add('hidden');
    if (mode === 'all-folders-first') {
      for (const rk of ['bookmarksBar', 'otherBookmarks', 'mobileBookmarks']) {
        sortAllFoldersFirst(getRootChildren(rk));
      }
      showToast('已将全部目录整理为「文件夹置顶」（记得保存到云端）', 'success');
    } else {
      const info = getCurrentFolderInfo();
      sortNodeArray(info.children, mode);
      showToast('当前目录已完成排序（记得保存到云端）', 'success');
    }
    setDirty(true);
    renderBookmarksView();
  });
});
el('btnToggleAllFolders').addEventListener('click', () => {
  const allKeys = collectAllCollapsibleKeys();
  const allCollapsed = allKeys.length > 0 && allKeys.every((k) => collapsedFolderKeys.has(k));
  if (allCollapsed) {
    collapsedFolderKeys.clear();
  } else {
    collapsedFolderKeys = new Set(allKeys);
  }
  renderFolderTree();
});

el('btnRenameCurrentFolder').addEventListener('click', () => {
  const info = getCurrentFolderInfo();
  if (!info.isRoot && info.folder) openFolderModal(info.folder);
});

el('btnMoveCurrentFolder').addEventListener('click', () => {
  const info = getCurrentFolderInfo();
  if (!info.isRoot && info.folder) openMoveBookmarkModal(info.folder);
});

el('btnDeleteCurrentFolder').addEventListener('click', () => {
  const info = getCurrentFolderInfo();
  if (info.isRoot || !info.folder) return;
  if (!confirm(`确定删除文件夹「${info.folder.title}」及其下所有内容吗？`)) return;
  const found = findNodeAcrossRoots(info.folder.id);
  if (found) {
    found.list.splice(found.index, 1);
    selectedFolderId = null;
    selectedItemIds.clear();
    setDirty(true);
    updateCounts();
    renderBookmarksView();
    showToast('文件夹已删除（记得保存到云端）', 'info');
  }
});

el('searchBookmarks').addEventListener('input', renderBookmarksView);
el('chkSearchAll').addEventListener('change', renderBookmarksView);

el('chkSelectAll').addEventListener('change', (e) => {
  const checked = e.target.checked;
  const tbody = el('bookmarkTableBody');
  const checkboxes = tbody.querySelectorAll('input[type="checkbox"]');
  const info = getCurrentFolderInfo();
  if (!checked) {
    selectedItemIds.clear();
  } else {
    for (const child of info.children || []) {
      selectedItemIds.add(child.id);
    }
  }
  checkboxes.forEach((c) => (c.checked = checked));
  updateBatchDeleteBtn();
});

el('btnBatchDelete').addEventListener('click', () => {
  if (selectedItemIds.size === 0) return;
  if (!confirm(`确定删除已选中的 ${selectedItemIds.size} 项吗？`)) return;
  for (const id of Array.from(selectedItemIds)) {
    const found = findNodeAcrossRoots(id);
    if (found) found.list.splice(found.index, 1);
  }
  selectedItemIds.clear();
  setDirty(true);
  updateCounts();
  renderBookmarksView();
  showToast('批量删除完成（记得保存到云端）', 'info');
});

// Group toolbar events
el('btnNewGroup').addEventListener('click', () => openGroupModal(null));
el('searchGroups').addEventListener('input', renderTabGroupsView);

// Warn before leaving with unsaved changes
window.addEventListener('beforeunload', (e) => {
  if (isDirty) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// Auto-refresh manager view when background auto-sync updates Google Drive (if no unsaved local edits)
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.tabgo_last_sync_meta && !isDirty) {
    loadFromCloud();
  }
  if (changes.tabgo_auto_sync_status?.newValue) {
    const st = changes.tabgo_auto_sync_status.newValue;
    if (st.state === 'auth_expired' || st.state === 'error') {
      showToast(`自动同步暂停：${st.message}`, 'error');
    }
  }
});

loadFromCloud();
