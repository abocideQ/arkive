/* global chrome */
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

  $('status-action').textContent = (meta && meta.lastAction) || '未同步';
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
    $('f-owner').value = cfg.owner || '';
    $('f-repo').value = cfg.repo || '';
    $('f-branch').value = cfg.branch || 'main';
    $('f-pat').value = cfg.pat || '';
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

  $('cfg-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cfg = {
      owner: $('f-owner').value.trim(),
      repo: $('f-repo').value.trim(),
      branch: $('f-branch').value.trim() || 'main',
      pat: $('f-pat').value.trim(),
      autoSyncOnStartup: $('f-startup').checked,
      autoSyncOnChange: $('f-onchange').checked
    };
    await send({ type: 'SAVE_CONFIG', cfg });
    $('status-action').textContent = '配置已保存';
    $('status-err').hidden = true;
  });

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
