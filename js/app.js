(function (root) {
  'use strict';

  const cryptoMod = root.Arkive.crypto;
  const totpMod = root.Arkive.totp;
  const githubMod = root.Arkive.github;
  const storeMod = root.Arkive.store;
  const qrMod = root.Arkive.qr;

  // --- Runtime State (sensitive fields kept ONLY in closure memory, wiped on lock) ---
  const state = {
    activeTab: 'totp', // 'totp' | 'notes' | 'bookmarks' | 'settings'
    unlocked: false,
    synced: false,
    hasUnsavedDraft: false,
    masterPassword: null,
    pat: null,
    vault: null,
    currentSha: null,
    config: storeMod.loadConfig(),
    totpCache: storeMod.loadTotpCache(),
    bookmarksDoc: storeMod.loadBookmarksCache(),
    bookmarksSha: storeMod.getBookmarksSha(),
    syncMeta: storeMod.getLastSyncMeta(),
    syncing: false,
    search: { totp: '', bookmarks: '', notes: '' },
    filter: { bookmarkFolder: 'ALL', noteTag: 'ALL' },
    expandedSnapshots: new Set(),
    revealedFields: new Set(),
    pendingAction: null,
    totpTickTimer: null,
    autoLockTimer: null,
    clipboardClearTimer: null,
    activeCameraStop: null,
    pasteHandler: null
  };

  // --- DOM Helpers ---
  function $(id) { return document.getElementById(id); }

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatTime(iso) {
    if (!iso) return '从未';
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso;
      const pad = function (n) { return String(n).padStart(2, '0'); };
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
        pad(d.getHours()) + ':' + pad(d.getMinutes());
    } catch (_e) {
      return iso;
    }
  }

  function toast(msg, type) {
    const host = $('toast-container');
    if (!host) return;
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' toast-error' : '');
    el.textContent = msg;
    host.appendChild(el);
    requestAnimationFrame(function () { el.classList.add('show'); });
    setTimeout(function () {
      el.classList.remove('show');
      setTimeout(function () { el.remove(); }, 250);
    }, 2800);
  }

  async function copyText(text, isSecret) {
    const val = String(text || '');
    if (!val) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(val);
      } else {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      if (isSecret) {
        const sec = (state.config && Number(state.config.clipboardClearSeconds)) || 30;
        if (state.clipboardClearTimer) clearTimeout(state.clipboardClearTimer);
        if (sec > 0) {
          toast('已复制敏感内容（' + sec + ' 秒后自动清空剪贴板）');
          state.clipboardClearTimer = setTimeout(function () {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText('').catch(function () {});
            }
          }, sec * 1000);
        } else {
          toast('已复制');
        }
      } else {
        toast('已复制到剪贴板');
      }
    } catch (_err) {
      toast('复制失败，请手动选中复制', 'error');
    }
  }

  // --- Auto-lock & Lock Management ---
  function resetAutoLockTimer() {
    if (state.autoLockTimer) {
      clearTimeout(state.autoLockTimer);
      state.autoLockTimer = null;
    }
    if (!state.unlocked) return;
    const mins = state.config && typeof state.config.autoLockMinutes === 'number'
      ? state.config.autoLockMinutes
      : 15;
    if (mins > 0) {
      state.autoLockTimer = setTimeout(function () {
        lockVault('长时间未操作，已自动锁定');
      }, mins * 60 * 1000);
    }
  }

  function lockVault(reason) {
    stopActiveCamera();
    detachPasteHandler();
    state.unlocked = false;
    state.synced = false;
    state.hasUnsavedDraft = false;
    state.masterPassword = null;
    state.pat = null;
    state.vault = null;
    state.revealedFields.clear();
    if (state.autoLockTimer) {
      clearTimeout(state.autoLockTimer);
      state.autoLockTimer = null;
    }
    closeAllModals();
    state.activeTab = 'totp';
    renderAll();
    if (reason) toast(reason);
  }

  function requireUnlocked(actionFn) {
    if (state.unlocked) {
      resetAutoLockTimer();
      actionFn();
      return;
    }
    if (!state.config || !state.config.encryptedPat) {
      state.activeTab = 'settings';
      renderAll();
      toast('请先在设置中初始化仓库或导入设置同步码');
      return;
    }
    state.pendingAction = actionFn;
    openUnlockModal();
  }

  // --- Sync Engine (Strict Cloud-Confirmed Atomic Writes) ---
  const CONFLICT_MSG = '检测到另一台设备已更新云端数据，为防覆盖本次写入已拦截；请先点击左侧栏「同步」拉取最新后再保存';

  function updateSyncIndicator(text, busy) {
    state.syncing = !!busy;
    const el = $('sync-status-text');
    if (el) el.textContent = text;
    const dot = $('sync-status-dot');
    if (dot) dot.className = 'status-dot' + (busy ? ' syncing' : (state.unlocked ? ' online' : ''));
    const topBar = $('top-progress');
    if (topBar) topBar.classList.toggle('active', !!busy);
    const syncBtn = $('btn-sidebar-sync');
    if (syncBtn) {
      syncBtn.disabled = !!busy;
      syncBtn.textContent = busy ? '同步中…' : '同步';
    }
  }

  async function pullAndDecryptVault() {
    updateSyncIndicator('正在同步…', true);
    try {
      const res = await githubMod.fetchVaultFile(state.config, state.pat);
      if (!res.exists) {
        const empty = storeMod.createEmptyVault();
        const env = await cryptoMod.encryptVault(empty, state.masterPassword);
        const putRes = await githubMod.putVaultFile(
          state.config,
          state.pat,
          env,
          null,
          'feat(arkive): initialize encrypted vault'
        );
        state.vault = empty;
        state.currentSha = putRes.sha;
      } else {
        const decrypted = await cryptoMod.decryptVault(res.envelope, state.masterPassword);
        state.vault = storeMod.normalizeVault(decrypted);
        state.currentSha = res.sha;
      }
      storeMod.saveTotpCache(state.vault.totps);
      state.totpCache = storeMod.loadTotpCache();

      // Also sync bookmarks.json (v2 snapshot cards with automatic v1 migration)
      const bmRes = await githubMod.fetchJsonFile(state.config, state.pat, 'bookmarks.json');
      if (bmRes.exists && bmRes.data) {
        state.bookmarksDoc = storeMod.normalizeBookmarksDoc(bmRes.data);
        state.bookmarksSha = bmRes.sha;
        storeMod.saveBookmarksCache(state.bookmarksDoc);
        storeMod.saveBookmarksSha(state.bookmarksSha);
      } else {
        const legacy = (state.vault.bookmarks || []).filter(function (b) { return !b.deletedAt && b.url; });
        const bar = [];
        legacy.forEach(function (b) {
          storeMod.addBookmarkToTree(bar, { title: b.title, url: b.url, folder: b.folder || '书签栏' });
        });
        const now = new Date().toISOString();
        const counts = storeMod.countTreeBookmarks(bar);
        state.bookmarksDoc = {
          format: 'arkive-bookmarks',
          version: 2,
          updatedAt: now,
          snapshots: counts.bookmarks > 0 ? [{
            id: storeMod.uuid(),
            createdAt: now,
            browser: '历史导入书签',
            label: '',
            totalCount: counts.bookmarks,
            folderCount: counts.folders,
            tree: bar
          }] : []
        };
        state.bookmarksSha = null;
        storeMod.saveBookmarksCache(state.bookmarksDoc);
        if (state.bookmarksDoc.snapshots.length > 0) {
          const putBm = await githubMod.putJsonFile(
            state.config,
            state.pat,
            'bookmarks.json',
            state.bookmarksDoc,
            null,
            'feat(arkive): initialize bookmarks snapshots'
          );
          state.bookmarksSha = putBm.sha;
          storeMod.saveBookmarksSha(state.bookmarksSha);
        }
      }

      const nowIso = new Date().toISOString();
      state.synced = true;
      storeMod.saveLastSyncMeta(state.currentSha, nowIso);
      state.syncMeta = storeMod.getLastSyncMeta();
      updateSyncIndicator('已同步 ' + formatTime(nowIso), false);
    } catch (err) {
      updateSyncIndicator('同步失败', false);
      throw err;
    }
  }

  async function commitBookmarksChange(mutatorFn, commitMessage) {
    if (!state.unlocked || !state.synced || !state.config || !state.pat) {
      throw new Error('请先点击左侧栏「同步」完成解锁与云端同步后再修改');
    }
    const draftDoc = storeMod.normalizeBookmarksDoc(JSON.parse(JSON.stringify(state.bookmarksDoc || storeMod.createEmptyBookmarksDoc())));
    const result = mutatorFn(draftDoc.snapshots);
    if (result === false) return { changed: false };

    draftDoc.format = 'arkive-bookmarks';
    draftDoc.version = 2;
    draftDoc.updatedAt = new Date().toISOString();
    const cleanDoc = storeMod.normalizeBookmarksDoc(draftDoc);

    updateSyncIndicator('正在上传书签…', true);
    try {
      const putRes = await githubMod.putJsonFile(
        state.config,
        state.pat,
        'bookmarks.json',
        cleanDoc,
        state.bookmarksSha,
        commitMessage || 'chore(arkive): update bookmarks snapshots'
      );
      state.bookmarksDoc = cleanDoc;
      state.bookmarksSha = putRes.sha;
      storeMod.saveBookmarksCache(state.bookmarksDoc);
      storeMod.saveBookmarksSha(state.bookmarksSha);
      const nowIso = new Date().toISOString();
      storeMod.saveLastSyncMeta(state.currentSha, nowIso);
      state.syncMeta = storeMod.getLastSyncMeta();
      state.hasUnsavedDraft = false;
      updateSyncIndicator('已同步 ' + formatTime(nowIso), false);
      return { changed: true, result: result };
    } catch (err) {
      updateSyncIndicator('上传失败', false);
      if (err && err.code === 'CONFLICT') {
        throw new Error(CONFLICT_MSG);
      }
      throw new Error('上传失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  async function commitVaultChange(mutatorFn, commitMessage, overridePassword) {
    if (!state.unlocked || !state.synced || !state.vault || !state.config || !state.pat) {
      throw new Error('请先点击左侧栏「同步」完成解锁与云端同步后再修改');
    }
    const draftVault = JSON.parse(JSON.stringify(state.vault));
    const result = mutatorFn(draftVault);
    if (result === false) return { changed: false };

    const pwdToUse = overridePassword || state.masterPassword;
    updateSyncIndicator('正在加密上传…', true);
    try {
      const env = await cryptoMod.encryptVault(draftVault, pwdToUse);
      const putRes = await githubMod.putVaultFile(
        state.config,
        state.pat,
        env,
        state.currentSha,
        commitMessage || 'chore(arkive): update encrypted vault'
      );
      state.vault = draftVault;
      state.currentSha = putRes.sha;
      storeMod.saveTotpCache(state.vault.totps);
      state.totpCache = storeMod.loadTotpCache();
      const nowIso = new Date().toISOString();
      storeMod.saveLastSyncMeta(state.currentSha, nowIso);
      state.syncMeta = storeMod.getLastSyncMeta();
      state.hasUnsavedDraft = false;
      updateSyncIndicator('已同步 ' + formatTime(nowIso), false);
      return { changed: true, result: result };
    } catch (err) {
      updateSyncIndicator('上传失败', false);
      if (err && err.code === 'CONFLICT') {
        throw new Error(CONFLICT_MSG);
      }
      throw new Error('上传失败：' + (err && err.message ? err.message : String(err)));
    }
  }

  // --- Modal Helpers ---
  function stopActiveCamera() {
    if (state.activeCameraStop) {
      try { state.activeCameraStop(); } catch (_e) {}
      state.activeCameraStop = null;
    }
  }

  function detachPasteHandler() {
    if (state.pasteHandler) {
      window.removeEventListener('paste', state.pasteHandler);
      state.pasteHandler = null;
    }
  }

  function closeAllModals() {
    stopActiveCamera();
    detachPasteHandler();
    state.hasUnsavedDraft = false;
    document.querySelectorAll('.modal-backdrop').forEach(function (el) {
      el.classList.remove('open');
      el.innerHTML = '';
    });
  }

  function openModal(html) {
    closeAllModals();
    const host = $('modal-host');
    host.innerHTML = html;
    host.classList.add('open');
    const closeBtns = host.querySelectorAll('[data-close-modal]');
    closeBtns.forEach(function (btn) {
      btn.addEventListener('click', closeAllModals);
    });
    return host;
  }

  // --- Unlock Modal ---
  function openUnlockModal() {
    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>输入主密码解锁</h2>' +
          '<button class="icon-btn" data-close-modal aria-label="关闭">✕</button>' +
        '</div>' +
        '<form id="unlock-form" class="modal-body">' +
          '<p class="muted-text">解锁后将自动解密本地 Token 并从私有库 <code>' +
            esc(state.config.owner + '/' + state.config.repo) + '</code> 同步数据。</p>' +
          '<div class="field-group">' +
            '<label for="unlock-password">主密码</label>' +
            '<input id="unlock-password" type="password" autocomplete="current-password" placeholder="请输入主密码" required />' +
          '</div>' +
          '<div id="unlock-error" class="error-banner" hidden></div>' +
          '<div class="modal-footer">' +
            '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
            '<button type="submit" id="unlock-submit" class="btn btn-primary">解锁并同步</button>' +
          '</div>' +
        '</form>' +
      '</div>'
    );

    const input = host.querySelector('#unlock-password');
    const errEl = host.querySelector('#unlock-error');
    const submitBtn = host.querySelector('#unlock-submit');
    setTimeout(function () { if (input) input.focus(); }, 30);

    host.querySelector('#unlock-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const pwd = input.value;
      if (!pwd) return;
      errEl.hidden = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '解密中…';

      try {
        const pat = await cryptoMod.decryptPat(state.config.encryptedPat, pwd);
        state.masterPassword = pwd;
        state.pat = pat;
        submitBtn.textContent = '同步中…';
        await pullAndDecryptVault();
        state.unlocked = true;
        resetAutoLockTimer();
        closeAllModals();
        const next = state.pendingAction;
        state.pendingAction = null;
        if (next) {
          next();
        } else {
          renderAll();
        }
        toast('已解锁并同步最新数据');
      } catch (err) {
        state.masterPassword = null;
        state.pat = null;
        state.unlocked = false;
        let msg = err && err.message ? err.message : '解锁失败';
        if (msg === 'INVALID_PASSWORD_OR_CORRUPT') {
          msg = '主密码错误，请重试';
        }
        errEl.textContent = msg;
        errEl.hidden = false;
        submitBtn.disabled = false;
        submitBtn.textContent = '解锁并同步';
        input.select();
      }
    });
  }

  // --- Sidebar & Navigation ---
  function closeMobileSidebar() {
    document.body.classList.remove('sidebar-open');
  }

  function switchTab(tab) {
    closeMobileSidebar();
    if (tab === 'totp' || tab === 'bookmarks') {
      state.activeTab = tab;
      renderAll();
      return;
    }
    if (tab === 'settings' && (!state.config || !state.config.encryptedPat)) {
      state.activeTab = 'settings';
      renderAll();
      return;
    }
    requireUnlocked(function () {
      state.activeTab = tab;
      renderAll();
    });
  }

  function renderSidebar() {
    const isConfigured = !!(state.config && state.config.encryptedPat);
    const items = [
      { id: 'totp', label: '动态码', locked: false },
      { id: 'bookmarks', label: '书签', locked: false },
      { id: 'notes', label: '笔记', locked: !state.unlocked },
      { id: 'settings', label: '设置', locked: isConfigured && !state.unlocked }
    ];

    items.forEach(function (it) {
      const btn = document.querySelector('[data-nav="' + it.id + '"]');
      if (!btn) return;
      btn.classList.toggle('active', state.activeTab === it.id);
      const lockBadge = btn.querySelector('.nav-lock');
      if (lockBadge) {
        lockBadge.hidden = !it.locked;
      }
    });

    const lockBtn = $('btn-sidebar-lock');
    if (lockBtn) {
      if (state.unlocked) {
        lockBtn.textContent = '锁定';
        lockBtn.className = 'sidebar-action-btn active-white';
      } else if (isConfigured) {
        lockBtn.textContent = '解锁';
        lockBtn.className = 'sidebar-action-btn';
      } else {
        lockBtn.textContent = '初始化';
        lockBtn.className = 'sidebar-action-btn';
      }
    }

    const syncBtn = $('btn-sidebar-sync');
    if (syncBtn) {
      syncBtn.disabled = !!state.syncing;
      syncBtn.textContent = state.syncing ? '同步中…' : '同步';
    }

    const mobileTitle = $('mobile-page-title');
    if (mobileTitle) {
      const map = { totp: '动态码', bookmarks: '书签', notes: '笔记', settings: '设置' };
      mobileTitle.textContent = map[state.activeTab] || 'Arkive';
    }

    if (!state.syncing) {
      if (state.syncMeta && state.syncMeta.lastSync) {
        updateSyncIndicator('上次同步 ' + formatTime(state.syncMeta.lastSync), false);
      } else {
        updateSyncIndicator(isConfigured ? '等待同步' : '未配置仓库', false);
      }
    }
  }

  // --- TAB 1: 动态码 (2FA TOTP, Password-Free Default View) ---
  function getActiveTotps() {
    const source = state.unlocked && state.vault
      ? state.vault.totps.filter(function (t) { return !t.deletedAt; })
      : state.totpCache;
    return source.slice().sort(function (a, b) {
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      return String(a.issuer || '').localeCompare(String(b.issuer || ''), 'zh');
    });
  }

  function renderTotpTab() {
    const stage = $('main-stage');
    const all = getActiveTotps();
    const q = state.search.totp.trim().toLowerCase();
    const list = q
      ? all.filter(function (t) {
          return (t.issuer || '').toLowerCase().includes(q) || (t.account || '').toLowerCase().includes(q);
        })
      : all;

    const isConfigured = !!(state.config && state.config.encryptedPat);

    let html =
      '<div class="page-header">' +
        '<div>' +
          '<h1>动态码</h1>' +
          '<p class="page-sub">离线实时计算 · 点击卡片即可复制' +
            (state.unlocked ? ' · 已解锁可编辑' : ' · 免密查看模式') +
          '</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button id="btn-totp-export" class="btn btn-ghost">导出给谷歌验证器</button>' +
          '<button id="btn-totp-add" class="btn btn-primary">+ 添加动态码</button>' +
        '</div>' +
      '</div>' +
      '<div class="toolbar">' +
        '<input id="totp-search" class="search-input" type="search" placeholder="搜索站点或账号…" value="' + esc(state.search.totp) + '" />' +
      '</div>';

    if (list.length === 0) {
      html +=
        '<div class="empty-state">' +
          '<div class="empty-title">' + (all.length === 0 ? '暂无动态码' : '没有匹配的动态码') + '</div>' +
          '<p class="muted-text">' +
            (!isConfigured
              ? '先前往「设置」连接你的 GitHub 私有库，或导入其他设备的设置同步码。'
              : (all.length === 0
                  ? '支持手机扫码、上传/粘贴截图（含 Google Authenticator 批量导出二维码）或手动粘贴密钥。'
                  : '换个关键词试试。')) +
          '</p>' +
          (!isConfigured
            ? '<button id="btn-goto-setup" class="btn btn-primary">前往设置初始化</button>'
            : (all.length === 0 ? '<button id="btn-empty-add-totp" class="btn btn-primary">+ 添加第一条动态码</button>' : '')) +
        '</div>';
    } else {
      html += '<div id="totp-grid" class="totp-grid">';
      list.forEach(function (item) {
        html +=
          '<div class="totp-card" data-totp-id="' + esc(item.id) + '">' +
            '<div class="totp-card-top">' +
              '<div class="totp-meta">' +
                '<div class="totp-issuer">' + (item.pinned ? '<span class="pin-mark">★</span>' : '') + esc(item.issuer) + '</div>' +
                '<div class="totp-account">' + esc(item.account || '—') + '</div>' +
              '</div>' +
              '<div class="totp-card-actions">' +
                '<button class="icon-btn" data-totp-qr="' + esc(item.id) + '" title="单个二维码">QR</button>' +
                '<button class="icon-btn" data-totp-pin="' + esc(item.id) + '" title="' + (item.pinned ? '取消置顶' : '置顶') + '">' + (item.pinned ? '★' : '☆') + '</button>' +
                '<button class="icon-btn" data-totp-edit="' + esc(item.id) + '" title="编辑">✎</button>' +
              '</div>' +
            '</div>' +
            '<div class="totp-code-row" data-totp-copy="' + esc(item.id) + '" title="点击复制验证码">' +
              '<div class="totp-code" data-code-display="' + esc(item.id) + '">--- ---</div>' +
              '<div class="totp-timer">' +
                '<svg class="ring-svg" viewBox="0 0 36 36">' +
                  '<circle class="ring-bg" cx="18" cy="18" r="15"></circle>' +
                  '<circle class="ring-fg" data-ring="' + esc(item.id) + '" cx="18" cy="18" r="15" stroke-dasharray="94.25" stroke-dashoffset="0"></circle>' +
                '</svg>' +
                '<span class="ring-sec" data-sec="' + esc(item.id) + '">30</span>' +
              '</div>' +
            '</div>' +
          '</div>';
      });
      html += '</div>';
    }

    stage.innerHTML = html;

    const searchEl = $('totp-search');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.search.totp = searchEl.value;
        renderTotpTab();
        const s = $('totp-search');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      });
    }

    const gotoSetup = $('btn-goto-setup');
    if (gotoSetup) gotoSetup.addEventListener('click', function () { switchTab('settings'); });

    const emptyAdd = $('btn-empty-add-totp');
    if (emptyAdd) emptyAdd.addEventListener('click', function () { requireUnlocked(openAddTotpModal); });

    const addBtn = $('btn-totp-add');
    if (addBtn) addBtn.addEventListener('click', function () { requireUnlocked(openAddTotpModal); });

    const exportBtn = $('btn-totp-export');
    if (exportBtn) exportBtn.addEventListener('click', function () { requireUnlocked(openExportTotpModal); });

    stage.querySelectorAll('[data-totp-copy]').forEach(function (el) {
      el.addEventListener('click', async function () {
        const id = el.getAttribute('data-totp-copy');
        const item = all.find(function (x) { return x.id === id; });
        if (!item) return;
        try {
          const res = await totpMod.generateTotp(item.secret, item);
          await copyText(res.code, false);
        } catch (_e) {
          toast('密钥格式无效', 'error');
        }
      });
    });

    stage.querySelectorAll('[data-totp-pin]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.stopPropagation();
        const id = el.getAttribute('data-totp-pin');
        requireUnlocked(async function () {
          if (state.syncing) return;
          try {
            await commitVaultChange(function (draft) {
              const item = draft.totps.find(function (x) { return x.id === id; });
              if (!item) return false;
              item.pinned = !item.pinned;
              item.updatedAt = new Date().toISOString();
            }, 'chore(arkive): toggle totp pin');
            renderTotpTab();
            toast('已更新置顶状态并同步');
          } catch (err) {
            toast(err.message || '置顶失败', 'error');
          }
        });
      });
    });

    stage.querySelectorAll('[data-totp-edit]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.stopPropagation();
        const id = el.getAttribute('data-totp-edit');
        requireUnlocked(function () { openEditTotpModal(id); });
      });
    });

    stage.querySelectorAll('[data-totp-qr]').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.stopPropagation();
        const id = el.getAttribute('data-totp-qr');
        requireUnlocked(function () { openSingleTotpQrModal(id); });
      });
    });

    refreshTotpCodes();
  }

  async function refreshTotpCodes() {
    if (state.activeTab !== 'totp') return;
    const all = getActiveTotps();
    const now = Date.now();
    const circumference = 94.25;
    for (let i = 0; i < all.length; i++) {
      const item = all[i];
      const codeEl = document.querySelector('[data-code-display="' + CSS.escape(item.id) + '"]');
      if (!codeEl) continue;
      try {
        const res = await totpMod.generateTotp(item.secret, {
          algorithm: item.algorithm,
          digits: item.digits,
          period: item.period,
          timestampMs: now
        });
        codeEl.textContent = totpMod.formatCode(res.code);
        const urgent = res.remaining <= 5;
        codeEl.classList.toggle('urgent', urgent);
        const secEl = document.querySelector('[data-sec="' + CSS.escape(item.id) + '"]');
        if (secEl) {
          secEl.textContent = String(res.remaining);
          secEl.classList.toggle('urgent', urgent);
        }
        const ringEl = document.querySelector('[data-ring="' + CSS.escape(item.id) + '"]');
        if (ringEl) {
          const offset = circumference * (1 - res.progress);
          ringEl.setAttribute('stroke-dashoffset', offset.toFixed(2));
          ringEl.classList.toggle('urgent', urgent);
        }
      } catch (_e) {
        codeEl.textContent = 'ERR';
      }
    }
  }

  function startTotpTicker() {
    if (state.totpTickTimer) clearInterval(state.totpTickTimer);
    state.totpTickTimer = setInterval(function () {
      if (state.activeTab === 'totp') refreshTotpCodes();
    }, 1000);
  }

  // --- Add / Import TOTP Modal (Mobile Camera + Image Upload + Ctrl+V Paste + Manual) ---
  function openAddTotpModal() {
    const showCamera = qrMod.canUseCameraScan();
    let stagedItems = [];

    const host = openModal(
      '<div class="modal-card">' +
        '<div class="modal-header">' +
          '<h2>添加 / 导入动态码</h2>' +
          '<button class="icon-btn" data-close-modal aria-label="关闭">✕</button>' +
        '</div>' +
        '<div class="modal-body">' +
          '<div class="import-methods">' +
            (showCamera
              ? '<button type="button" id="btn-scan-camera" class="btn btn-primary">手机摄像头扫码</button>'
              : '') +
            '<label class="btn btn-ghost file-btn">上传二维码图片<input id="totp-qr-file" type="file" accept="image/*" hidden /></label>' +
          '</div>' +
          '<div id="totp-paste-zone" class="paste-zone" tabindex="0">' +
            '支持直接按 <strong>Ctrl+V</strong> 粘贴二维码截图（兼容单个 <code>otpauth://</code> 与 Google Authenticator 批量导出二维码 <code>otpauth-migration://</code>）' +
          '</div>' +
          '<div id="camera-box" class="camera-box" hidden>' +
            '<video id="qr-video" playsinline muted></video>' +
            '<canvas id="qr-canvas" hidden></canvas>' +
            '<button type="button" id="btn-stop-camera" class="btn btn-ghost btn-sm">关闭摄像头</button>' +
          '</div>' +
          '<div class="divider"><span>或手动输入密钥 / 链接</span></div>' +
          '<div class="field-group">' +
            '<label for="totp-raw-input">密钥（Base32）或 otpauth:// / otpauth-migration:// 链接</label>' +
            '<textarea id="totp-raw-input" rows="2" placeholder="例如 JBSWY3DPEHPK3PXP 或 otpauth://totp/... 或 otpauth-migration://offline?data=..."></textarea>' +
          '</div>' +
          '<div class="grid-2" id="totp-manual-meta">' +
            '<div class="field-group">' +
              '<label for="totp-issuer">站点名称（手动输密钥时必填）</label>' +
              '<input id="totp-issuer" type="text" placeholder="例如 GitHub / 阿里云" />' +
            '</div>' +
            '<div class="field-group">' +
              '<label for="totp-account">账号（可选）</label>' +
              '<input id="totp-account" type="text" placeholder="例如 user@example.com" />' +
            '</div>' +
          '</div>' +
          '<div id="totp-import-error" class="error-banner" hidden></div>' +
          '<div id="totp-preview-box" class="preview-box" hidden></div>' +
          '<div class="modal-footer">' +
            '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
            '<button type="button" id="btn-parse-totp" class="btn btn-ghost">解析预览</button>' +
            '<button type="button" id="btn-confirm-totp" class="btn btn-primary">确认导入</button>' +
          '</div>' +
        '</div>' +
      '</div>'
    );

    const rawInput = host.querySelector('#totp-raw-input');
    const issuerInput = host.querySelector('#totp-issuer');
    const accountInput = host.querySelector('#totp-account');
    const errEl = host.querySelector('#totp-import-error');
    const previewBox = host.querySelector('#totp-preview-box');
    const cameraBox = host.querySelector('#camera-box');

    function showErr(msg) {
      errEl.textContent = msg;
      errEl.hidden = !msg;
    }

    function renderPreview(items, skippedHotp) {
      stagedItems = items;
      if (!items.length) {
        previewBox.hidden = true;
        return;
      }
      let html = '<div class="preview-title">已解析 <strong>' + items.length + '</strong> 条动态码' +
        (skippedHotp ? '（已忽略 ' + skippedHotp + ' 条非 TOTP 条目）' : '') + '：</div><ul class="preview-list">';
      items.forEach(function (it) {
        html += '<li><span>' + esc(it.issuer) + (it.account ? ' · ' + esc(it.account) : '') + '</span><span class="muted-text">' + esc(it.digits) + '位/' + esc(it.algorithm) + '</span></li>';
      });
      html += '</ul>';
      previewBox.innerHTML = html;
      previewBox.hidden = false;
    }

    function handleDecodedText(text) {
      showErr('');
      rawInput.value = text;
      try {
        const res = totpMod.parseImportInput(text, issuerInput.value, accountInput.value);
        renderPreview(res.items, res.skippedHotp);
        toast('已识别 ' + res.items.length + ' 条动态码');
      } catch (err) {
        showErr('二维码内容不是有效的 2FA 链接或密钥：' + (err.message || err));
      }
    }

    async function handleImageFile(file) {
      if (!file) return;
      showErr('');
      try {
        const decoded = await qrMod.decodeFileOrBlob(file);
        handleDecodedText(decoded);
      } catch (_err) {
        showErr('未在图片中识别到清晰的二维码，请确保截图包含完整二维码区域后重试');
      }
    }

    host.querySelector('#totp-qr-file').addEventListener('change', function (e) {
      const f = e.target.files && e.target.files[0];
      if (f) handleImageFile(f);
      e.target.value = '';
    });

    state.pasteHandler = function (e) {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.indexOf('image/') === 0) {
          e.preventDefault();
          const blob = items[i].getAsFile();
          if (blob) handleImageFile(blob);
          return;
        }
      }
    };
    window.addEventListener('paste', state.pasteHandler);

    if (showCamera) {
      const camBtn = host.querySelector('#btn-scan-camera');
      const stopBtn = host.querySelector('#btn-stop-camera');
      const videoEl = host.querySelector('#qr-video');
      const canvasEl = host.querySelector('#qr-canvas');

      camBtn.addEventListener('click', async function () {
        showErr('');
        cameraBox.hidden = false;
        try {
          const ctrl = await qrMod.startCameraScanner(
            videoEl,
            canvasEl,
            function (text) {
              cameraBox.hidden = true;
              state.activeCameraStop = null;
              handleDecodedText(text);
            },
            function (err) {
              cameraBox.hidden = true;
              showErr('无法打开摄像头：' + (err.message || '请检查浏览器相机权限'));
            }
          );
          state.activeCameraStop = ctrl.stop;
        } catch (_e) {
          cameraBox.hidden = true;
        }
      });

      stopBtn.addEventListener('click', function () {
        stopActiveCamera();
        cameraBox.hidden = true;
      });
    }

    host.querySelector('#btn-parse-totp').addEventListener('click', function () {
      showErr('');
      try {
        const res = totpMod.parseImportInput(rawInput.value, issuerInput.value, accountInput.value);
        renderPreview(res.items, res.skippedHotp);
      } catch (err) {
        showErr('解析失败：请检查密钥是否为合法 Base32，或链接格式是否正确');
      }
    });

    host.querySelectorAll('input, textarea').forEach(function (el) {
      el.addEventListener('input', function () { state.hasUnsavedDraft = true; });
    });

    host.querySelector('#btn-confirm-totp').addEventListener('click', async function () {
      const btn = host.querySelector('#btn-confirm-totp');
      showErr('');
      let itemsToImport = stagedItems;
      if (!itemsToImport.length) {
        try {
          const res = totpMod.parseImportInput(rawInput.value, issuerInput.value, accountInput.value);
          itemsToImport = res.items;
        } catch (_err) {
          showErr('请先扫码、上传/粘贴二维码截图，或输入有效的 2FA 密钥/链接');
          return;
        }
      }
      const dedupeCheck = storeMod.dedupeTotps(state.vault.totps, itemsToImport);
      if (dedupeCheck.added.length === 0) {
        toast('这些动态码均已存在，未重复导入');
        closeAllModals();
        return;
      }
      btn.disabled = true;
      btn.textContent = '上传中…';
      try {
        await commitVaultChange(function (draft) {
          const d = storeMod.dedupeTotps(draft.totps, itemsToImport);
          if (d.added.length === 0) return false;
          d.added.forEach(function (x) { draft.totps.push(x); });
        }, 'feat(arkive): add ' + dedupeCheck.added.length + ' totp entries');
        closeAllModals();
        renderTotpTab();
        toast('已上传并导入 ' + dedupeCheck.added.length + ' 条动态码' + (dedupeCheck.skipped ? '（跳过 ' + dedupeCheck.skipped + ' 条重复）' : ''));
      } catch (err) {
        state.hasUnsavedDraft = true;
        showErr(err.message || '上传失败');
        btn.disabled = false;
        btn.textContent = '确认导入';
      }
    });
  }

  function openEditTotpModal(id) {
    const item = state.vault.totps.find(function (x) { return x.id === id; });
    if (!item) return;

    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>编辑动态码</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<form id="edit-totp-form" class="modal-body">' +
          '<div class="field-group"><label>站点名称</label><input id="ed-totp-issuer" type="text" value="' + esc(item.issuer) + '" required /></div>' +
          '<div class="field-group"><label>账号</label><input id="ed-totp-account" type="text" value="' + esc(item.account) + '" /></div>' +
          '<div class="field-group"><label>密钥（只读，点击复制）</label><div class="inline-copy"><input type="password" id="ed-totp-secret" value="' + esc(item.secret) + '" readonly /><button type="button" id="ed-toggle-secret" class="btn btn-ghost btn-sm">显示</button><button type="button" id="ed-copy-secret" class="btn btn-ghost btn-sm">复制</button></div></div>' +
          '<div id="ed-totp-err" class="error-banner" hidden></div>' +
          '<div class="modal-footer between">' +
            '<button type="button" id="btn-del-totp" class="btn btn-danger">删除</button>' +
            '<div class="row-gap">' +
              '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
              '<button type="submit" id="btn-save-totp" class="btn btn-primary">保存</button>' +
            '</div>' +
          '</div>' +
        '</form>' +
      '</div>'
    );

    const errEl = host.querySelector('#ed-totp-err');
    host.querySelectorAll('#ed-totp-issuer, #ed-totp-account').forEach(function (el) {
      el.addEventListener('input', function () { state.hasUnsavedDraft = true; });
    });

    const secInput = host.querySelector('#ed-totp-secret');
    host.querySelector('#ed-toggle-secret').addEventListener('click', function (e) {
      const hidden = secInput.type === 'password';
      secInput.type = hidden ? 'text' : 'password';
      e.target.textContent = hidden ? '隐藏' : '显示';
    });
    host.querySelector('#ed-copy-secret').addEventListener('click', function () {
      copyText(item.secret, true);
    });

    host.querySelector('#btn-del-totp').addEventListener('click', async function () {
      if (!confirm('确认删除动态码「' + item.issuer + '」？删除后可在 Git 历史版本中找回。')) return;
      const delBtn = host.querySelector('#btn-del-totp');
      errEl.hidden = true;
      delBtn.disabled = true;
      delBtn.textContent = '删除中…';
      try {
        await commitVaultChange(function (draft) {
          const target = draft.totps.find(function (x) { return x.id === id; });
          if (!target) return false;
          const now = new Date().toISOString();
          target.deletedAt = now;
          target.updatedAt = now;
        }, 'chore(arkive): delete totp entry');
        closeAllModals();
        renderTotpTab();
        toast('已删除动态码并同步');
      } catch (err) {
        errEl.textContent = err.message || '删除失败';
        errEl.hidden = false;
        delBtn.disabled = false;
        delBtn.textContent = '删除';
      }
    });

    host.querySelector('#edit-totp-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const saveBtn = host.querySelector('#btn-save-totp');
      errEl.hidden = true;
      saveBtn.disabled = true;
      saveBtn.textContent = '上传中…';
      const nextIssuer = host.querySelector('#ed-totp-issuer').value.trim() || '未命名';
      const nextAccount = host.querySelector('#ed-totp-account').value.trim();
      try {
        await commitVaultChange(function (draft) {
          const target = draft.totps.find(function (x) { return x.id === id; });
          if (!target) return false;
          target.issuer = nextIssuer;
          target.account = nextAccount;
          target.updatedAt = new Date().toISOString();
        }, 'chore(arkive): update totp entry');
        closeAllModals();
        renderTotpTab();
        toast('已保存修改并同步');
      } catch (err) {
        state.hasUnsavedDraft = true;
        errEl.textContent = err.message || '保存失败';
        errEl.hidden = false;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    });
  }

  function openSingleTotpQrModal(id) {
    const item = state.vault.totps.find(function (x) { return x.id === id; });
    if (!item) return;
    const uri = totpMod.buildOtpAuthUri(item);

    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>' + esc(item.issuer) + ' · 单个二维码</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<div class="modal-body center-col">' +
          '<p class="muted-text">使用 Google Authenticator 或任意 2FA App 扫描此二维码导入。</p>' +
          '<div id="single-qr-box"></div>' +
          '<div class="modal-footer">' +
            '<button type="button" id="btn-copy-otpauth" class="btn btn-ghost">复制链接</button>' +
            '<button type="button" class="btn btn-primary" data-close-modal>完成</button>' +
          '</div>' +
        '</div>' +
      '</div>'
    );

    qrMod.renderQrToContainer(host.querySelector('#single-qr-box'), uri, { size: 240 });
    host.querySelector('#btn-copy-otpauth').addEventListener('click', function () {
      copyText(uri, true);
    });
  }

  // --- Export to Google Authenticator Modal (otpauth-migration:// multi-batch QR) ---
  function openExportTotpModal() {
    const list = getActiveTotps();
    if (list.length === 0) {
      toast('当前没有可导出的动态码');
      return;
    }

    let selectedIds = new Set(list.map(function (t) { return t.id; }));
    let uris = [];
    let currentIdx = 0;

    let checkHtml = '';
    list.forEach(function (t) {
      checkHtml +=
        '<label class="check-row">' +
          '<input type="checkbox" data-exp-id="' + esc(t.id) + '" checked />' +
          '<span><strong>' + esc(t.issuer) + '</strong>' + (t.account ? ' <span class="muted-text">(' + esc(t.account) + ')</span>' : '') + '</span>' +
        '</label>';
    });

    const host = openModal(
      '<div class="modal-card">' +
        '<div class="modal-header">' +
          '<h2>导出到 Google Authenticator</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<div class="modal-body">' +
          '<p class="muted-text">打开手机 Google Authenticator → 菜单 → <strong>转移账号</strong> → <strong>导入账号</strong> → 扫描下方二维码（每张最多 10 条，自动分批）。</p>' +
          '<div class="export-select-bar">' +
            '<span id="exp-count-label">已选 ' + list.length + ' / ' + list.length + ' 条</span>' +
            '<div class="row-gap">' +
              '<button type="button" id="exp-select-all" class="btn btn-ghost btn-sm">全选</button>' +
              '<button type="button" id="exp-select-none" class="btn btn-ghost btn-sm">清空</button>' +
            '</div>' +
          '</div>' +
          '<div class="export-checklist">' + checkHtml + '</div>' +
          '<div id="exp-qr-stage" class="center-col">' +
            '<div id="exp-qr-canvas"></div>' +
            '<div id="exp-batch-nav" class="batch-nav" hidden>' +
              '<button type="button" id="exp-prev" class="btn btn-ghost btn-sm">上一张</button>' +
              '<span id="exp-batch-label">1 / 1</span>' +
              '<button type="button" id="exp-next" class="btn btn-ghost btn-sm">下一张</button>' +
            '</div>' +
          '</div>' +
          '<div class="modal-footer">' +
            '<button type="button" id="exp-copy-uri" class="btn btn-ghost">复制当前导出链接</button>' +
            '<button type="button" class="btn btn-primary" data-close-modal>完成</button>' +
          '</div>' +
        '</div>' +
      '</div>'
    );

    const qrBox = host.querySelector('#exp-qr-canvas');
    const batchNav = host.querySelector('#exp-batch-nav');
    const batchLabel = host.querySelector('#exp-batch-label');
    const countLabel = host.querySelector('#exp-count-label');

    function rebuildQr() {
      const chosen = list.filter(function (t) { return selectedIds.has(t.id); });
      countLabel.textContent = '已选 ' + chosen.length + ' / ' + list.length + ' 条';
      if (chosen.length === 0) {
        uris = [];
        qrBox.innerHTML = '<div class="muted-text" style="padding:24px 0">请至少勾选 1 条动态码</div>';
        batchNav.hidden = true;
        return;
      }
      uris = totpMod.encodeMigrationUris(chosen, 10);
      currentIdx = Math.min(currentIdx, uris.length - 1);
      renderCurrentBatch();
    }

    function renderCurrentBatch() {
      if (!uris.length) return;
      qrMod.renderQrToContainer(qrBox, uris[currentIdx], { size: 260, ecLevel: 'L' });
      batchNav.hidden = uris.length <= 1;
      batchLabel.textContent = '第 ' + (currentIdx + 1) + ' / ' + uris.length + ' 张二维码';
      host.querySelector('#exp-prev').disabled = currentIdx === 0;
      host.querySelector('#exp-next').disabled = currentIdx === uris.length - 1;
    }

    host.querySelectorAll('[data-exp-id]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        const id = cb.getAttribute('data-exp-id');
        if (cb.checked) selectedIds.add(id); else selectedIds.delete(id);
        currentIdx = 0;
        rebuildQr();
      });
    });

    host.querySelector('#exp-select-all').addEventListener('click', function () {
      selectedIds = new Set(list.map(function (t) { return t.id; }));
      host.querySelectorAll('[data-exp-id]').forEach(function (cb) { cb.checked = true; });
      currentIdx = 0;
      rebuildQr();
    });

    host.querySelector('#exp-select-none').addEventListener('click', function () {
      selectedIds.clear();
      host.querySelectorAll('[data-exp-id]').forEach(function (cb) { cb.checked = false; });
      currentIdx = 0;
      rebuildQr();
    });

    host.querySelector('#exp-prev').addEventListener('click', function () {
      if (currentIdx > 0) { currentIdx--; renderCurrentBatch(); }
    });
    host.querySelector('#exp-next').addEventListener('click', function () {
      if (currentIdx < uris.length - 1) { currentIdx++; renderCurrentBatch(); }
    });
    host.querySelector('#exp-copy-uri').addEventListener('click', function () {
      if (uris[currentIdx]) copyText(uris[currentIdx], true);
    });

    rebuildQr();
  }

  // --- TAB 2: 书签 (Password-Free Tree-Expandable Snapshot Cards) ---
  function detectBrowserInfo() {
    const ua = (typeof navigator !== 'undefined' && navigator.userAgent) ? navigator.userAgent : '';
    let browser = '浏览器';
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/OPR\/|Opera/i.test(ua)) browser = 'Opera';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Chrome\//i.test(ua)) browser = 'Chrome';
    else if (/Safari\//i.test(ua)) browser = 'Safari';

    let os = '';
    if (/Windows/i.test(ua)) os = 'Windows';
    else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/Linux/i.test(ua)) os = 'Linux';

    return os ? (browser + ' · ' + os) : browser;
  }

  function renderBookmarkTreeHtml(nodes, forceOpen) {
    const arr = Array.isArray(nodes) ? nodes : [];
    if (arr.length === 0) return '<div class="muted-text" style="font-size:12px;padding:6px 0">空文件夹</div>';
    let html = '';
    for (let i = 0; i < arr.length; i++) {
      const n = arr[i];
      if (!n) continue;
      if (typeof n.url === 'string' && n.url.trim()) {
        let hostLabel = n.url;
        try { hostLabel = new URL(n.url).host; } catch (_e) {}
        html +=
          '<div class="bm-tree-item">' +
            '<a class="bm-tree-link" href="' + esc(n.url) + '" target="_blank" rel="noopener noreferrer">' + esc(n.title || hostLabel) + '</a>' +
            '<span class="bm-tree-host">' + esc(hostLabel) + '</span>' +
            '<button type="button" class="icon-btn bm-copy-btn" data-bm-copy="' + esc(n.url) + '" title="复制链接">复</button>' +
          '</div>';
      } else if (Array.isArray(n.children)) {
        const counts = storeMod.countTreeBookmarks(n.children);
        html +=
          '<details class="bm-tree-folder"' + (forceOpen ? ' open' : '') + '>' +
            '<summary class="bm-tree-summary">' +
              '<span class="bm-folder-arrow">▸</span>' +
              '<span class="bm-folder-name">' + esc(n.title || '文件夹') + '</span>' +
              '<span class="bm-folder-count">' + counts.bookmarks + '</span>' +
            '</summary>' +
            '<div class="bm-tree-children">' +
              renderBookmarkTreeHtml(n.children, forceOpen) +
            '</div>' +
          '</details>';
      }
    }
    return html;
  }

  function renderBookmarksTab() {
    const stage = $('main-stage');
    const doc = storeMod.normalizeBookmarksDoc(state.bookmarksDoc);
    const allSnapshots = (doc.snapshots || []).slice().sort(function (a, b) {
      return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    });

    const q = state.search.bookmarks.trim().toLowerCase();
    const visibleSnapshots = [];
    allSnapshots.forEach(function (snap) {
      if (!q) {
        visibleSnapshots.push({ snap: snap, tree: snap.tree, matchCount: snap.totalCount });
        return;
      }
      const metaMatch = (snap.browser || '').toLowerCase().includes(q) ||
        (snap.label || '').toLowerCase().includes(q) ||
        formatTime(snap.createdAt).toLowerCase().includes(q);
      if (metaMatch) {
        visibleSnapshots.push({ snap: snap, tree: snap.tree, matchCount: snap.totalCount });
        return;
      }
      const filteredTree = storeMod.filterBookmarkTree(snap.tree, q);
      const cnt = storeMod.countTreeBookmarks(filteredTree).bookmarks;
      if (cnt > 0) {
        visibleSnapshots.push({ snap: snap, tree: filteredTree, matchCount: cnt });
      }
    });

    let html =
      '<div class="page-header">' +
        '<div>' +
          '<h1>书签</h1>' +
          '<p class="page-sub">免密浏览 · 每次导入生成独立快照卡片 · 点击卡片树状展开</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button id="btn-bm-import-trigger" class="btn btn-primary">导入书签</button>' +
          '<input id="bm-import-html" type="file" accept=".html,.htm,text/html" hidden />' +
        '</div>' +
      '</div>' +
      '<div class="toolbar">' +
        '<input id="bm-search" class="search-input" type="search" placeholder="搜索所有书签卡片中的标题、网址、文件夹或备注…" value="' + esc(state.search.bookmarks) + '" />' +
      '</div>';

    if (visibleSnapshots.length === 0) {
      html +=
        '<div class="empty-state" id="bm-drop-empty">' +
          '<div class="empty-title">' + (allSnapshots.length === 0 ? '暂无书签快照' : '没有匹配的书签') + '</div>' +
          '<p class="muted-text">' +
            (allSnapshots.length === 0
              ? '点击右上角「导入书签」（或直接将浏览器导出的 HTML 书签文件拖到这里），每次导入都会按日期与浏览器信息保存为一张可树状展开的卡片。'
              : '换个关键词试试。') +
          '</p>' +
        '</div>';
    } else {
      html += '<div class="bm-snapshots">';
      visibleSnapshots.forEach(function (entry) {
        const snap = entry.snap;
        const isExpanded = !!q || state.expandedSnapshots.has(snap.id);
        const counts = storeMod.countTreeBookmarks(snap.tree);
        html +=
          '<div class="bm-snap-card" data-snap-id="' + esc(snap.id) + '">' +
            '<div class="bm-snap-head" data-snap-toggle="' + esc(snap.id) + '">' +
              '<span class="bm-snap-chevron">' + (isExpanded ? '▾' : '▸') + '</span>' +
              '<div class="bm-snap-info">' +
                '<div class="bm-snap-title-row">' +
                  '<span class="bm-snap-date">' + esc(formatTime(snap.createdAt)) + '</span>' +
                  '<span class="tag-chip">' + esc(snap.browser || '浏览器书签') + '</span>' +
                  (snap.label ? '<span class="tag-chip bm-label-chip">' + esc(snap.label) + '</span>' : '') +
                '</div>' +
                '<div class="bm-snap-meta">' +
                  (q ? ('匹配 ' + entry.matchCount + ' 条 · ') : '') +
                  '共 ' + counts.bookmarks + ' 条书签 · ' + counts.folders + ' 个文件夹' +
                '</div>' +
              '</div>' +
              '<div class="bm-snap-actions">' +
                '<button type="button" class="btn btn-ghost btn-sm" data-snap-export="' + esc(snap.id) + '" title="导出为浏览器 HTML 书签">导出</button>' +
                '<button type="button" class="icon-btn" data-snap-rename="' + esc(snap.id) + '" title="修改备注">✎</button>' +
                '<button type="button" class="icon-btn bm-del-btn" data-snap-delete="' + esc(snap.id) + '" title="删除此书签卡片">✕</button>' +
              '</div>' +
            '</div>' +
            (isExpanded
              ? '<div class="bm-tree">' + renderBookmarkTreeHtml(entry.tree, !!q) + '</div>'
              : '') +
          '</div>';
      });
      html += '</div>';
    }

    stage.innerHTML = html;

    const searchEl = $('bm-search');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.search.bookmarks = searchEl.value;
        renderBookmarksTab();
        const s = $('bm-search');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      });
    }

    function handleHtmlFile(file) {
      if (!file) return;
      file.text().then(function (text) {
        const importedTree = storeMod.parseNetscapeBookmarksToTree(text);
        const counts = storeMod.countTreeBookmarks(importedTree);
        if (counts.bookmarks === 0 && counts.folders === 0) {
          toast('未在 HTML 文件中解析到有效书签', 'error');
          return;
        }
        openImportBookmarkModal(importedTree, counts);
      }).catch(function () {
        toast('读取书签文件失败', 'error');
      });
    }

    $('btn-bm-import-trigger').addEventListener('click', function () {
      requireUnlocked(function () { $('bm-import-html').click(); });
    });

    $('bm-import-html').addEventListener('change', function (e) {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (f) handleHtmlFile(f);
    });

    // Support drag-and-drop HTML bookmark file directly onto Bookmarks page
    stage.ondragover = function (e) {
      if (state.activeTab !== 'bookmarks') return;
      e.preventDefault();
    };
    stage.ondrop = function (e) {
      if (state.activeTab !== 'bookmarks') return;
      e.preventDefault();
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      requireUnlocked(function () { handleHtmlFile(f); });
    };

    stage.querySelectorAll('[data-snap-toggle]').forEach(function (head) {
      head.addEventListener('click', function (e) {
        if (e.target.closest('button')) return;
        const sid = head.getAttribute('data-snap-toggle');
        if (state.expandedSnapshots.has(sid)) state.expandedSnapshots.delete(sid);
        else state.expandedSnapshots.add(sid);
        renderBookmarksTab();
      });
    });

    stage.querySelectorAll('[data-snap-export]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        const sid = btn.getAttribute('data-snap-export');
        const snap = allSnapshots.find(function (s) { return s.id === sid; });
        if (!snap) return;
        const htmlStr = storeMod.exportBookmarkTreeToNetscapeHtml(snap.tree);
        const blob = new Blob([htmlStr], { type: 'text/html;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const safeDate = (snap.createdAt || new Date().toISOString()).slice(0, 10);
        a.download = 'arkive-bookmarks-' + safeDate + '.html';
        a.click();
        URL.revokeObjectURL(url);
        toast('已导出该书签卡片为浏览器 HTML');
      });
    });

    stage.querySelectorAll('[data-snap-rename]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        const sid = btn.getAttribute('data-snap-rename');
        requireUnlocked(function () { openRenameSnapshotModal(sid); });
      });
    });

    stage.querySelectorAll('[data-snap-delete]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        const sid = btn.getAttribute('data-snap-delete');
        const snap = allSnapshots.find(function (s) { return s.id === sid; });
        if (!snap) return;
        requireUnlocked(async function () {
          const titleText = formatTime(snap.createdAt) + ' · ' + (snap.label || snap.browser);
          if (!confirm('确认删除书签卡片「' + titleText + '」（共 ' + snap.totalCount + ' 条）？')) return;
          btn.disabled = true;
          try {
            await commitBookmarksChange(function (draftSnapshots) {
              const idx = draftSnapshots.findIndex(function (x) { return x.id === sid; });
              if (idx === -1) return false;
              draftSnapshots.splice(idx, 1);
            }, 'chore(arkive): delete bookmark snapshot');
            state.expandedSnapshots.delete(sid);
            renderBookmarksTab();
            toast('已删除书签卡片并同步');
          } catch (err) {
            toast(err.message || '删除失败', 'error');
            btn.disabled = false;
          }
        });
      });
    });

    stage.querySelectorAll('[data-bm-copy]').forEach(function (btn) {
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        copyText(btn.getAttribute('data-bm-copy'), false);
      });
    });
  }

  function openImportBookmarkModal(importedTree, counts) {
    const defaultBrowser = detectBrowserInfo();
    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>保存为新书签卡片</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<form id="bm-snap-form" class="modal-body">' +
          '<p class="muted-text">已解析 <strong>' + counts.bookmarks + '</strong> 条书签、<strong>' + counts.folders + '</strong> 个文件夹（完整保留多级树状结构）。每次导入会生成一张独立卡片。</p>' +
          '<div class="field-group"><label>浏览器 / 设备信息（自动识别，可修改）</label><input id="bm-imp-browser" type="text" value="' + esc(defaultBrowser) + '" required /></div>' +
          '<div class="field-group"><label>账号 / 备注标签（可选）</label><input id="bm-imp-label" type="text" placeholder="例如 abocide / 公司电脑 / 个人号" /></div>' +
          '<div id="bm-imp-err" class="error-banner" hidden></div>' +
          '<div class="modal-footer">' +
            '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
            '<button type="submit" id="bm-imp-submit" class="btn btn-primary">保存并上传</button>' +
          '</div>' +
        '</form>' +
      '</div>'
    );

    const errEl = host.querySelector('#bm-imp-err');
    const saveBtn = host.querySelector('#bm-imp-submit');
    host.querySelectorAll('input').forEach(function (el) {
      el.addEventListener('input', function () { state.hasUnsavedDraft = true; });
    });

    host.querySelector('#bm-snap-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      errEl.hidden = true;
      saveBtn.disabled = true;
      saveBtn.textContent = '上传中…';
      const now = new Date().toISOString();
      const newId = storeMod.uuid();
      const browserVal = host.querySelector('#bm-imp-browser').value.trim() || defaultBrowser;
      const labelVal = host.querySelector('#bm-imp-label').value.trim();
      try {
        await commitBookmarksChange(function (draftSnapshots) {
          draftSnapshots.unshift({
            id: newId,
            createdAt: now,
            browser: browserVal,
            label: labelVal,
            totalCount: counts.bookmarks,
            folderCount: counts.folders,
            tree: importedTree
          });
        }, 'feat(arkive): add bookmark snapshot (' + browserVal + ')');
        state.expandedSnapshots.add(newId);
        closeAllModals();
        renderBookmarksTab();
        toast('已保存为新书签卡片并同步');
      } catch (err) {
        state.hasUnsavedDraft = true;
        errEl.textContent = err.message || '保存失败';
        errEl.hidden = false;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存并上传';
      }
    });
  }

  function openRenameSnapshotModal(sid) {
    const doc = storeMod.normalizeBookmarksDoc(state.bookmarksDoc);
    const snap = (doc.snapshots || []).find(function (s) { return s.id === sid; });
    if (!snap) return;

    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>编辑书签卡片信息</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<form id="bm-rename-form" class="modal-body">' +
          '<div class="field-group"><label>浏览器 / 设备信息</label><input id="bm-rn-browser" type="text" value="' + esc(snap.browser || '') + '" required /></div>' +
          '<div class="field-group"><label>账号 / 备注标签（可选）</label><input id="bm-rn-label" type="text" value="' + esc(snap.label || '') + '" placeholder="例如 abocide / 工作电脑" /></div>' +
          '<div id="bm-rn-err" class="error-banner" hidden></div>' +
          '<div class="modal-footer">' +
            '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
            '<button type="submit" id="bm-rn-submit" class="btn btn-primary">保存</button>' +
          '</div>' +
        '</form>' +
      '</div>'
    );

    const errEl = host.querySelector('#bm-rn-err');
    const saveBtn = host.querySelector('#bm-rn-submit');
    host.querySelectorAll('input').forEach(function (el) {
      el.addEventListener('input', function () { state.hasUnsavedDraft = true; });
    });

    host.querySelector('#bm-rename-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      errEl.hidden = true;
      saveBtn.disabled = true;
      saveBtn.textContent = '上传中…';
      const nextBrowser = host.querySelector('#bm-rn-browser').value.trim() || '浏览器书签';
      const nextLabel = host.querySelector('#bm-rn-label').value.trim();
      try {
        await commitBookmarksChange(function (draftSnapshots) {
          const target = draftSnapshots.find(function (x) { return x.id === sid; });
          if (!target) return false;
          target.browser = nextBrowser;
          target.label = nextLabel;
        }, 'chore(arkive): rename bookmark snapshot');
        closeAllModals();
        renderBookmarksTab();
        toast('已更新卡片信息并同步');
      } catch (err) {
        state.hasUnsavedDraft = true;
        errEl.textContent = err.message || '保存失败';
        errEl.hidden = false;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    });
  }

  // --- TAB 3: 笔记 (Ultra-Minimalist Plain Notes, Auto First-Line Title) ---
  function getNoteFullText(note) {
    if (!note) return '';
    let text = String(note.content || '');
    // Backward compatibility: preserve any legacy structured fields cleanly
    if (Array.isArray(note.fields) && note.fields.length > 0) {
      const fieldLines = note.fields
        .filter(function (f) { return f && (f.label || f.value); })
        .map(function (f) { return (f.label ? f.label + ': ' : '') + (f.value || ''); });
      if (fieldLines.length > 0) {
        const prefix = (note.title && (!text || text.indexOf(note.title) !== 0)) ? note.title + '\n' : '';
        text = prefix + fieldLines.join('\n') + (text ? '\n\n' + text : '');
      }
    } else if (!text && note.title) {
      text = note.title;
    }
    return text;
  }

  function extractNoteTitleAndBody(content, fallbackTitle) {
    const normalized = String(content || '').replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    let titleIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim()) {
        titleIdx = i;
        break;
      }
    }
    if (titleIdx === -1) {
      return { title: fallbackTitle || '无标题笔记', preview: '' };
    }
    const rawTitle = lines[titleIdx].trim().replace(/^#{1,6}\s+/, '').trim();
    const title = rawTitle || fallbackTitle || '无标题笔记';
    const preview = lines.slice(titleIdx + 1).join('\n').trim();
    return { title: title, preview: preview };
  }

  function renderPlainWithLinks(text) {
    const escaped = esc(text);
    return escaped.replace(/(https?:\/\/[^\s<>"'`]+)/g, function (match) {
      let url = match;
      let trailing = '';
      while (/[.,;:!?)]$/.test(url)) {
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      if (!url) return match;
      return '<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>' + trailing;
    });
  }

  function renderNotesTab() {
    const stage = $('main-stage');
    const all = (state.vault ? state.vault.notes : []).filter(function (n) { return !n.deletedAt; });

    const q = state.search.notes.trim().toLowerCase();
    const list = all.filter(function (n) {
      if (!q) return true;
      const fullText = getNoteFullText(n).toLowerCase();
      return (n.title || '').toLowerCase().includes(q) || fullText.includes(q);
    }).sort(function (a, b) {
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    let html =
      '<div class="page-header">' +
        '<div>' +
          '<h1>笔记</h1>' +
          '<p class="page-sub">极简加密笔记 · 第一行自动作为标题 · 点击卡片查看与复制</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button id="btn-note-add" class="btn btn-primary">+ 新建笔记</button>' +
        '</div>' +
      '</div>' +
      '<div class="toolbar">' +
        '<input id="note-search" class="search-input" type="search" placeholder="搜索笔记内容…" value="' + esc(state.search.notes) + '" />' +
      '</div>';

    if (list.length === 0) {
      html +=
        '<div class="empty-state">' +
          '<div class="empty-title">' + (all.length === 0 ? '暂无笔记' : '没有匹配的笔记') + '</div>' +
          '<p class="muted-text">点击右上角「+ 新建笔记」直接开始记录，第一行会自动识别为标题。</p>' +
        '</div>';
    } else {
      html += '<div class="notes-grid">';
      list.forEach(function (n) {
        const fullText = getNoteFullText(n);
        const parts = extractNoteTitleAndBody(fullText, n.title);
        html +=
          '<div class="note-card-simple" data-open-note="' + esc(n.id) + '">' +
            '<div class="note-card-simple-head">' +
              '<div class="note-card-simple-title">' + (n.pinned ? '<span class="pin-mark">★</span>' : '') + esc(parts.title) + '</div>' +
              '<button class="icon-btn" data-note-pin="' + esc(n.id) + '" title="' + (n.pinned ? '取消置顶' : '置顶') + '">' + (n.pinned ? '★' : '☆') + '</button>' +
            '</div>' +
            (parts.preview ? '<div class="note-preview">' + renderPlainWithLinks(parts.preview) + '</div>' : '') +
            '<div class="note-foot muted-text">' + esc(formatTime(n.updatedAt)) + '</div>' +
          '</div>';
      });
      html += '</div>';
    }

    stage.innerHTML = html;

    const searchEl = $('note-search');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.search.notes = searchEl.value;
        renderNotesTab();
        const s = $('note-search');
        if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); }
      });
    }

    $('btn-note-add').addEventListener('click', function () { openNoteSheet(null, 'edit'); });

    stage.querySelectorAll('[data-open-note]').forEach(function (card) {
      card.addEventListener('click', function (e) {
        if (e.target.closest('a, button')) return;
        openNoteSheet(card.getAttribute('data-open-note'), 'view');
      });
    });

    stage.querySelectorAll('[data-note-pin]').forEach(function (btn) {
      btn.addEventListener('click', async function (e) {
        e.stopPropagation();
        if (state.syncing) return;
        const nid = btn.getAttribute('data-note-pin');
        try {
          await commitVaultChange(function (draft) {
            const n = draft.notes.find(function (x) { return x.id === nid; });
            if (!n) return false;
            n.pinned = !n.pinned;
            n.updatedAt = new Date().toISOString();
          }, 'chore(arkive): toggle note pin');
          renderNotesTab();
          toast('已更新置顶状态并同步');
        } catch (err) {
          toast(err.message || '置顶失败', 'error');
        }
      });
    });
  }

  function openNoteSheet(id, initialMode) {
    let currentId = id || null;
    let mode = currentId ? (initialMode || 'view') : 'edit';

    function getCurrentNote() {
      return currentId ? state.vault.notes.find(function (x) { return x.id === currentId; }) : null;
    }

    function renderSheet() {
      const existing = getCurrentNote();
      const fullText = existing ? getNoteFullText(existing) : '';

      if (mode === 'view' && existing) {
        const parts = extractNoteTitleAndBody(fullText, existing.title);
        const host = openModal(
          '<div class="note-editor-sheet">' +
            '<div class="note-editor-bar">' +
              '<button type="button" id="nt-back" class="btn btn-ghost btn-sm">← 返回</button>' +
              '<div class="row-gap">' +
                '<button type="button" id="nt-copy" class="btn btn-ghost btn-sm">复制</button>' +
                '<button type="button" id="nt-delete" class="btn btn-danger btn-sm">删除</button>' +
                '<button type="button" id="nt-enter-edit" class="btn btn-primary btn-sm">编辑</button>' +
              '</div>' +
            '</div>' +
            '<div class="note-view-canvas">' +
              '<div class="note-view-title">' + esc(parts.title) + '</div>' +
              (parts.preview ? '<div class="note-view-body">' + renderPlainWithLinks(parts.preview) + '</div>' : '') +
            '</div>' +
            '<div id="nt-err" class="error-banner note-editor-err" hidden></div>' +
            '<div class="note-editor-foot">' +
              '<span>更新于 ' + esc(formatTime(existing.updatedAt)) + '</span>' +
              '<span>' + fullText.length + ' 字 · 可直接选中复制</span>' +
            '</div>' +
          '</div>'
        );

        const errEl = host.querySelector('#nt-err');
        host.querySelector('#nt-back').addEventListener('click', closeAllModals);
        host.querySelector('#nt-copy').addEventListener('click', function () {
          copyText(fullText, true);
        });
        host.querySelector('#nt-enter-edit').addEventListener('click', function () {
          mode = 'edit';
          renderSheet();
        });
        host.querySelector('#nt-delete').addEventListener('click', async function () {
          if (!confirm('确认删除笔记「' + parts.title + '」？')) return;
          const delBtn = host.querySelector('#nt-delete');
          errEl.hidden = true;
          delBtn.disabled = true;
          delBtn.textContent = '删除中…';
          try {
            await commitVaultChange(function (draft) {
              const target = draft.notes.find(function (x) { return x.id === currentId; });
              if (!target) return false;
              const now = new Date().toISOString();
              target.deletedAt = now;
              target.updatedAt = now;
            }, 'chore(arkive): delete note');
            closeAllModals();
            renderNotesTab();
            toast('已删除笔记并同步');
          } catch (err) {
            errEl.textContent = err.message || '删除失败';
            errEl.hidden = false;
            delBtn.disabled = false;
            delBtn.textContent = '删除';
          }
        });
        return;
      }

      // --- Edit Mode ---
      const host = openModal(
        '<div class="note-editor-sheet">' +
          '<div class="note-editor-bar">' +
            '<button type="button" id="nt-back" class="btn btn-ghost btn-sm">' + (existing ? '← 取消' : '← 返回') + '</button>' +
            '<div class="row-gap">' +
              '<button type="button" id="nt-submit" class="btn btn-primary btn-sm">保存</button>' +
            '</div>' +
          '</div>' +
          '<textarea id="nt-content" class="note-canvas-input" placeholder="第一行将自动作为标题&#10;&#10;在这里自由记录账号、项目链接、备忘或任意私密信息…">' + esc(fullText) + '</textarea>' +
          '<div id="nt-err" class="error-banner note-editor-err" hidden></div>' +
          '<div class="note-editor-foot">' +
            '<span id="nt-foot-title" class="note-editor-foot-title"></span>' +
            '<span id="nt-foot-count"></span>' +
          '</div>' +
        '</div>'
      );

      const ta = host.querySelector('#nt-content');
      const errEl = host.querySelector('#nt-err');
      const saveBtn = host.querySelector('#nt-submit');
      const footTitle = host.querySelector('#nt-foot-title');
      const footCount = host.querySelector('#nt-foot-count');

      function updateFooterMeta() {
        const info = extractNoteTitleAndBody(ta.value, '无标题笔记');
        footTitle.textContent = '标题：' + info.title;
        footCount.textContent = ta.value.length + ' 字 · Ctrl+S 保存';
      }

      updateFooterMeta();
      setTimeout(function () {
        ta.focus();
        if (!existing) ta.setSelectionRange(0, 0);
      }, 30);

      ta.addEventListener('input', function () {
        state.hasUnsavedDraft = ta.value !== fullText;
        updateFooterMeta();
      });

      async function handleSave() {
        const content = ta.value;
        if (!content.trim()) {
          errEl.textContent = '请输入笔记内容后再保存';
          errEl.hidden = false;
          ta.focus();
          return;
        }
        errEl.hidden = true;
        saveBtn.disabled = true;
        saveBtn.textContent = '保存中…';
        const now = new Date().toISOString();
        const derivedTitle = extractNoteTitleAndBody(content, '无标题笔记').title;
        const newId = existing ? currentId : storeMod.uuid();

        try {
          await commitVaultChange(function (draft) {
            if (existing) {
              const target = draft.notes.find(function (x) { return x.id === currentId; });
              if (!target) return false;
              target.title = derivedTitle;
              target.content = content;
              target.fields = [];
              target.tags = [];
              target.updatedAt = now;
            } else {
              draft.notes.push({
                id: newId,
                title: derivedTitle,
                content: content,
                fields: [],
                tags: [],
                pinned: false,
                createdAt: now,
                updatedAt: now,
                deletedAt: null
              });
            }
          }, existing ? 'chore(arkive): update note' : 'feat(arkive): add note');
          currentId = newId;
          mode = 'view';
          renderNotesTab();
          renderSheet();
          toast('笔记已保存并同步');
        } catch (err) {
          state.hasUnsavedDraft = true;
          errEl.textContent = err.message || '保存失败';
          errEl.hidden = false;
          saveBtn.disabled = false;
          saveBtn.textContent = '保存';
        }
      }

      saveBtn.addEventListener('click', handleSave);

      host.querySelector('#nt-back').addEventListener('click', function () {
        if (state.hasUnsavedDraft && !confirm('当前笔记有未保存的改动，确认放弃？')) return;
        state.hasUnsavedDraft = false;
        if (existing) {
          mode = 'view';
          renderSheet();
        } else {
          closeAllModals();
        }
      });

      ta.addEventListener('keydown', function (e) {
        if (e.key === 'Tab') {
          e.preventDefault();
          const s = ta.selectionStart;
          const end = ta.selectionEnd;
          ta.value = ta.value.slice(0, s) + '  ' + ta.value.slice(end);
          ta.setSelectionRange(s + 2, s + 2);
          state.hasUnsavedDraft = ta.value !== fullText;
          updateFooterMeta();
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          handleSave();
        }
      });
    }

    renderSheet();
  }

  // --- TAB 4: 设置 (First-Time Setup + Sync + Device Migration + Security + Backup & History) ---
  function renderSettingsTab() {
    const stage = $('main-stage');
    const isConfigured = !!(state.config && state.config.encryptedPat);

    if (!isConfigured) {
      renderFirstTimeSetup(stage);
      return;
    }

    const cfg = state.config;
    stage.innerHTML =
      '<div class="page-header">' +
        '<div>' +
          '<h1>设置</h1>' +
          '<p class="page-sub">GitHub 私有库连接、设置同步码、安全策略与历史版本</p>' +
        '</div>' +
      '</div>' +

      '<div class="settings-stack">' +
        '<section class="settings-card">' +
          '<h2>GitHub 私有库连接</h2>' +
          '<p class="muted-text">当前仓库：<code>' + esc(cfg.owner + '/' + cfg.repo) + '</code>（分支 <code>' + esc(cfg.branch) + '</code>，文件 <code>' + esc(cfg.filePath) + '</code>）</p>' +
          '<p class="muted-text">Token 已通过你的主密码使用 PBKDF2-SHA256 (600,000 次) + AES-256-GCM 加密保存于本机。</p>' +
          '<form id="update-repo-form" class="form-grid">' +
            '<div class="grid-2">' +
              '<div class="field-group"><label>GitHub 用户名</label><input id="set-owner" type="text" value="' + esc(cfg.owner) + '" required /></div>' +
              '<div class="field-group"><label>私有仓库名</label><input id="set-repo" type="text" value="' + esc(cfg.repo) + '" required /></div>' +
            '</div>' +
            '<div class="grid-2">' +
              '<div class="field-group"><label>分支</label><input id="set-branch" type="text" value="' + esc(cfg.branch || 'main') + '" required /></div>' +
              '<div class="field-group"><label>密文文件路径</label><input id="set-path" type="text" value="' + esc(cfg.filePath || 'vault.enc.json') + '" required /></div>' +
            '</div>' +
            '<div class="field-group"><label>更换 Fine-grained PAT（留空表示不修改）</label><input id="set-new-pat" type="password" placeholder="github_pat_..." /></div>' +
            '<div><button type="submit" class="btn btn-ghost">保存连接配置</button></div>' +
          '</form>' +
        '</section>' +

        '<section class="settings-card">' +
          '<h2>设置同步码（新手机 / 新电脑快速接入）</h2>' +
          '<p class="muted-text">将仓库配置与 Token 用你的主密码加密打包成口令与二维码。新设备扫码或粘贴后输入主密码即可接入，无需手抄 Token。</p>' +
          '<div class="row-gap">' +
            '<button id="btn-gen-device-code" class="btn btn-primary">生成设置同步码 / 二维码</button>' +
          '</div>' +
        '</section>' +

        '<section class="settings-card">' +
          '<h2>安全与主密码</h2>' +
          '<div class="grid-2">' +
            '<div class="field-group">' +
              '<label for="set-autolock">闲置自动锁定</label>' +
              '<select id="set-autolock">' +
                '<option value="5"' + (cfg.autoLockMinutes === 5 ? ' selected' : '') + '>5 分钟</option>' +
                '<option value="15"' + ((cfg.autoLockMinutes == null || cfg.autoLockMinutes === 15) ? ' selected' : '') + '>15 分钟</option>' +
                '<option value="30"' + (cfg.autoLockMinutes === 30 ? ' selected' : '') + '>30 分钟</option>' +
                '<option value="0"' + (cfg.autoLockMinutes === 0 ? ' selected' : '') + '>关闭（关闭网页时清空）</option>' +
              '</select>' +
            '</div>' +
            '<div class="field-group">' +
              '<label for="set-clipclear">敏感内容剪贴板自动清理</label>' +
              '<select id="set-clipclear">' +
                '<option value="15"' + (cfg.clipboardClearSeconds === 15 ? ' selected' : '') + '>15 秒</option>' +
                '<option value="30"' + ((cfg.clipboardClearSeconds == null || cfg.clipboardClearSeconds === 30) ? ' selected' : '') + '>30 秒</option>' +
                '<option value="60"' + (cfg.clipboardClearSeconds === 60 ? ' selected' : '') + '>60 秒</option>' +
                '<option value="0"' + (cfg.clipboardClearSeconds === 0 ? ' selected' : '') + '>不自动清理</option>' +
              '</select>' +
            '</div>' +
          '</div>' +
          '<div class="row-gap" style="margin-top:12px">' +
            '<button id="btn-change-master" class="btn btn-ghost">修改主密码</button>' +
            '<button id="btn-clear-local" class="btn btn-danger">清除本机缓存与配置</button>' +
          '</div>' +
        '</section>' +

        '<section class="settings-card">' +
          '<h2>备份与 Git 历史版本</h2>' +
          '<p class="muted-text">每次保存都会在你的私有库生成一条 Git Commit，误删可随时回滚；也可导出本地加密备份文件。</p>' +
          '<div class="row-gap">' +
            '<button id="btn-view-history" class="btn btn-ghost">查看 Git 历史版本并恢复</button>' +
            '<button id="btn-export-backup" class="btn btn-ghost">导出加密备份 (.json)</button>' +
            '<label class="btn btn-ghost file-btn">导入加密备份<input id="input-import-backup" type="file" accept=".json,application/json" hidden /></label>' +
          '</div>' +
        '</section>' +
      '</div>';

    $('update-repo-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const newOwner = $('set-owner').value.trim();
      const newRepo = $('set-repo').value.trim();
      const newBranch = $('set-branch').value.trim() || 'main';
      const newPath = $('set-path').value.trim() || 'vault.enc.json';
      const newPat = $('set-new-pat').value.trim();
      const activePat = newPat || state.pat;

      try {
        await githubMod.verifyRepoAccess({ owner: newOwner, repo: newRepo }, activePat);
        const encPat = newPat
          ? await cryptoMod.encryptPat(newPat, state.masterPassword)
          : state.config.encryptedPat;
        state.config = Object.assign({}, state.config, {
          owner: newOwner,
          repo: newRepo,
          branch: newBranch,
          filePath: newPath,
          encryptedPat: encPat
        });
        state.pat = activePat;
        storeMod.saveConfig(state.config);
        $('set-new-pat').value = '';
        toast('连接配置已验证并保存');
        renderSettingsTab();
      } catch (err) {
        toast('验证失败：' + (err.message || err), 'error');
      }
    });

    $('set-autolock').addEventListener('change', function (e) {
      state.config.autoLockMinutes = Number(e.target.value);
      storeMod.saveConfig(state.config);
      resetAutoLockTimer();
      toast('自动锁定设置已保存');
    });

    $('set-clipclear').addEventListener('change', function (e) {
      state.config.clipboardClearSeconds = Number(e.target.value);
      storeMod.saveConfig(state.config);
      toast('剪贴板清理设置已保存');
    });

    $('btn-gen-device-code').addEventListener('click', openDeviceCodeExportModal);
    $('btn-change-master').addEventListener('click', openChangeMasterModal);
    $('btn-view-history').addEventListener('click', openHistoryModal);

    $('btn-export-backup').addEventListener('click', async function () {
      const env = await cryptoMod.encryptVault(state.vault, state.masterPassword);
      const blob = new Blob([JSON.stringify(env, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'arkive-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      a.click();
      URL.revokeObjectURL(url);
      toast('已导出加密备份文件');
    });

    $('input-import-backup').addEventListener('change', async function (e) {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        const env = JSON.parse(await f.text());
        let pwd = state.masterPassword;
        let decrypted;
        try {
          decrypted = await cryptoMod.decryptVault(env, pwd);
        } catch (_e) {
          pwd = prompt('该备份文件使用了不同的主密码，请输入备份文件的主密码：');
          if (!pwd) return;
          decrypted = await cryptoMod.decryptVault(env, pwd);
        }
        await commitVaultChange(function (draft) {
          const merged = storeMod.mergeVaults(draft, decrypted);
          draft.totps = merged.totps;
          draft.bookmarks = merged.bookmarks;
          draft.notes = merged.notes;
        }, 'feat(arkive): merge imported backup');
        renderAll();
        toast('已解密并合并导入备份');
      } catch (err) {
        toast('备份导入失败：' + (err.message || '密码错误或文件损坏'), 'error');
      }
    });

    $('btn-clear-local').addEventListener('click', function () {
      if (!confirm('确认清除本机浏览器保存的加密配置与动态码缓存？GitHub 私有库里的密文数据不受影响。')) return;
      storeMod.clearAllLocalData();
      state.config = null;
      state.totpCache = [];
      state.bookmarksDoc = storeMod.createEmptyBookmarksDoc();
      state.bookmarksSha = null;
      state.syncMeta = { sha: null, lastSync: null };
      lockVault('已清除本机数据');
    });
  }

  function renderFirstTimeSetup(stage) {
    const showCamera = qrMod.canUseCameraScan();
    stage.innerHTML =
      '<div class="page-header">' +
        '<div>' +
          '<h1>初始化 Arkive</h1>' +
          '<p class="page-sub">首次在这台设备使用：连接你的 GitHub 私有库，或导入已有设备的设置同步码</p>' +
        '</div>' +
      '</div>' +
      '<div class="settings-stack">' +
        '<section class="settings-card">' +
          '<h2>方式一：连接 GitHub 私有库（首次配置）</h2>' +
          '<p class="muted-text">推荐使用仅授权单个私有库 <code>Contents: Read and write</code> 的 Fine-grained PAT。Token 会用你的主密码加密后保存在本机。</p>' +
          '<form id="init-setup-form" class="form-grid">' +
            '<div class="grid-2">' +
              '<div class="field-group"><label>GitHub 用户名</label><input id="init-owner" type="text" placeholder="例如 your-username" required /></div>' +
              '<div class="field-group"><label>私有仓库名</label><input id="init-repo" type="text" placeholder="例如 arkive-vault" required /></div>' +
            '</div>' +
            '<div class="grid-2">' +
              '<div class="field-group"><label>分支</label><input id="init-branch" type="text" value="main" required /></div>' +
              '<div class="field-group"><label>密文文件路径</label><input id="init-path" type="text" value="vault.enc.json" required /></div>' +
            '</div>' +
            '<div class="field-group"><label>GitHub Fine-grained PAT</label><input id="init-pat" type="password" placeholder="github_pat_..." required /></div>' +
            '<div class="grid-2">' +
              '<div class="field-group"><label>主密码（用于本地端到端加密）</label><input id="init-pwd" type="password" autocomplete="new-password" placeholder="请牢记，丢失无法找回" required /></div>' +
              '<div class="field-group"><label>确认主密码</label><input id="init-pwd2" type="password" autocomplete="new-password" placeholder="再次输入主密码" required /></div>' +
            '</div>' +
            '<div id="init-error" class="error-banner" hidden></div>' +
            '<div><button type="submit" id="init-submit" class="btn btn-primary">验证连接并初始化</button></div>' +
          '</form>' +
        '</section>' +

        '<section class="settings-card">' +
          '<h2>方式二：导入设置同步码（新手机 / 新电脑）</h2>' +
          '<p class="muted-text">在已配置的设备上生成 <code>ARKIVE1:...</code> 设置同步码或二维码，在此导入并输入主密码即可自动接管。</p>' +
          '<div class="import-methods">' +
            (showCamera ? '<button type="button" id="setup-scan-cam" class="btn btn-ghost">手机扫码</button>' : '') +
            '<label class="btn btn-ghost file-btn">上传设置同步码二维码图片<input id="setup-qr-file" type="file" accept="image/*" hidden /></label>' +
          '</div>' +
          '<div id="setup-camera-box" class="camera-box" hidden>' +
            '<video id="setup-qr-video" playsinline muted></video>' +
            '<canvas id="setup-qr-canvas" hidden></canvas>' +
            '<button type="button" id="setup-stop-cam" class="btn btn-ghost btn-sm">关闭摄像头</button>' +
          '</div>' +
          '<form id="import-device-form" class="form-grid">' +
            '<div class="field-group"><label>设置同步码（也可直接 Ctrl+V 粘贴二维码截图）</label><textarea id="imp-code" rows="2" placeholder="ARKIVE1:..." required></textarea></div>' +
            '<div class="field-group"><label>主密码</label><input id="imp-pwd" type="password" placeholder="输入你的主密码" required /></div>' +
            '<div id="imp-error" class="error-banner" hidden></div>' +
            '<div><button type="submit" id="imp-submit" class="btn btn-primary">解密导入并同步</button></div>' +
          '</form>' +
        '</section>' +
      '</div>';

    // Handle paste QR screenshot on first-time setup
    detachPasteHandler();
    state.pasteHandler = async function (e) {
      if (state.activeTab !== 'settings' || (state.config && state.config.encryptedPat)) return;
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.indexOf('image/') === 0) {
          e.preventDefault();
          const blob = items[i].getAsFile();
          if (!blob) return;
          try {
            const text = await qrMod.decodeFileOrBlob(blob);
            $('imp-code').value = text;
            toast('已识别设置同步码二维码');
          } catch (_err) {
            toast('未识别到设置同步码二维码', 'error');
          }
          return;
        }
      }
    };
    window.addEventListener('paste', state.pasteHandler);

    $('setup-qr-file').addEventListener('change', async function (e) {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try {
        $('imp-code').value = await qrMod.decodeFileOrBlob(f);
        toast('已识别设置同步码二维码');
      } catch (_err) {
        toast('未识别到清晰的二维码', 'error');
      }
    });

    if (showCamera) {
      const camBox = $('setup-camera-box');
      $('setup-scan-cam').addEventListener('click', async function () {
        camBox.hidden = false;
        try {
          const ctrl = await qrMod.startCameraScanner(
            $('setup-qr-video'),
            $('setup-qr-canvas'),
            function (text) {
              camBox.hidden = true;
              state.activeCameraStop = null;
              $('imp-code').value = text;
              toast('已扫码读取设置同步码');
            },
            function (err) {
              camBox.hidden = true;
              toast('摄像头打开失败：' + (err.message || ''), 'error');
            }
          );
          state.activeCameraStop = ctrl.stop;
        } catch (_e) {
          camBox.hidden = true;
        }
      });
      $('setup-stop-cam').addEventListener('click', function () {
        stopActiveCamera();
        camBox.hidden = true;
      });
    }

    $('init-setup-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const errEl = $('init-error');
      const btn = $('init-submit');
      errEl.hidden = true;

      const owner = $('init-owner').value.trim();
      const repo = $('init-repo').value.trim();
      const branch = $('init-branch').value.trim() || 'main';
      const filePath = $('init-path').value.trim() || 'vault.enc.json';
      const pat = $('init-pat').value.trim();
      const pwd = $('init-pwd').value;
      const pwd2 = $('init-pwd2').value;

      if (pwd.length < 6) {
        errEl.textContent = '为了保护你的账号密码，主密码长度建议至少 6 位';
        errEl.hidden = false;
        return;
      }
      if (pwd !== pwd2) {
        errEl.textContent = '两次输入的主密码不一致';
        errEl.hidden = false;
        return;
      }

      btn.disabled = true;
      btn.textContent = '验证仓库并加密配置…';
      try {
        await githubMod.verifyRepoAccess({ owner: owner, repo: repo }, pat);
        const encryptedPat = await cryptoMod.encryptPat(pat, pwd);
        const cfg = {
          owner: owner,
          repo: repo,
          branch: branch,
          filePath: filePath,
          encryptedPat: encryptedPat,
          autoLockMinutes: 15,
          clipboardClearSeconds: 30
        };
        state.config = cfg;
        state.masterPassword = pwd;
        state.pat = pat;
        await pullAndDecryptVault();
        storeMod.saveConfig(cfg);
        state.unlocked = true;
        resetAutoLockTimer();
        detachPasteHandler();
        toast('初始化成功，已连接私有库');
        state.activeTab = 'totp';
        renderAll();
      } catch (err) {
        state.config = null;
        state.masterPassword = null;
        state.pat = null;
        state.unlocked = false;
        let msg = err && err.message ? err.message : '初始化失败';
        if (msg === 'INVALID_PASSWORD_OR_CORRUPT') {
          msg = '私有库中已存在密文文件，但你输入的主密码无法解密它，请核对原有主密码';
        }
        errEl.textContent = msg;
        errEl.hidden = false;
        btn.disabled = false;
        btn.textContent = '验证连接并初始化';
      }
    });

    $('import-device-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const errEl = $('imp-error');
      const btn = $('imp-submit');
      errEl.hidden = true;

      const code = $('imp-code').value.trim();
      const pwd = $('imp-pwd').value;
      btn.disabled = true;
      btn.textContent = '解密并同步中…';

      try {
        const payload = await cryptoMod.decodeSetupCode(code, pwd);
        if (!payload || !payload.owner || !payload.repo || !payload.pat) {
          throw new Error('设置同步码内容不完整');
        }
        const encryptedPat = await cryptoMod.encryptPat(payload.pat, pwd);
        const cfg = {
          owner: payload.owner,
          repo: payload.repo,
          branch: payload.branch || 'main',
          filePath: payload.filePath || 'vault.enc.json',
          encryptedPat: encryptedPat,
          autoLockMinutes: 15,
          clipboardClearSeconds: 30
        };
        state.config = cfg;
        state.masterPassword = pwd;
        state.pat = payload.pat;
        await pullAndDecryptVault();
        storeMod.saveConfig(cfg);
        state.unlocked = true;
        resetAutoLockTimer();
        detachPasteHandler();
        toast('设备配置导入成功');
        state.activeTab = 'totp';
        renderAll();
      } catch (err) {
        state.config = null;
        state.masterPassword = null;
        state.pat = null;
        state.unlocked = false;
        let msg = err && err.message ? err.message : '导入失败';
        if (msg === 'INVALID_PASSWORD_OR_CORRUPT') msg = '主密码错误或设置同步码已损坏';
        if (msg === 'INVALID_SETUP_CODE') msg = '设置同步码格式无效（需以 ARKIVE1: 开头）';
        errEl.textContent = msg;
        errEl.hidden = false;
        btn.disabled = false;
        btn.textContent = '解密导入并同步';
      }
    });
  }

  async function openDeviceCodeExportModal() {
    const code = await cryptoMod.encodeSetupCode({
      owner: state.config.owner,
      repo: state.config.repo,
      branch: state.config.branch || 'main',
      filePath: state.config.filePath || 'vault.enc.json',
      pat: state.pat
    }, state.masterPassword);

    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>设置同步码</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<div class="modal-body center-col">' +
          '<p class="muted-text">已使用你的主密码 AES-256-GCM 加密。在新手机打开 Arkive → 设置 → 扫码或粘贴下方口令并输入主密码即可接入。</p>' +
          '<div id="dev-qr-box"></div>' +
          '<textarea id="dev-code-text" rows="3" readonly class="mono" style="width:100%">' + esc(code) + '</textarea>' +
          '<div class="modal-footer">' +
            '<button type="button" id="btn-copy-dev-code" class="btn btn-primary">复制设置同步码</button>' +
            '<button type="button" class="btn btn-ghost" data-close-modal>关闭</button>' +
          '</div>' +
        '</div>' +
      '</div>'
    );

    qrMod.renderQrToContainer(host.querySelector('#dev-qr-box'), code, { size: 240, ecLevel: 'L' });
    host.querySelector('#btn-copy-dev-code').addEventListener('click', function () {
      copyText(code, true);
    });
  }

  function openChangeMasterModal() {
    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>修改主密码</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<form id="chg-pwd-form" class="modal-body">' +
          '<p class="muted-text">修改后将用新主密码重新加密本地 Token 与 GitHub 私有库密文文件。其他已配置设备需重新导入设置同步码或重新输入新主密码。</p>' +
          '<div class="field-group"><label>当前主密码</label><input id="cp-old" type="password" required /></div>' +
          '<div class="field-group"><label>新主密码</label><input id="cp-new" type="password" required /></div>' +
          '<div class="field-group"><label>确认新主密码</label><input id="cp-new2" type="password" required /></div>' +
          '<div id="cp-err" class="error-banner" hidden></div>' +
          '<div class="modal-footer">' +
            '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
            '<button type="submit" id="cp-submit" class="btn btn-primary">确认修改</button>' +
          '</div>' +
        '</form>' +
      '</div>'
    );

    host.querySelector('#chg-pwd-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const errEl = host.querySelector('#cp-err');
      const btn = host.querySelector('#cp-submit');
      errEl.hidden = true;

      const oldP = host.querySelector('#cp-old').value;
      const newP = host.querySelector('#cp-new').value;
      const newP2 = host.querySelector('#cp-new2').value;
      if (oldP !== state.masterPassword) {
        errEl.textContent = '当前主密码不正确';
        errEl.hidden = false;
        return;
      }
      if (newP.length < 6) {
        errEl.textContent = '新主密码至少 6 位';
        errEl.hidden = false;
        return;
      }
      if (newP !== newP2) {
        errEl.textContent = '两次输入的新主密码不一致';
        errEl.hidden = false;
        return;
      }

      btn.disabled = true;
      btn.textContent = '重新加密上传中…';
      try {
        const newEncPat = await cryptoMod.encryptPat(state.pat, newP);
        await commitVaultChange(function () {}, 'security(arkive): rotate master password', newP);
        state.masterPassword = newP;
        state.config.encryptedPat = newEncPat;
        storeMod.saveConfig(state.config);
        closeAllModals();
        toast('主密码修改成功，云端与本地均已重新加密');
      } catch (err) {
        errEl.textContent = '修改失败：' + (err.message || err);
        errEl.hidden = false;
        btn.disabled = false;
        btn.textContent = '确认修改';
      }
    });
  }

  async function openHistoryModal() {
    const host = openModal(
      '<div class="modal-card">' +
        '<div class="modal-header">' +
          '<h2>Git 历史版本</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<div id="history-body" class="modal-body">' +
          '<p class="muted-text">正在读取私有库提交记录…</p>' +
        '</div>' +
      '</div>'
    );

    const body = host.querySelector('#history-body');
    try {
      const commits = await githubMod.listVaultCommits(state.config, state.pat, 20);
      if (commits.length === 0) {
        body.innerHTML = '<p class="muted-text">暂无历史提交记录。</p>';
        return;
      }
      let html = '<div class="history-list">';
      commits.forEach(function (c) {
        html +=
          '<div class="history-row">' +
            '<div>' +
              '<div><code>' + esc(c.shortSha) + '</code> · ' + esc(c.message) + '</div>' +
              '<div class="muted-text" style="font-size:12px">' + esc(formatTime(c.date)) + '</div>' +
            '</div>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-restore-commit="' + esc(c.sha) + '">恢复此版本</button>' +
          '</div>';
      });
      html += '</div>';
      body.innerHTML = html;

      body.querySelectorAll('[data-restore-commit]').forEach(function (btn) {
        btn.addEventListener('click', async function () {
          const sha = btn.getAttribute('data-restore-commit');
          if (!confirm('确认将当前保险库恢复为提交 ' + sha.slice(0, 7) + ' 的内容？恢复会生成一条新的同步记录。')) return;
          btn.disabled = true;
          btn.textContent = '恢复中…';
          try {
            const env = await githubMod.fetchVaultAtCommit(state.config, state.pat, sha);
            const decrypted = await cryptoMod.decryptVault(env, state.masterPassword);
            const norm = storeMod.normalizeVault(decrypted);
            await commitVaultChange(function (draft) {
              draft.totps = norm.totps;
              draft.bookmarks = norm.bookmarks;
              draft.notes = norm.notes;
            }, 'revert(arkive): restore vault from ' + sha.slice(0, 7));
            closeAllModals();
            renderAll();
            toast('已恢复到历史版本 ' + sha.slice(0, 7));
          } catch (err) {
            toast('恢复失败：' + (err.message || '可能当时使用了不同的主密码'), 'error');
            btn.disabled = false;
            btn.textContent = '恢复此版本';
          }
        });
      });
    } catch (err) {
      body.innerHTML = '<div class="error-banner">读取历史记录失败：' + esc(err.message || err) + '</div>';
    }
  }

  // --- Master Render ---
  function renderAll() {
    renderSidebar();
    if (state.activeTab === 'totp') {
      renderTotpTab();
    } else if (state.activeTab === 'bookmarks') {
      renderBookmarksTab();
    } else if (state.activeTab === 'notes') {
      renderNotesTab();
    } else if (state.activeTab === 'settings') {
      renderSettingsTab();
    }
  }

  // --- Bootstrap ---
  function init() {
    // Nav clicks
    document.querySelectorAll('[data-nav]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        switchTab(btn.getAttribute('data-nav'));
      });
    });

    // Unified Sidebar Sync & Lock buttons
    const sideSyncBtn = $('btn-sidebar-sync');
    if (sideSyncBtn) {
      sideSyncBtn.addEventListener('click', function () {
        if (state.syncing) return;
        closeMobileSidebar();
        requireUnlocked(async function () {
          try {
            await pullAndDecryptVault();
            renderAll();
            toast('已拉取云端最新数据');
          } catch (err) {
            toast('同步失败：' + (err.message || err), 'error');
          }
        });
      });
    }

    const sideLockBtn = $('btn-sidebar-lock');
    if (sideLockBtn) {
      sideLockBtn.addEventListener('click', function () {
        closeMobileSidebar();
        if (state.unlocked) {
          if (state.hasUnsavedDraft && !confirm('当前有未保存或上传失败的编辑内容，确认立即锁定并放弃？')) return;
          lockVault('已手动锁定');
        } else if (state.config && state.config.encryptedPat) {
          openUnlockModal();
        } else {
          switchTab('settings');
        }
      });
    }

    // Warn before leaving page if syncing or unsaved/failed draft exists
    window.addEventListener('beforeunload', function (e) {
      if (state.syncing || state.hasUnsavedDraft) {
        e.preventDefault();
        e.returnValue = '';
      }
    });

    // Mobile drawer controls
    const menuBtn = $('mobile-menu-btn');
    if (menuBtn) {
      menuBtn.addEventListener('click', function () {
        document.body.classList.toggle('sidebar-open');
      });
    }
    const drawerBackdrop = $('sidebar-backdrop');
    if (drawerBackdrop) {
      drawerBackdrop.addEventListener('click', closeMobileSidebar);
    }

    // Close modal on backdrop click or Escape
    const modalHost = $('modal-host');
    if (modalHost) {
      modalHost.addEventListener('click', function (e) {
        if (e.target === modalHost) closeAllModals();
      });
    }
    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeAllModals();
        closeMobileSidebar();
      }
    });

    // Reset auto-lock on user activity
    ['click', 'keydown', 'touchstart'].forEach(function (ev) {
      window.addEventListener(ev, function () {
        if (state.unlocked) resetAutoLockTimer();
      }, { passive: true });
    });

    // Register Service Worker for offline support & prompt update check
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      let swReloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', function () {
        if (swReloaded) return;
        swReloaded = true;
        window.location.reload();
      });
      navigator.serviceWorker.register('./sw.js').then(function (reg) {
        reg.update().catch(function () {});
      }).catch(function () {});
    }

    startTotpTicker();
    renderAll();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
