(function (root) {
  'use strict';

  const cryptoMod = root.Arkive.crypto;
  const totpMod = root.Arkive.totp;
  const githubMod = root.Arkive.github;
  const storeMod = root.Arkive.store;
  const qrMod = root.Arkive.qr;
  const markdownMod = root.Arkive.markdown;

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

      // Also sync shared bookmarks.json (compatible with desktop browser extension)
      const bmRes = await githubMod.fetchJsonFile(state.config, state.pat, 'bookmarks.json');
      if (bmRes.exists && bmRes.data) {
        state.bookmarksDoc = {
          format: 'arkive-bookmarks',
          version: 1,
          updatedAt: bmRes.data.updatedAt || '',
          updatedBy: bmRes.data.updatedBy || 'extension',
          bar: storeMod.canonicalizeBookmarkTree(bmRes.data.bar)
        };
        state.bookmarksSha = bmRes.sha;
        storeMod.saveBookmarksCache(state.bookmarksDoc);
        storeMod.saveBookmarksSha(state.bookmarksSha);
      } else {
        const legacy = (state.vault.bookmarks || []).filter(function (b) { return !b.deletedAt && b.url; });
        const bar = [];
        legacy.forEach(function (b) {
          storeMod.addBookmarkToTree(bar, { title: b.title, url: b.url, folder: b.folder || '书签栏' });
        });
        state.bookmarksDoc = {
          format: 'arkive-bookmarks',
          version: 1,
          updatedAt: new Date().toISOString(),
          updatedBy: 'web',
          bar: bar
        };
        state.bookmarksSha = null;
        storeMod.saveBookmarksCache(state.bookmarksDoc);
        if (bar.length > 0) {
          const putBm = await githubMod.putJsonFile(
            state.config,
            state.pat,
            'bookmarks.json',
            state.bookmarksDoc,
            null,
            'feat(arkive): initialize shared bookmarks.json'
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
    const draftDoc = JSON.parse(JSON.stringify(state.bookmarksDoc || storeMod.createEmptyBookmarksDoc()));
    if (!Array.isArray(draftDoc.bar)) draftDoc.bar = [];
    const result = mutatorFn(draftDoc.bar);
    if (result === false) return { changed: false };

    draftDoc.format = 'arkive-bookmarks';
    draftDoc.version = 1;
    draftDoc.updatedAt = new Date().toISOString();
    draftDoc.updatedBy = 'web';
    draftDoc.bar = storeMod.canonicalizeBookmarkTree(draftDoc.bar);

    updateSyncIndicator('正在上传书签…', true);
    try {
      const putRes = await githubMod.putJsonFile(
        state.config,
        state.pat,
        'bookmarks.json',
        draftDoc,
        state.bookmarksSha,
        commitMessage || 'chore(arkive): update bookmarks'
      );
      state.bookmarksDoc = draftDoc;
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

  // --- TAB 2: 书签 (Password-Free View, Shared bookmarks.json with Desktop Extension) ---
  function renderBookmarksTab() {
    const stage = $('main-stage');
    const bar = (state.bookmarksDoc && Array.isArray(state.bookmarksDoc.bar)) ? state.bookmarksDoc.bar : [];
    const all = storeMod.flattenBookmarkTree(bar);
    const folders = Array.from(new Set(all.map(function (b) { return b.folder || '书签栏'; })));

    if (state.filter.bookmarkFolder !== 'ALL' && folders.indexOf(state.filter.bookmarkFolder) === -1) {
      state.filter.bookmarkFolder = 'ALL';
    }

    const q = state.search.bookmarks.trim().toLowerCase();
    const list = all.filter(function (b) {
      if (state.filter.bookmarkFolder !== 'ALL' && (b.folder || '书签栏') !== state.filter.bookmarkFolder) return false;
      if (!q) return true;
      return (b.title || '').toLowerCase().includes(q) ||
        (b.url || '').toLowerCase().includes(q) ||
        (b.folder || '').toLowerCase().includes(q);
    });

    let folderPills = '<button class="pill' + (state.filter.bookmarkFolder === 'ALL' ? ' active' : '') + '" data-bm-folder="ALL">全部 (' + all.length + ')</button>';
    folders.forEach(function (f) {
      folderPills += '<button class="pill' + (state.filter.bookmarkFolder === f ? ' active' : '') + '" data-bm-folder="' + esc(f) + '">' + esc(f) + '</button>';
    });

    let html =
      '<div class="page-header">' +
        '<div>' +
          '<h1>书签</h1>' +
          '<p class="page-sub">免密浏览 · 与电脑端浏览器书签栏扩展共用 <code>bookmarks.json</code>' +
            (state.bookmarksDoc && state.bookmarksDoc.updatedAt ? ' · 更新于 ' + esc(formatTime(state.bookmarksDoc.updatedAt)) : '') +
          '</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button id="btn-bm-export-html" class="btn btn-ghost">导出 HTML</button>' +
          '<button id="btn-bm-import-trigger" class="btn btn-ghost">导入 HTML</button>' +
          '<input id="bm-import-html" type="file" accept=".html,.htm,text/html" hidden />' +
          '<button id="btn-bm-add" class="btn btn-primary">+ 新增书签</button>' +
        '</div>' +
      '</div>' +
      '<div class="toolbar">' +
        '<input id="bm-search" class="search-input" type="search" placeholder="搜索书签标题、网址或文件夹…" value="' + esc(state.search.bookmarks) + '" />' +
      '</div>' +
      (folders.length > 0 ? '<div class="pill-bar">' + folderPills + '</div>' : '');

    if (list.length === 0) {
      html +=
        '<div class="empty-state">' +
          '<div class="empty-title">' + (all.length === 0 ? '暂无书签' : '没有匹配的书签') + '</div>' +
          '<p class="muted-text">' +
            (all.length === 0
              ? '点左侧栏「同步」拉取电脑端扩展同步上来的书签栏，或手动新增 / 导入浏览器 HTML 书签。'
              : '换个关键词试试。') +
          '</p>' +
        '</div>';
    } else {
      html += '<div class="list-stack">';
      list.forEach(function (b) {
        let hostLabel = b.url;
        try { hostLabel = new URL(b.url).host; } catch (_e) {}
        html +=
          '<div class="item-card">' +
            '<div class="item-card-main">' +
              '<div class="item-title-row">' +
                '<a class="item-link" href="' + esc(b.url) + '" target="_blank" rel="noopener noreferrer">' + esc(b.title) + '</a>' +
                '<span class="tag-chip">' + esc(b.folder || '书签栏') + '</span>' +
              '</div>' +
              '<div class="item-url">' + esc(hostLabel) + ' · <span class="muted-text">' + esc(b.url) + '</span></div>' +
            '</div>' +
            '<div class="item-actions">' +
              '<button class="btn btn-ghost btn-sm" data-bm-copy="' + esc(b.url) + '">复制链接</button>' +
              '<button class="icon-btn" data-bm-edit-url="' + esc(b.url) + '" data-bm-edit-folder="' + esc(b.folder) + '" data-bm-edit-title="' + esc(b.title) + '" title="编辑">✎</button>' +
            '</div>' +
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

    stage.querySelectorAll('[data-bm-folder]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.filter.bookmarkFolder = btn.getAttribute('data-bm-folder');
        renderBookmarksTab();
      });
    });

    $('btn-bm-export-html').addEventListener('click', function () {
      if (all.length === 0) {
        toast('当前没有可导出的书签');
        return;
      }
      const htmlStr = storeMod.exportBookmarkTreeToNetscapeHtml(bar);
      const blob = new Blob([htmlStr], { type: 'text/html;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'arkive-bookmarks-' + new Date().toISOString().slice(0, 10) + '.html';
      a.click();
      URL.revokeObjectURL(url);
      toast('已导出浏览器通用 HTML 书签文件');
    });

    $('btn-bm-add').addEventListener('click', function () {
      requireUnlocked(function () { openBookmarkModal(null); });
    });

    $('btn-bm-import-trigger').addEventListener('click', function () {
      requireUnlocked(function () { $('bm-import-html').click(); });
    });

    $('bm-import-html').addEventListener('change', async function (e) {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      const text = await f.text();
      const parsed = storeMod.parseNetscapeBookmarksHtml(text);
      if (parsed.length === 0) {
        toast('未在 HTML 文件中解析到有效书签', 'error');
        return;
      }
      try {
        let addedCount = 0;
        const res = await commitBookmarksChange(function (draftBar) {
          parsed.forEach(function (p) {
            if (storeMod.addBookmarkToTree(draftBar, { title: p.title, url: p.url, folder: p.folder || '导入' })) {
              addedCount++;
            }
          });
          if (addedCount === 0) return false;
          return addedCount;
        }, 'feat(arkive): import bookmarks');
        if (!res.changed) {
          toast('文件中的所有书签均已存在');
          return;
        }
        renderBookmarksTab();
        toast('已上传并导入 ' + addedCount + ' 条书签');
      } catch (err) {
        toast(err.message || '导入失败', 'error');
      }
    });

    stage.querySelectorAll('[data-bm-copy]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        copyText(btn.getAttribute('data-bm-copy'), false);
      });
    });

    stage.querySelectorAll('[data-bm-edit-url]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const item = {
          title: btn.getAttribute('data-bm-edit-title'),
          url: btn.getAttribute('data-bm-edit-url'),
          folder: btn.getAttribute('data-bm-edit-folder')
        };
        requireUnlocked(function () { openBookmarkModal(item); });
      });
    });
  }

  function openBookmarkModal(existing) {
    const host = openModal(
      '<div class="modal-card modal-sm">' +
        '<div class="modal-header">' +
          '<h2>' + (existing ? '编辑书签' : '新增书签') + '</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<form id="bm-form" class="modal-body">' +
          '<div class="field-group"><label>标题</label><input id="bm-title" type="text" value="' + esc(existing ? existing.title : '') + '" placeholder="例如 我的项目后台" required /></div>' +
          '<div class="field-group"><label>网址 URL</label><input id="bm-url" type="url" value="' + esc(existing ? existing.url : '') + '" placeholder="https://..." required /></div>' +
          '<div class="field-group"><label>文件夹路径（支持多级，例如 开发 / 工具；填「书签栏」放根目录）</label><input id="bm-folder" type="text" value="' + esc(existing ? existing.folder : '书签栏') + '" placeholder="书签栏" /></div>' +
          '<div id="bm-err" class="error-banner" hidden></div>' +
          '<div class="modal-footer between">' +
            (existing ? '<button type="button" id="bm-delete" class="btn btn-danger">删除</button>' : '<span></span>') +
            '<div class="row-gap">' +
              '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
              '<button type="submit" id="bm-submit" class="btn btn-primary">保存</button>' +
            '</div>' +
          '</div>' +
        '</form>' +
      '</div>'
    );

    const errEl = host.querySelector('#bm-err');
    host.querySelectorAll('input').forEach(function (el) {
      el.addEventListener('input', function () { state.hasUnsavedDraft = true; });
    });

    if (existing) {
      host.querySelector('#bm-delete').addEventListener('click', async function () {
        if (!confirm('确认删除书签「' + existing.title + '」？')) return;
        const delBtn = host.querySelector('#bm-delete');
        errEl.hidden = true;
        delBtn.disabled = true;
        delBtn.textContent = '删除中…';
        try {
          await commitBookmarksChange(function (draftBar) {
            storeMod.removeBookmarkFromTree(draftBar, existing.url, existing.folder);
          }, 'chore(arkive): delete bookmark');
          closeAllModals();
          renderBookmarksTab();
          toast('已删除书签并同步');
        } catch (err) {
          errEl.textContent = err.message || '删除失败';
          errEl.hidden = false;
          delBtn.disabled = false;
          delBtn.textContent = '删除';
        }
      });
    }

    host.querySelector('#bm-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const saveBtn = host.querySelector('#bm-submit');
      errEl.hidden = true;
      saveBtn.disabled = true;
      saveBtn.textContent = '上传中…';
      const nextEntry = {
        title: host.querySelector('#bm-title').value.trim(),
        url: host.querySelector('#bm-url').value.trim(),
        folder: host.querySelector('#bm-folder').value.trim() || '书签栏'
      };
      try {
        await commitBookmarksChange(function (draftBar) {
          if (existing) {
            storeMod.updateBookmarkInTree(draftBar, existing.url, existing.folder, nextEntry);
          } else {
            storeMod.addBookmarkToTree(draftBar, nextEntry);
          }
        }, existing ? 'chore(arkive): update bookmark' : 'feat(arkive): add bookmark');
        closeAllModals();
        renderBookmarksTab();
        toast('书签已保存并同步');
      } catch (err) {
        state.hasUnsavedDraft = true;
        errEl.textContent = err.message || '保存失败';
        errEl.hidden = false;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    });
  }

  // --- TAB 3: 笔记 (Merged Accounts + Passwords + Private Notes + Custom Fields) ---
  function renderNotesTab() {
    const stage = $('main-stage');
    const all = (state.vault ? state.vault.notes : []).filter(function (n) { return !n.deletedAt; });
    const tagSet = new Set();
    all.forEach(function (n) {
      (n.tags || []).forEach(function (t) { tagSet.add(t); });
    });
    const tags = Array.from(tagSet).sort();

    if (state.filter.noteTag !== 'ALL' && tags.indexOf(state.filter.noteTag) === -1) {
      state.filter.noteTag = 'ALL';
    }

    const q = state.search.notes.trim().toLowerCase();
    const list = all.filter(function (n) {
      if (state.filter.noteTag !== 'ALL' && (n.tags || []).indexOf(state.filter.noteTag) === -1) return false;
      if (!q) return true;
      const inFields = (n.fields || []).some(function (f) {
        return (f.label || '').toLowerCase().includes(q) ||
          (!f.secret && (f.value || '').toLowerCase().includes(q));
      });
      return (n.title || '').toLowerCase().includes(q) ||
        (n.content || '').toLowerCase().includes(q) ||
        (n.tags || []).join(' ').toLowerCase().includes(q) ||
        inFields;
    }).sort(function (a, b) {
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

    let tagPills = '<button class="pill' + (state.filter.noteTag === 'ALL' ? ' active' : '') + '" data-note-tag="ALL">全部 (' + all.length + ')</button>';
    tags.forEach(function (t) {
      tagPills += '<button class="pill' + (state.filter.noteTag === t ? ' active' : '') + '" data-note-tag="' + esc(t) + '">#' + esc(t) + '</button>';
    });

    let html =
      '<div class="page-header">' +
        '<div>' +
          '<h1>笔记</h1>' +
          '<p class="page-sub">账号密码、服务器信息、项目链接与私密文案统一加密存储</p>' +
        '</div>' +
        '<div class="header-actions">' +
          '<button id="btn-note-add-account" class="btn btn-ghost">+ 账号密码</button>' +
          '<button id="btn-note-add" class="btn btn-primary">+ 新建笔记</button>' +
        '</div>' +
      '</div>' +
      '<div class="toolbar">' +
        '<input id="note-search" class="search-input" type="search" placeholder="搜索标题、标签、字段或正文…" value="' + esc(state.search.notes) + '" />' +
      '</div>' +
      (tags.length > 0 ? '<div class="pill-bar">' + tagPills + '</div>' : '');

    if (list.length === 0) {
      html +=
        '<div class="empty-state">' +
          '<div class="empty-title">' + (all.length === 0 ? '暂无笔记与账号记录' : '没有匹配的记录') + '</div>' +
          '<p class="muted-text">点击右上角「+ 账号密码」快速创建带强密码生成器的登录卡片，或点「+ 新建笔记」记录任意私密文案和自定义字段。</p>' +
        '</div>';
    } else {
      html += '<div class="notes-grid">';
      list.forEach(function (n) {
        let fieldsHtml = '';
        (n.fields || []).forEach(function (f) {
          const fk = n.id + ':' + f.id;
          const isRevealed = state.revealedFields.has(fk);
          const displayVal = f.secret && !isRevealed ? '••••••••••••' : (f.value || '');
          fieldsHtml +=
            '<div class="note-field-row">' +
              '<span class="note-field-label">' + esc(f.label || '字段') + '</span>' +
              '<span class="note-field-val' + (f.secret ? ' mono' : '') + '">' +
                (f.type === 'url' && f.value && !f.secret
                  ? '<a href="' + esc(f.value) + '" target="_blank" rel="noopener noreferrer">' + esc(f.value) + '</a>'
                  : esc(displayVal)) +
              '</span>' +
              '<div class="note-field-btns">' +
                (f.secret
                  ? '<button class="icon-btn" data-reveal-field="' + esc(fk) + '" title="' + (isRevealed ? '隐藏' : '显示') + '">' + (isRevealed ? '隐' : '显') + '</button>'
                  : '') +
                '<button class="icon-btn" data-copy-field="' + esc(n.id) + '" data-field-id="' + esc(f.id) + '" title="复制">复</button>' +
              '</div>' +
            '</div>';
        });

        html +=
          '<div class="note-card">' +
            '<div class="note-card-head">' +
              '<div class="item-title-row">' +
                '<span class="note-title">' + (n.pinned ? '<span class="pin-mark">★</span>' : '') + esc(n.title) + '</span>' +
                (n.tags || []).map(function (t) { return '<span class="tag-chip">#' + esc(t) + '</span>'; }).join('') +
              '</div>' +
              '<div class="row-gap">' +
                '<button class="icon-btn" data-note-pin="' + esc(n.id) + '" title="置顶">' + (n.pinned ? '★' : '☆') + '</button>' +
                '<button class="icon-btn" data-note-edit="' + esc(n.id) + '" title="编辑">✎</button>' +
              '</div>' +
            '</div>' +
            (fieldsHtml ? '<div class="note-fields-box">' + fieldsHtml + '</div>' : '') +
            (n.content
              ? '<div class="note-content-wrap">' +
                  '<div class="note-md">' + markdownMod.render(n.content) + '</div>' +
                  '<button class="btn btn-ghost btn-sm" data-copy-note="' + esc(n.id) + '">复制原文</button>' +
                '</div>'
              : '') +
            '<div class="note-foot muted-text">更新于 ' + esc(formatTime(n.updatedAt)) + '</div>' +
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

    stage.querySelectorAll('[data-note-tag]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.filter.noteTag = btn.getAttribute('data-note-tag');
        renderNotesTab();
      });
    });

    $('btn-note-add').addEventListener('click', function () { openNoteModal(null, 'blank'); });
    $('btn-note-add-account').addEventListener('click', function () { openNoteModal(null, 'account'); });

    stage.querySelectorAll('[data-reveal-field]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const fk = btn.getAttribute('data-reveal-field');
        if (state.revealedFields.has(fk)) state.revealedFields.delete(fk);
        else state.revealedFields.add(fk);
        renderNotesTab();
      });
    });

    stage.querySelectorAll('[data-copy-field]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const nid = btn.getAttribute('data-copy-field');
        const fid = btn.getAttribute('data-field-id');
        const n = all.find(function (x) { return x.id === nid; });
        const f = n && (n.fields || []).find(function (x) { return x.id === fid; });
        if (f) copyText(f.value, !!f.secret);
      });
    });

    stage.querySelectorAll('[data-copy-note]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const n = all.find(function (x) { return x.id === btn.getAttribute('data-copy-note'); });
        if (n) copyText(n.content, true);
      });
    });

    stage.querySelectorAll('.md-code-copy').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const pre = btn.nextElementSibling;
        if (pre) copyText(pre.textContent || '', false);
      });
    });

    stage.querySelectorAll('[data-note-pin]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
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

    stage.querySelectorAll('[data-note-edit]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        openNoteModal(btn.getAttribute('data-note-edit'), null);
      });
    });
  }

  function openNoteModal(id, template) {
    const existing = id ? state.vault.notes.find(function (x) { return x.id === id; }) : null;
    let fields = existing
      ? (existing.fields || []).map(function (f) { return Object.assign({}, f); })
      : [];
    let initialTags = existing ? (existing.tags || []).join(', ') : '';

    if (!existing && template === 'account') {
      fields = [
        { id: storeMod.uuid(), label: '账号', value: '', type: 'text', secret: false },
        { id: storeMod.uuid(), label: '密码', value: '', type: 'password', secret: true },
        { id: storeMod.uuid(), label: '网址', value: '', type: 'url', secret: false }
      ];
      initialTags = '账号';
    }

    const host = openModal(
      '<div class="modal-card">' +
        '<div class="modal-header">' +
          '<h2>' + (existing ? '编辑笔记' : '新建笔记') + '</h2>' +
          '<button class="icon-btn" data-close-modal>✕</button>' +
        '</div>' +
        '<form id="note-form" class="modal-body">' +
          (!existing
            ? '<div class="template-bar">' +
                '<span class="muted-text">快捷模板：</span>' +
                '<button type="button" class="btn btn-ghost btn-sm" data-tpl="account">+ 账号密码</button>' +
                '<button type="button" class="btn btn-ghost btn-sm" data-tpl="server">+ 服务器/SSH</button>' +
                '<button type="button" class="btn btn-ghost btn-sm" data-tpl="blank">清空字段</button>' +
              '</div>'
            : '') +
          '<div class="grid-2">' +
            '<div class="field-group"><label>标题</label><input id="nt-title" type="text" value="' + esc(existing ? existing.title : '') + '" placeholder="例如 阿里云主账号 / 项目部署文档" required /></div>' +
            '<div class="field-group"><label>标签（逗号分隔）</label><input id="nt-tags" type="text" value="' + esc(initialTags) + '" placeholder="账号, 服务器, 项目" /></div>' +
          '</div>' +
          '<div class="field-group">' +
            '<div class="label-row">' +
              '<label>结构化字段（账号、密码、链接、API Key 等）</label>' +
              '<div class="row-gap">' +
                '<button type="button" id="btn-add-text-field" class="btn btn-ghost btn-sm">+ 文本字段</button>' +
                '<button type="button" id="btn-add-pass-field" class="btn btn-ghost btn-sm">+ 密码字段</button>' +
              '</div>' +
            '</div>' +
            '<div id="nt-fields-editor" class="fields-editor"></div>' +
          '</div>' +
          '<div class="field-group">' +
            '<label>正文笔记（支持 Markdown 自动排版，Ctrl+S 快捷保存）</label>' +
            '<div class="md-toolbar">' +
              '<button type="button" class="md-tool-btn" data-md-act="h2" title="标题">H</button>' +
              '<button type="button" class="md-tool-btn" data-md-act="bold" title="加粗"><strong>B</strong></button>' +
              '<button type="button" class="md-tool-btn" data-md-act="code" title="代码块">&lt;/&gt;</button>' +
              '<button type="button" class="md-tool-btn" data-md-act="list" title="列表">• 列表</button>' +
              '<button type="button" class="md-tool-btn" data-md-act="task" title="待办">☐ 待办</button>' +
              '<button type="button" class="md-tool-btn" data-md-act="link" title="链接">🔗 链接</button>' +
              '<button type="button" class="md-tool-btn" id="btn-md-preview" style="margin-left:auto">预览</button>' +
            '</div>' +
            '<textarea id="nt-content" rows="7" placeholder="支持 # 标题、**加粗**、- 列表、```代码块``` 以及自动识别 https:// 链接…">' + esc(existing ? existing.content : '') + '</textarea>' +
            '<div id="nt-md-preview" class="note-md md-preview-pane" hidden></div>' +
          '</div>' +
          '<div id="nt-err" class="error-banner" hidden></div>' +
          '<div class="modal-footer between">' +
            (existing ? '<button type="button" id="nt-delete" class="btn btn-danger">删除</button>' : '<span></span>') +
            '<div class="row-gap">' +
              '<button type="button" class="btn btn-ghost" data-close-modal>取消</button>' +
              '<button type="submit" id="nt-submit" class="btn btn-primary">保存</button>' +
            '</div>' +
          '</div>' +
        '</form>' +
      '</div>'
    );

    const fieldsBox = host.querySelector('#nt-fields-editor');

    function syncFieldsFromDom() {
      const rows = fieldsBox.querySelectorAll('.field-edit-row');
      fields = Array.from(rows).map(function (row) {
        return {
          id: row.getAttribute('data-fid') || storeMod.uuid(),
          label: row.querySelector('.fe-label').value.trim(),
          type: row.querySelector('.fe-type').value,
          value: row.querySelector('.fe-val').value,
          secret: row.querySelector('.fe-secret').checked
        };
      });
    }

    function renderFieldsEditor() {
      if (fields.length === 0) {
        fieldsBox.innerHTML = '<div class="muted-text" style="font-size:12px;padding:6px 0">暂无字段，可按需添加账号、密码、网址等自定义字段。</div>';
        return;
      }
      let h = '';
      fields.forEach(function (f, idx) {
        h +=
          '<div class="field-edit-row" data-fid="' + esc(f.id) + '">' +
            '<input class="fe-label" type="text" value="' + esc(f.label) + '" placeholder="字段名" />' +
            '<select class="fe-type">' +
              '<option value="text"' + (f.type === 'text' ? ' selected' : '') + '>文本</option>' +
              '<option value="password"' + (f.type === 'password' ? ' selected' : '') + '>密码</option>' +
              '<option value="url"' + (f.type === 'url' ? ' selected' : '') + '>网址</option>' +
            '</select>' +
            '<input class="fe-val mono" type="text" value="' + esc(f.value) + '" placeholder="字段值" />' +
            '<label class="fe-secret-lbl" title="默认隐藏显示"><input class="fe-secret" type="checkbox"' + (f.secret ? ' checked' : '') + ' /> 隐藏</label>' +
            (f.type === 'password'
              ? '<button type="button" class="btn btn-ghost btn-sm fe-gen" data-idx="' + idx + '" title="生成强密码">生成</button>'
              : '') +
            '<button type="button" class="icon-btn fe-del" data-idx="' + idx + '" title="移除">✕</button>' +
          '</div>';
      });
      fieldsBox.innerHTML = h;

      fieldsBox.querySelectorAll('.fe-type').forEach(function (sel) {
        sel.addEventListener('change', function () {
          syncFieldsFromDom();
          const row = sel.closest('.field-edit-row');
          const fid = row.getAttribute('data-fid');
          const f = fields.find(function (x) { return x.id === fid; });
          if (f && f.type === 'password') f.secret = true;
          renderFieldsEditor();
        });
      });

      fieldsBox.querySelectorAll('.fe-gen').forEach(function (btn) {
        btn.addEventListener('click', function () {
          syncFieldsFromDom();
          const idx = Number(btn.getAttribute('data-idx'));
          if (fields[idx]) {
            fields[idx].value = storeMod.generatePassword({ length: 18, upper: true, lower: true, digits: true, symbols: true });
            renderFieldsEditor();
            toast('已生成 18 位强密码');
          }
        });
      });

      fieldsBox.querySelectorAll('.fe-del').forEach(function (btn) {
        btn.addEventListener('click', function () {
          syncFieldsFromDom();
          fields.splice(Number(btn.getAttribute('data-idx')), 1);
          renderFieldsEditor();
        });
      });
    }

    host.querySelectorAll('[data-tpl]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const tpl = btn.getAttribute('data-tpl');
        const tagsEl = host.querySelector('#nt-tags');
        if (tpl === 'account') {
          fields = [
            { id: storeMod.uuid(), label: '账号', value: '', type: 'text', secret: false },
            { id: storeMod.uuid(), label: '密码', value: '', type: 'password', secret: true },
            { id: storeMod.uuid(), label: '网址', value: '', type: 'url', secret: false }
          ];
          if (!tagsEl.value.trim()) tagsEl.value = '账号';
        } else if (tpl === 'server') {
          fields = [
            { id: storeMod.uuid(), label: '主机 IP', value: '', type: 'text', secret: false },
            { id: storeMod.uuid(), label: '端口', value: '22', type: 'text', secret: false },
            { id: storeMod.uuid(), label: '用户名', value: 'root', type: 'text', secret: false },
            { id: storeMod.uuid(), label: '密码 / 密钥', value: '', type: 'password', secret: true }
          ];
          if (!tagsEl.value.trim()) tagsEl.value = '服务器';
        } else {
          fields = [];
        }
        renderFieldsEditor();
      });
    });

    host.querySelector('#btn-add-text-field').addEventListener('click', function () {
      syncFieldsFromDom();
      fields.push({ id: storeMod.uuid(), label: '', value: '', type: 'text', secret: false });
      renderFieldsEditor();
    });

    host.querySelector('#btn-add-pass-field').addEventListener('click', function () {
      syncFieldsFromDom();
      fields.push({ id: storeMod.uuid(), label: '密码', value: '', type: 'password', secret: true });
      renderFieldsEditor();
    });

    const errEl = host.querySelector('#nt-err');
    const contentTa = host.querySelector('#nt-content');
    const previewPane = host.querySelector('#nt-md-preview');
    const previewBtn = host.querySelector('#btn-md-preview');

    host.querySelector('#note-form').addEventListener('input', function () {
      state.hasUnsavedDraft = true;
    });

    function insertMarkdown(act) {
      if (!previewPane.hidden) {
        previewPane.hidden = true;
        contentTa.hidden = false;
        previewBtn.classList.remove('active');
        previewBtn.textContent = '预览';
      }
      const start = contentTa.selectionStart;
      const end = contentTa.selectionEnd;
      const val = contentTa.value;
      const sel = val.slice(start, end);
      let insert = '';
      let cursorOffset = 0;

      if (act === 'h2') {
        insert = '## ' + (sel || '标题');
        cursorOffset = insert.length;
      } else if (act === 'bold') {
        insert = '**' + (sel || '加粗文字') + '**';
        cursorOffset = sel ? insert.length : 6;
      } else if (act === 'code') {
        insert = '```\n' + (sel || '命令或代码') + '\n```';
        cursorOffset = insert.length;
      } else if (act === 'list') {
        insert = '- ' + (sel || '列表项');
        cursorOffset = insert.length;
      } else if (act === 'task') {
        insert = '- [ ] ' + (sel || '待办事项');
        cursorOffset = insert.length;
      } else if (act === 'link') {
        insert = '[' + (sel || '链接名称') + '](https://)';
        cursorOffset = insert.length - 1;
      }
      contentTa.value = val.slice(0, start) + insert + val.slice(end);
      contentTa.focus();
      contentTa.setSelectionRange(start + cursorOffset, start + cursorOffset);
      state.hasUnsavedDraft = true;
    }

    host.querySelectorAll('[data-md-act]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        insertMarkdown(btn.getAttribute('data-md-act'));
      });
    });

    previewBtn.addEventListener('click', function () {
      const showing = !previewPane.hidden;
      if (showing) {
        previewPane.hidden = true;
        contentTa.hidden = false;
        previewBtn.classList.remove('active');
        previewBtn.textContent = '预览';
      } else {
        previewPane.innerHTML = markdownMod.render(contentTa.value) || '<span class="muted-text">暂无正文内容</span>';
        previewPane.hidden = false;
        contentTa.hidden = true;
        previewBtn.classList.add('active');
        previewBtn.textContent = '编辑';
      }
    });

    contentTa.addEventListener('keydown', function (e) {
      if (e.key === 'Tab') {
        e.preventDefault();
        const s = contentTa.selectionStart;
        const end = contentTa.selectionEnd;
        contentTa.value = contentTa.value.slice(0, s) + '  ' + contentTa.value.slice(end);
        contentTa.setSelectionRange(s + 2, s + 2);
        state.hasUnsavedDraft = true;
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        host.querySelector('#note-form').requestSubmit();
      }
    });

    if (existing) {
      host.querySelector('#nt-delete').addEventListener('click', async function () {
        if (!confirm('确认删除笔记「' + existing.title + '」？')) return;
        const delBtn = host.querySelector('#nt-delete');
        errEl.hidden = true;
        delBtn.disabled = true;
        delBtn.textContent = '删除中…';
        try {
          await commitVaultChange(function (draft) {
            const target = draft.notes.find(function (x) { return x.id === id; });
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
    }

    host.querySelector('#note-form').addEventListener('submit', async function (e) {
      e.preventDefault();
      const saveBtn = host.querySelector('#nt-submit');
      errEl.hidden = true;
      syncFieldsFromDom();
      const now = new Date().toISOString();
      const cleanFields = fields.filter(function (f) { return f.label || f.value; });
      const tags = host.querySelector('#nt-tags').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
      const data = {
        title: host.querySelector('#nt-title').value.trim(),
        tags: tags,
        fields: cleanFields,
        content: contentTa.value
      };
      saveBtn.disabled = true;
      saveBtn.textContent = '上传中…';
      try {
        await commitVaultChange(function (draft) {
          if (existing) {
            const target = draft.notes.find(function (x) { return x.id === id; });
            if (!target) return false;
            Object.assign(target, data, { updatedAt: now });
          } else {
            draft.notes.push(Object.assign({
              id: storeMod.uuid(),
              pinned: false,
              createdAt: now,
              updatedAt: now,
              deletedAt: null
            }, data));
          }
        }, existing ? 'chore(arkive): update note' : 'feat(arkive): add note');
        closeAllModals();
        renderNotesTab();
        toast('笔记已保存并同步');
      } catch (err) {
        state.hasUnsavedDraft = true;
        errEl.textContent = err.message || '保存失败';
        errEl.hidden = false;
        saveBtn.disabled = false;
        saveBtn.textContent = '保存';
      }
    });

    renderFieldsEditor();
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
