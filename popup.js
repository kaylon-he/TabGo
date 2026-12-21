import {
  getRedirectUri,
  getClientId,
  isCustomClientId,
  saveClientId,
  resetClientId,
  getAuthState,
  signIn,
  signOut,
  getLastSyncMeta,
  saveLastSyncMeta,
} from './lib/auth.js';
import { loadRemoteData, saveRemoteData } from './lib/drive.js';
import { computeAdditiveMerge, countStats } from './lib/merge.js';
import {
  readLocalSyncData,
  overwriteLocalBookmarks,
  overwriteLocalTabGroups,
  triggerJsonDownload,
} from './lib/browserData.js';

const el = (id) => document.getElementById(id);

let cachedLocalData = null;
let cachedRemoteResult = null;
let pendingMergeResult = null;

function showBanner(message, type = 'info') {
  const banner = el('statusBanner');
  banner.textContent = message;
  banner.className = `banner ${type}`;
  banner.classList.remove('hidden');
}

function hideBanner() {
  el('statusBanner').classList.add('hidden');
}

function formatTime(iso) {
  if (!iso) return '暂无记录';
  try {
    return new Date(iso).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return iso;
  }
}

function getSelectedScope() {
  return {
    includeBookmarks: el('chkBookmarks').checked,
    includeTabGroups: el('chkTabGroups').checked,
  };
}

function setBusy(busy) {
  const ids = [
    'btnLogin',
    'btnLogout',
    'btnRefresh',
    'btnPushToRemote',
    'btnConfirmPush',
    'btnPullOverwrite',
    'btnConfirmPull',
    'btnOpenManager',
  ];
  for (const id of ids) {
    const node = el(id);
    if (node) node.disabled = busy;
  }
}

async function refreshOverview() {
  el('localBmCount').textContent = '…';
  el('localSubStats').textContent = '读取中...';
  el('remoteBmCount').textContent = '…';
  el('remoteSubStats').textContent = '读取中...';

  try {
    const [localData, remoteRes, lastSync] = await Promise.all([
      readLocalSyncData(),
      loadRemoteData(),
      getLastSyncMeta(),
    ]);
    cachedLocalData = localData;
    cachedRemoteResult = remoteRes;

    const lStats = countStats(localData);
    el('localBmCount').textContent = `${lStats.bookmarks}`;
    el('localSubStats').textContent = `${lStats.folders} 文件夹 · ${lStats.tabGroups} 标签组`;

    if (remoteRes.exists) {
      const rStats = countStats(remoteRes.data);
      el('remoteBmCount').textContent = `${rStats.bookmarks}`;
      el('remoteBmUnit').classList.remove('hidden');
      el('remoteSubStats').textContent = `${rStats.folders} 文件夹 · ${rStats.tabGroups} 标签组`;
    } else {
      el('remoteBmCount').textContent = '空';
      el('remoteBmUnit').classList.add('hidden');
      el('remoteSubStats').textContent = '云端暂无数据';
    }

    const syncTime = lastSync?.time || remoteRes.modifiedTime;
    el('lastSyncText').textContent = `上次同步：${formatTime(syncTime)}`;

    const driveLink = el('linkDriveFile');
    const footerDot = el('footerDot');
    if (remoteRes.webViewLink) {
      driveLink.href = remoteRes.webViewLink;
      driveLink.classList.remove('hidden');
      footerDot.classList.remove('hidden');
    } else {
      driveLink.classList.add('hidden');
      footerDot.classList.add('hidden');
    }
  } catch (err) {
    el('remoteBmCount').textContent = '!';
    el('remoteBmUnit').classList.add('hidden');
    el('remoteSubStats').textContent = '读取失败';
    showBanner(err.message, 'error');
  }
}

async function renderClientIdStatus() {
  const [clientId, custom] = await Promise.all([getClientId(), isCustomClientId()]);
  el('inputRedirectUri').value = getRedirectUri();
  el('inputClientId').value = clientId;
  const badge = el('clientIdBadge');
  badge.textContent = custom ? '自定义' : '内置默认';
  badge.classList.toggle('custom', custom);
  el('btnResetClientId').disabled = !custom;
}

async function renderAuthState() {
  const auth = await getAuthState();
  const clientId = await getClientId();
  await renderClientIdStatus();

  if (!clientId) {
    el('settingsPanel').classList.remove('hidden');
  }

  if (auth && auth.user) {
    el('loginView').classList.add('hidden');
    el('mainView').classList.remove('hidden');
    el('userPill').classList.remove('hidden');

    const autoRes = await chrome.storage.local.get('tabgo_auto_sync_enabled');
    const autoEnabled = autoRes.tabgo_auto_sync_enabled !== false;
    el('chkAutoSync').checked = autoEnabled;
    el('autoSyncDot').classList.toggle('active', autoEnabled);

    const email = auth.user.email || auth.user.name || 'Google';
    el('userEmailShort').textContent = email.split('@')[0];
    el('userPill').title = email;

    if (auth.user.picture) {
      el('userAvatar').src = auth.user.picture;
      el('userAvatar').classList.remove('hidden');
    } else {
      el('userAvatar').classList.add('hidden');
    }
    await refreshOverview();
  } else {
    el('loginView').classList.remove('hidden');
    el('mainView').classList.add('hidden');
    el('userPill').classList.add('hidden');
  }
}

// Event bindings
el('btnSettings').addEventListener('click', () => {
  el('settingsPanel').classList.toggle('hidden');
});

el('btnCloseSettings').addEventListener('click', () => {
  el('settingsPanel').classList.add('hidden');
});

el('btnCopyRedirect').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(el('inputRedirectUri').value);
    showBanner('已复制固定重定向 URI', 'success');
  } catch {
    el('inputRedirectUri').select();
    document.execCommand('copy');
    showBanner('已复制固定重定向 URI', 'success');
  }
});

el('btnSaveClientId').addEventListener('click', async () => {
  const val = el('inputClientId').value.trim();
  if (!val || !val.endsWith('.apps.googleusercontent.com')) {
    showBanner('Client ID 格式不正确，应以 .apps.googleusercontent.com 结尾', 'error');
    return;
  }
  const prev = await getClientId();
  await saveClientId(val);
  await renderClientIdStatus();
  el('settingsPanel').classList.add('hidden');
  if (val !== prev) {
    await signOut();
    await renderAuthState();
    showBanner('已替换为新的 Client ID，请点击登录重新授权', 'success');
  } else {
    showBanner('Client ID 配置已保存', 'success');
  }
});

el('btnResetClientId').addEventListener('click', async () => {
  await resetClientId();
  await signOut();
  await renderAuthState();
  el('settingsPanel').classList.add('hidden');
  showBanner('已恢复为内置默认 Client ID，请重新登录', 'info');
});

el('btnLogin').addEventListener('click', async () => {
  hideBanner();
  setBusy(true);
  try {
    await signIn({ interactive: true, promptConsent: true });
    showBanner('Google 账号登录成功', 'success');
    await renderAuthState();
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
});

el('btnLogout').addEventListener('click', async () => {
  setBusy(true);
  try {
    await signOut();
    cachedRemoteResult = null;
    pendingMergeResult = null;
    el('pushPreviewPanel').classList.add('hidden');
    el('pullConfirmPanel').classList.add('hidden');
    showBanner('已退出 Google 账号', 'info');
    await renderAuthState();
  } finally {
    setBusy(false);
  }
});

el('btnRefresh').addEventListener('click', async () => {
  hideBanner();
  setBusy(true);
  try {
    await refreshOverview();
    showBanner('已刷新最新数据', 'info');
  } finally {
    setBusy(false);
  }
});

el('chkAutoSync').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  el('autoSyncDot').classList.toggle('active', enabled);
  try {
    await chrome.runtime.sendMessage({ type: 'TABGO_SET_AUTO_SYNC', enabled });
    showBanner(
      enabled ? '已开启双向自动同步（每分钟检测云端新增，本地新增自动上传）' : '已暂停自动同步',
      'info'
    );
  } catch (err) {
    showBanner(err.message, 'error');
  }
});

// Local -> Remote (Additive Only, direct write without extra confirmation)
el('btnPushToRemote').addEventListener('click', async () => {
  hideBanner();
  el('pullConfirmPanel').classList.add('hidden');
  el('pushPreviewPanel').classList.add('hidden');
  const scope = getSelectedScope();
  if (!scope.includeBookmarks && !scope.includeTabGroups) {
    showBanner('请至少选择一项同步范围', 'error');
    return;
  }

  setBusy(true);
  try {
    showBanner('正在比对并同步到 Google Drive...', 'info');
    const [localData, remoteRes] = await Promise.all([
      readLocalSyncData(),
      loadRemoteData(),
    ]);
    cachedLocalData = localData;
    cachedRemoteResult = remoteRes;

    const mergeResult = computeAdditiveMerge(localData, remoteRes.data, scope);
    const { diff, hasChanges } = mergeResult;

    if (!hasChanges && remoteRes.exists) {
      showBanner('远端已包含本地全部内容，无需新增。', 'success');
      return;
    }

    const saved = await saveRemoteData(mergeResult.mergedData);
    await saveLastSyncMeta({ time: saved.modifiedTime, action: 'push_additive' });
    await refreshOverview();

    showBanner(
      `同步完成！远端新增：书签 +${diff.addedBookmarks} · 文件夹 +${diff.addedBookmarkFolders} · 标签组 +${diff.addedTabGroups}`,
      'success'
    );
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
});

el('btnCancelPush').addEventListener('click', () => {
  pendingMergeResult = null;
  el('pushPreviewPanel').classList.add('hidden');
});

el('btnConfirmPush').addEventListener('click', async () => {
  if (!pendingMergeResult) return;
  setBusy(true);
  try {
    showBanner('正在写入 Google Drive...', 'info');
    const saved = await saveRemoteData(pendingMergeResult.mergedData);
    await saveLastSyncMeta({ time: saved.modifiedTime, action: 'push_additive' });
    pendingMergeResult = null;
    el('pushPreviewPanel').classList.add('hidden');
    await refreshOverview();
    showBanner('同步成功！新增内容已写入 Google Drive。', 'success');
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
});

// Remote -> Overwrite Local
const PULL_PREFS_KEY = 'tabgo_pull_prefs';

async function loadPullPrefs() {
  const res = await chrome.storage.local.get(PULL_PREFS_KEY);
  const p = res[PULL_PREFS_KEY] || {};
  return {
    bookmarks: p.bookmarks !== undefined ? Boolean(p.bookmarks) : true,
    tabGroups: p.tabGroups !== undefined ? Boolean(p.tabGroups) : false,
    backup: p.backup !== undefined ? Boolean(p.backup) : true,
  };
}

async function savePullPrefs() {
  await chrome.storage.local.set({
    [PULL_PREFS_KEY]: {
      bookmarks: el('chkPullBookmarks').checked,
      tabGroups: el('chkPullTabGroups').checked,
      backup: el('chkBackupBeforePull').checked,
    },
  });
}

el('chkPullBookmarks').addEventListener('change', savePullPrefs);
el('chkPullTabGroups').addEventListener('change', savePullPrefs);
el('chkBackupBeforePull').addEventListener('change', savePullPrefs);

el('btnPullOverwrite').addEventListener('click', async () => {
  hideBanner();
  el('pushPreviewPanel').classList.add('hidden');

  setBusy(true);
  try {
    const [localData, remoteRes, prefs] = await Promise.all([
      readLocalSyncData(),
      loadRemoteData(),
      loadPullPrefs(),
    ]);
    cachedLocalData = localData;
    cachedRemoteResult = remoteRes;

    if (!remoteRes.exists) {
      showBanner('云端还没有同步数据，请先从本地同步到远端。', 'error');
      return;
    }

    const rStats = countStats(remoteRes.data);
    const lStats = countStats(localData);
    el('chkPullBookmarks').checked = prefs.bookmarks;
    el('chkPullTabGroups').checked = prefs.tabGroups;
    el('chkBackupBeforePull').checked = prefs.backup;
    el('pullConfirmSummary').textContent =
      `远端共有书签 ${rStats.bookmarks} 条（本机 ${lStats.bookmarks} 条）、标签组 ${rStats.tabGroups} 组（本机 ${lStats.tabGroups} 组）。请选择需要覆盖的内容：`;
    el('pullConfirmPanel').classList.remove('hidden');
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
});

el('btnCancelPull').addEventListener('click', () => {
  el('pullConfirmPanel').classList.add('hidden');
});

el('pullConfirmPanel').addEventListener('click', (e) => {
  if (e.target === el('pullConfirmPanel')) {
    el('pullConfirmPanel').classList.add('hidden');
  }
});

el('btnConfirmPull').addEventListener('click', async () => {
  const doBookmarks = el('chkPullBookmarks').checked;
  const doTabGroups = el('chkPullTabGroups').checked;
  if (!doBookmarks && !doTabGroups) {
    showBanner('请至少勾选一项要覆盖的内容', 'error');
    return;
  }

  setBusy(true);
  try {
    if (el('chkBackupBeforePull').checked) {
      const backupData = cachedLocalData || (await readLocalSyncData());
      triggerJsonDownload(backupData, 'tabgo-local-backup-before-overwrite');
    }

    const remoteRes = cachedRemoteResult || (await loadRemoteData());
    if (!remoteRes.exists) {
      throw new Error('远端无数据');
    }

    showBanner('正在覆盖本地浏览器数据...', 'info');
    if (doBookmarks) {
      await overwriteLocalBookmarks(remoteRes.data.bookmarks);
    }
    if (doTabGroups) {
      await overwriteLocalTabGroups(remoteRes.data.tabGroups);
    }

    await saveLastSyncMeta({ time: new Date().toISOString(), action: 'pull_overwrite' });
    el('pullConfirmPanel').classList.add('hidden');
    await refreshOverview();
    showBanner('已用远端主库覆盖本地浏览器！', 'success');
  } catch (err) {
    showBanner(err.message, 'error');
  } finally {
    setBusy(false);
  }
});

el('btnOpenManager').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('manager.html') });
});

el('btnBackupLocal').addEventListener('click', async () => {
  try {
    const localData = await readLocalSyncData();
    triggerJsonDownload(localData, 'tabgo-local-backup');
    showBanner('已导出本地 JSON 备份', 'success');
  } catch (err) {
    showBanner(err.message, 'error');
  }
});

renderAuthState();
