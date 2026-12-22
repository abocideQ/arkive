/* global chrome, jsQR, ArkiveExt */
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

function runJsQrOnCanvas(canvas, ctx) {
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const res = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'attemptBoth' });
  return res && res.data ? res.data : null;
}

function decodeImageBlobToQr(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      const tryDraw = (sx, sy, sw, sh, maxSide, threshold) => {
        const scale = Math.min(1, maxSide / Math.max(sw, sh));
        canvas.width = Math.max(1, Math.round(sw * scale));
        canvas.height = Math.max(1, Math.round(sh * scale));
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        if (threshold) {
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const d = data.data;
          for (let i = 0; i < d.length; i += 4) {
            const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
            const v = lum > 140 ? 255 : 0;
            d[i] = d[i + 1] = d[i + 2] = v;
            d[i + 3] = 255;
          }
          ctx.putImageData(data, 0, 0);
        }
        return runJsQrOnCanvas(canvas, ctx);
      };

      const found =
        tryDraw(0, 0, w, h, 1200, false) ||
        (Math.max(w, h) > 1200 && Math.max(w, h) <= 3000 ? tryDraw(0, 0, w, h, 3000, false) : null) ||
        tryDraw(0, 0, w, h, 1000, true) ||
        tryDraw(Math.round(w * 0.125), Math.round(h * 0.125), Math.round(w * 0.75), Math.round(h * 0.75), 1000, false);

      if (found) resolve(found);
      else reject(new Error('未在图片中识别到清晰的二维码'));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('图片加载失败'));
    };
    img.src = url;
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

  const impErr = $('imp-err');
  function showImpErr(msg) {
    impErr.textContent = msg || '';
    impErr.hidden = !msg;
  }

  async function handleQrBlob(blob) {
    showImpErr('');
    try {
      const text = await decodeImageBlobToQr(blob);
      $('imp-code').value = text;
      $('status-action').textContent = '已识别设置同步码二维码，请输入主密码';
      $('imp-pwd').focus();
    } catch (err) {
      showImpErr(err.message || '二维码识别失败');
    }
  }

  $('imp-qr-file').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) handleQrBlob(f);
  });

  window.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type && items[i].type.indexOf('image/') === 0) {
        e.preventDefault();
        const blob = items[i].getAsFile();
        if (blob) handleQrBlob(blob);
        return;
      }
    }
  });

  $('btn-imp-apply').addEventListener('click', async () => {
    showImpErr('');
    const code = $('imp-code').value.trim();
    const pwd = $('imp-pwd').value;
    if (!code) {
      showImpErr('请先粘贴设置同步码或二维码截图');
      return;
    }
    if (!pwd) {
      showImpErr('请输入主密码以解密设置同步码');
      $('imp-pwd').focus();
      return;
    }
    const btn = $('btn-imp-apply');
    btn.disabled = true;
    btn.textContent = '解密中…';
    try {
      const payload = await ArkiveExt.decodeSetupCode(code, pwd);
      if (!payload || !payload.owner || !payload.repo || !payload.pat) {
        throw new Error('设置同步码内容不完整');
      }
      const cfg = {
        owner: payload.owner,
        repo: payload.repo,
        branch: payload.branch || 'main',
        pat: payload.pat,
        autoSyncOnStartup: $('f-startup').checked,
        autoSyncOnChange: $('f-onchange').checked
      };
      await send({ type: 'SAVE_CONFIG', cfg });
      $('imp-code').value = '';
      $('imp-pwd').value = '';
      await refreshUI();
      $('status-action').textContent = '已通过设置同步码自动配置完成';
      $('status-err').hidden = true;
    } catch (err) {
      let msg = err && err.message ? err.message : '解密失败';
      if (msg === 'INVALID_PASSWORD_OR_CORRUPT') msg = '主密码错误或设置同步码已损坏';
      if (msg === 'INVALID_SETUP_CODE') msg = '格式无效（需以 ARKIVE1: 开头）';
      showImpErr(msg);
    } finally {
      btn.disabled = false;
      btn.textContent = '解密填入';
    }
  });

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
