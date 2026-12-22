/* global chrome, ArkiveExt */
'use strict';

function $(id) { return document.getElementById(id); }

function fmt(iso) {
  if (!iso) return '从未';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => resolve(res || { ok: false, error: '无响应' }));
  });
}

async function refreshUI() {
  const res = await send({ type: 'GET_STATE' });
  if (!res.ok) return;
  const { cfg, meta, backup } = res.state;
  const isConfigured = !!(cfg && cfg.owner && cfg.repo && cfg.pat);

  $('repo-badge').textContent = isConfigured
    ? ('已绑定 ' + cfg.owner + '/' + cfg.repo)
    : '未配置 · 请粘贴同步码';

  $('status-action').textContent = (meta && meta.lastAction) || (isConfigured ? '已就绪' : '未配置');
  $('status-time').textContent = '上次同步：' + fmt(meta && meta.lastSyncAt);
  const errEl = $('status-err');
  if (meta && meta.lastError) {
    errEl.textContent = meta.lastError;
    errEl.hidden = false;
  } else {
    errEl.hidden = true;
  }

  $('btn-undo').hidden = !(backup && Array.isArray(backup.bar));

  if (cfg) {
    $('f-startup').checked = cfg.autoSyncOnStartup !== false;
    $('f-onchange').checked = cfg.autoSyncOnChange !== false;
  }
}

async function runAction(btnId, msgType, busyText) {
  const btn = $(btnId);
  const oldText = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyText;
  const res = await send({ type: msgType });
  btn.disabled = false;
  btn.textContent = oldText;
  await refreshUI();
  if (!res.ok && res.error) {
    $('status-err').textContent = res.error;
    $('status-err').hidden = false;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  refreshUI();

  const impCode = $('imp-code');
  const impErr = $('imp-err');

  function showImpErr(msg) {
    impErr.textContent = msg || '';
    impErr.hidden = !msg;
  }

  async function bindSyncCode() {
    showImpErr('');
    const code = impCode.value.trim();
    if (!code) {
      showImpErr('请先粘贴网页端生成的 ARKIVEBM:... 同步码');
      impCode.focus();
      return;
    }
    try {
      const payload = ArkiveExt.decodeBookmarkSetupCode(code);
      const cfg = {
        owner: payload.owner,
        repo: payload.repo,
        branch: payload.branch || 'main',
        pat: payload.pat,
        autoSyncOnStartup: $('f-startup').checked,
        autoSyncOnChange: $('f-onchange').checked
      };
      await send({ type: 'SAVE_CONFIG', cfg });
      impCode.value = '';
      await refreshUI();
      $('status-action').textContent = '已绑定 ' + cfg.owner + '/' + cfg.repo + '，可直接同步书签栏';
      $('status-err').hidden = true;
    } catch (_err) {
      showImpErr('同步码格式无效，请复制网页端「扩展免密同步码（ARKIVEBM:...）」');
    }
  }

  $('btn-bind').addEventListener('click', bindSyncCode);
  impCode.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      bindSyncCode();
    }
  });

  const savePrefs = () => {
    send({
      type: 'UPDATE_PREFS',
      autoSyncOnStartup: $('f-startup').checked,
      autoSyncOnChange: $('f-onchange').checked
    });
  };
  $('f-startup').addEventListener('change', savePrefs);
  $('f-onchange').addEventListener('change', savePrefs);

  $('btn-sync').addEventListener('click', () => runAction('btn-sync', 'SYNC_NOW', '同步中…'));
  $('btn-pull').addEventListener('click', () => {
    if (!confirm('确认用云端书签栏覆盖当前浏览器书签栏？（覆盖前会自动留一份撤销备份）')) return;
    runAction('btn-pull', 'FORCE_PULL', '拉取覆盖中…');
  });
  $('btn-push').addEventListener('click', () => {
    if (!confirm('确认用当前浏览器书签栏覆盖云端 bookmarks.json？')) return;
    runAction('btn-push', 'FORCE_PUSH', '上传中…');
  });
  $('btn-undo').addEventListener('click', () => runAction('btn-undo', 'UNDO_OVERWRITE', '恢复中…'));
});
