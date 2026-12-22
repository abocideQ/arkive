/* global chrome, importScripts, ArkiveExt */
'use strict';

importScripts('sync-core.js');

const STORAGE_KEYS = {
  CFG: 'arkive_ext_cfg',
  META: 'arkive_ext_meta',
  BACKUP: 'arkive_ext_last_backup'
};

const PUSH_ALARM = 'arkive_push_debounce';
let isApplyingRemote = false;
let debounceTimer = null;

async function getStorage(keys) {
  return chrome.storage.local.get(keys);
}

async function setStorage(obj) {
  return chrome.storage.local.set(obj);
}

async function loadState() {
  const data = await getStorage([STORAGE_KEYS.CFG, STORAGE_KEYS.META, STORAGE_KEYS.BACKUP]);
  const cfg = data[STORAGE_KEYS.CFG] || null;
  const meta = data[STORAGE_KEYS.META] || {
    localSha: null,
    localUpdatedAt: '',
    localDirty: false,
    lastSyncAt: '',
    lastAction: '未同步',
    lastError: ''
  };
  const backup = data[STORAGE_KEYS.BACKUP] || null;
  return { cfg, meta, backup };
}

async function saveMeta(patch) {
  const { meta } = await loadState();
  const next = Object.assign({}, meta, patch);
  await setStorage({ [STORAGE_KEYS.META]: next });
  return next;
}

async function findBookmarkBarNode() {
  const tree = await chrome.bookmarks.getTree();
  const root = tree && tree[0];
  if (!root || !Array.isArray(root.children) || root.children.length === 0) {
    throw new Error('未找到浏览器书签栏');
  }
  const bars = root.children.filter((c) => c.folderType === 'bookmarks-bar');
  if (bars.length === 1) return bars[0];
  if (bars.length > 1) {
    // Chrome 134+ may expose both local and signed-in account bookmarks-bar; prefer active syncing or non-empty bar
    const syncingBar = bars.find((c) => c.syncing === true);
    if (syncingBar) return syncingBar;
    const nonEmptyBar = bars.find((c) => Array.isArray(c.children) && c.children.length > 0);
    if (nonEmptyBar) return nonEmptyBar;
    return bars[0];
  }
  const byId = root.children.find((c) => c.id === '1');
  if (byId) return byId;
  return root.children[0];
}

async function readLocalBar() {
  const barNode = await findBookmarkBarNode();
  return {
    barId: barNode.id,
    bar: ArkiveExt.extractBarNodes(barNode)
  };
}

async function createNodesRecursively(parentId, nodes) {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.url) {
      await chrome.bookmarks.create({
        parentId: parentId,
        index: i,
        title: n.title == null ? '' : String(n.title),
        url: n.url
      });
    } else if (Array.isArray(n.children)) {
      const folder = await chrome.bookmarks.create({
        parentId: parentId,
        index: i,
        title: n.title == null ? '' : String(n.title)
      });
      await createNodesRecursively(folder.id, n.children);
    }
  }
}

async function applyBarToBrowser(targetBarNodes, saveBackup) {
  isApplyingRemote = true;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  await chrome.alarms.clear(PUSH_ALARM);

  try {
    const barNode = await findBookmarkBarNode();
    if (saveBackup) {
      const prevBar = ArkiveExt.extractBarNodes(barNode);
      await setStorage({
        [STORAGE_KEYS.BACKUP]: {
          savedAt: new Date().toISOString(),
          bar: prevBar
        }
      });
    }
    const existing = barNode.children || [];
    for (let i = existing.length - 1; i >= 0; i--) {
      await chrome.bookmarks.removeTree(existing[i].id);
    }
    await createNodesRecursively(barNode.id, ArkiveExt.canonicalizeBar(targetBarNodes));
  } finally {
    // Cooldown so trailing browser events don't echo-push
    setTimeout(() => {
      isApplyingRemote = false;
    }, 1000);
  }
}

async function pushLocalBar(cfg, reason) {
  const { meta } = await loadState();
  const { bar } = await readLocalBar();
  let sha = meta.localSha;

  for (let attempt = 0; attempt <= 1; attempt++) {
    try {
      const res = await ArkiveExt.githubPutBookmarks(cfg, bar, sha, reason);
      await saveMeta({
        localSha: res.sha,
        localUpdatedAt: res.doc.updatedAt,
        localDirty: false,
        lastSyncAt: res.doc.updatedAt,
        lastAction: '已上传本机书签栏到云端',
        lastError: ''
      });
      return { ok: true, action: 'PUSHED' };
    } catch (err) {
      if (err && err.code === 'CONFLICT' && attempt === 0) {
        const remote = await ArkiveExt.githubFetchBookmarks(cfg);
        sha = remote.exists ? remote.sha : null;
        continue;
      }
      await saveMeta({ lastError: err.message || String(err) });
      throw err;
    }
  }
}

async function smartSync(triggerLabel) {
  const { cfg, meta } = await loadState();
  if (!cfg || !cfg.owner || !cfg.repo || !cfg.pat) {
    return { ok: false, error: '尚未配置 GitHub 仓库与 Token' };
  }
  try {
    const [{ bar: localBar }, remote] = await Promise.all([
      readLocalBar(),
      ArkiveExt.githubFetchBookmarks(cfg)
    ]);

    const decision = ArkiveExt.decideStartupAction({
      localSha: meta.localSha,
      localUpdatedAt: meta.localUpdatedAt,
      localDirty: meta.localDirty,
      remoteExists: remote.exists,
      remoteSha: remote.sha,
      remoteUpdatedAt: remote.doc ? remote.doc.updatedAt : '',
      remoteBar: remote.doc ? remote.doc.bar : [],
      localBar: localBar
    });

    if (decision === 'PUSH_INIT') {
      return await pushLocalBar(cfg, 'feat(arkive): initialize bookmarks.json from browser bar');
    }
    if (decision === 'PUSH_LOCAL') {
      return await pushLocalBar(cfg, 'chore(arkive): sync local bookmark bar changes');
    }
    if (decision === 'PULL_OVERWRITE') {
      await applyBarToBrowser(remote.doc.bar, true);
      const now = new Date().toISOString();
      await saveMeta({
        localSha: remote.sha,
        localUpdatedAt: remote.doc.updatedAt || now,
        localDirty: false,
        lastSyncAt: now,
        lastAction: (triggerLabel || '自动同步') + '：已用云端最新书签栏覆盖本机',
        lastError: ''
      });
      return { ok: true, action: 'PULLED' };
    }

    const now = new Date().toISOString();
    await saveMeta({
      localSha: remote.sha,
      localDirty: false,
      lastSyncAt: now,
      lastAction: '书签栏已是最新，无需覆盖',
      lastError: ''
    });
    return { ok: true, action: 'NOOP' };
  } catch (err) {
    await saveMeta({ lastError: err.message || String(err) });
    return { ok: false, error: err.message || String(err) };
  }
}

async function forcePullOverwrite() {
  const { cfg } = await loadState();
  if (!cfg || !cfg.owner || !cfg.repo || !cfg.pat) {
    return { ok: false, error: '尚未配置仓库' };
  }
  try {
    const remote = await ArkiveExt.githubFetchBookmarks(cfg);
    if (!remote.exists || !remote.doc) {
      return { ok: false, error: '云端尚无 bookmarks.json，请先上传本机书签栏' };
    }
    await applyBarToBrowser(remote.doc.bar, true);
    const now = new Date().toISOString();
    await saveMeta({
      localSha: remote.sha,
      localUpdatedAt: remote.doc.updatedAt || now,
      localDirty: false,
      lastSyncAt: now,
      lastAction: '已强制用云端书签栏覆盖本机',
      lastError: ''
    });
    return { ok: true };
  } catch (err) {
    await saveMeta({ lastError: err.message || String(err) });
    return { ok: false, error: err.message || String(err) };
  }
}

async function forcePushOverwrite() {
  const { cfg } = await loadState();
  if (!cfg || !cfg.owner || !cfg.repo || !cfg.pat) {
    return { ok: false, error: '尚未配置仓库' };
  }
  try {
    const remote = await ArkiveExt.githubFetchBookmarks(cfg);
    await saveMeta({ localSha: remote.exists ? remote.sha : null });
    await pushLocalBar(cfg, 'chore(arkive): force push local bookmark bar');
    return { ok: true };
  } catch (err) {
    await saveMeta({ lastError: err.message || String(err) });
    return { ok: false, error: err.message || String(err) };
  }
}

async function undoLastOverwrite() {
  const { backup } = await loadState();
  if (!backup || !Array.isArray(backup.bar)) {
    return { ok: false, error: '没有可撤销的覆盖备份' };
  }
  await applyBarToBrowser(backup.bar, false);
  await saveMeta({
    localDirty: true,
    localUpdatedAt: new Date().toISOString(),
    lastAction: '已撤销上次覆盖，恢复旧书签栏',
    lastError: ''
  });
  return { ok: true };
}

function scheduleDebouncedPush() {
  if (isApplyingRemote) return;
  loadState().then(({ cfg }) => {
    if (!cfg || !cfg.pat || cfg.autoSyncOnChange === false) return;
    saveMeta({ localDirty: true, localUpdatedAt: new Date().toISOString() });
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(async () => {
      debounceTimer = null;
      if (isApplyingRemote) return;
      const latest = await loadState();
      if (latest.cfg && latest.cfg.pat && latest.meta.localDirty) {
        try {
          await pushLocalBar(latest.cfg, 'chore(arkive): auto-sync bookmark bar change');
        } catch (_e) {}
      }
    }, 4000);
    // Safety alarm in case MV3 worker suspends before setTimeout fires
    chrome.alarms.create(PUSH_ALARM, { delayInMinutes: 0.12 });
  });
}

// --- Browser Lifecycle Listeners ---
chrome.runtime.onStartup.addListener(async () => {
  const { cfg } = await loadState();
  if (cfg && cfg.pat && cfg.autoSyncOnStartup !== false) {
    await smartSync('启动自动同步');
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== PUSH_ALARM || isApplyingRemote) return;
  const { cfg, meta } = await loadState();
  if (cfg && cfg.pat && meta.localDirty) {
    try {
      await pushLocalBar(cfg, 'chore(arkive): auto-sync bookmark bar change');
    } catch (_e) {}
  }
});

['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered'].forEach((ev) => {
  if (chrome.bookmarks[ev]) {
    chrome.bookmarks[ev].addListener(() => {
      scheduleDebouncedPush();
    });
  }
});

// --- Popup Message Router ---
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (!msg || !msg.type) {
      sendResponse({ ok: false, error: 'UNKNOWN_MESSAGE' });
      return;
    }
    if (msg.type === 'GET_STATE') {
      sendResponse({ ok: true, state: await loadState() });
      return;
    }
    if (msg.type === 'SAVE_CONFIG') {
      await setStorage({ [STORAGE_KEYS.CFG]: msg.cfg });
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'UPDATE_PREFS') {
      const { cfg } = await loadState();
      if (cfg) {
        await setStorage({
          [STORAGE_KEYS.CFG]: Object.assign({}, cfg, {
            autoSyncOnStartup: msg.autoSyncOnStartup !== false,
            autoSyncOnChange: msg.autoSyncOnChange !== false
          })
        });
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'CLEAR_CONFIG') {
      await chrome.storage.local.remove([STORAGE_KEYS.CFG]);
      await saveMeta({
        localSha: null,
        localUpdatedAt: '',
        localDirty: false,
        lastAction: '已清除配置，请导入同步码',
        lastError: ''
      });
      sendResponse({ ok: true });
      return;
    }
    if (msg.type === 'SYNC_NOW') {
      sendResponse(await smartSync('手动同步'));
      return;
    }
    if (msg.type === 'FORCE_PULL') {
      sendResponse(await forcePullOverwrite());
      return;
    }
    if (msg.type === 'FORCE_PUSH') {
      sendResponse(await forcePushOverwrite());
      return;
    }
    if (msg.type === 'UNDO_OVERWRITE') {
      sendResponse(await undoLastOverwrite());
      return;
    }
    sendResponse({ ok: false, error: 'UNKNOWN_TYPE' });
  })();
  return true;
});
