(function (root) {
  'use strict';

  const API_BASE = 'https://api.github.com';
  const FILE_PATH = 'bookmarks.json';
  const SETUP_PREFIX = 'ARKIVE1:';
  const BOOKMARK_SETUP_PREFIX = 'ARKIVEBM:';
  const DEFAULT_ITERATIONS = 600000;

  function utf8ToBytes(str) {
    return new TextEncoder().encode(String(str));
  }

  function bytesToUtf8(bytes) {
    return new TextDecoder().decode(bytes);
  }

  function bytesToBase64(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (typeof Buffer !== 'undefined' && typeof btoa === 'undefined') {
      return Buffer.from(arr).toString('base64');
    }
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < arr.length; i += chunk) {
      bin += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const cleaned = String(b64 || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
    const normalized = cleaned + pad;
    if (typeof Buffer !== 'undefined' && typeof atob === 'undefined') {
      return new Uint8Array(Buffer.from(normalized, 'base64'));
    }
    const bin = atob(normalized);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function decodeBookmarkSetupCode(code) {
    const trimmed = String(code || '').trim();
    if (!trimmed.startsWith(BOOKMARK_SETUP_PREFIX)) {
      throw new Error('INVALID_SETUP_CODE');
    }
    let payload;
    try {
      payload = JSON.parse(bytesToUtf8(base64ToBytes(trimmed.slice(BOOKMARK_SETUP_PREFIX.length))));
    } catch (_err) {
      throw new Error('INVALID_SETUP_CODE');
    }
    if (!payload || !payload.owner || !payload.repo || !payload.pat) {
      throw new Error('INVALID_SETUP_CODE');
    }
    return {
      owner: String(payload.owner).trim(),
      repo: String(payload.repo).trim(),
      branch: String(payload.branch || 'main').trim(),
      pat: String(payload.pat).trim()
    };
  }

  async function decodeSetupCode(code, password) {
    const trimmed = String(code || '').trim();
    if (!trimmed.startsWith(SETUP_PREFIX)) {
      throw new Error('INVALID_SETUP_CODE');
    }
    if (typeof password !== 'string' || !password) {
      throw new Error('EMPTY_PASSWORD');
    }
    let compact;
    try {
      compact = JSON.parse(bytesToUtf8(base64ToBytes(trimmed.slice(SETUP_PREFIX.length))));
    } catch (_err) {
      throw new Error('INVALID_SETUP_CODE');
    }
    if (!compact || !compact.s || !compact.n || !compact.c) {
      throw new Error('INVALID_SETUP_CODE');
    }
    const subtle = (root.crypto || globalThis.crypto).subtle;
    const baseKey = await subtle.importKey(
      'raw',
      utf8ToBytes(password),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    const aesKey = await subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: base64ToBytes(compact.s),
        iterations: Number(compact.i) || DEFAULT_ITERATIONS,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    try {
      const plainBuf = await subtle.decrypt(
        { name: 'AES-GCM', iv: base64ToBytes(compact.n) },
        aesKey,
        base64ToBytes(compact.c)
      );
      return JSON.parse(bytesToUtf8(new Uint8Array(plainBuf)));
    } catch (_err) {
      throw new Error('INVALID_PASSWORD_OR_CORRUPT');
    }
  }

  function extractBarNodes(bookmarkBarNode) {
    function walk(children) {
      if (!Array.isArray(children)) return [];
      const out = [];
      for (let i = 0; i < children.length; i++) {
        const node = children[i];
        if (!node) continue;
        if (typeof node.url === 'string' && node.url.trim()) {
          out.push({
            title: node.title == null ? '' : String(node.title).trim(),
            url: node.url.trim()
          });
        } else if (Array.isArray(node.children)) {
          out.push({
            title: String(node.title || '文件夹').trim(),
            children: walk(node.children)
          });
        }
      }
      return out;
    }
    return walk(bookmarkBarNode && bookmarkBarNode.children ? bookmarkBarNode.children : []);
  }

  function canonicalizeBar(nodes) {
    return extractBarNodes({ children: Array.isArray(nodes) ? nodes : [] });
  }

  function treesEqual(barA, barB) {
    return JSON.stringify(canonicalizeBar(barA)) === JSON.stringify(canonicalizeBar(barB));
  }

  function parseTs(iso) {
    const t = iso ? Date.parse(iso) : 0;
    return Number.isFinite(t) ? t : 0;
  }

  function decideStartupAction(params) {
    const p = params || {};
    if (!p.remoteExists) {
      return 'PUSH_INIT';
    }
    if (treesEqual(p.localBar, p.remoteBar)) {
      return 'NOOP';
    }
    const localTs = parseTs(p.localUpdatedAt);
    const remoteTs = parseTs(p.remoteUpdatedAt);

    if (p.remoteSha && p.remoteSha !== p.localSha) {
      if (!p.localDirty || remoteTs >= localTs) {
        return 'PULL_OVERWRITE';
      }
      return 'PUSH_LOCAL';
    }
    if (p.localDirty) {
      return 'PUSH_LOCAL';
    }
    if (remoteTs > localTs) {
      return 'PULL_OVERWRITE';
    }
    return 'NOOP';
  }

  function buildHeaders(pat, extra) {
    const h = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Authorization': 'Bearer ' + String(pat || '').trim()
    };
    if (extra) {
      Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    }
    return h;
  }

  function repoSlug(cfg) {
    const owner = encodeURIComponent(String(cfg.owner || '').trim());
    const repo = encodeURIComponent(String(cfg.repo || '').trim());
    if (!owner || !repo) throw new Error('请先配置 GitHub 用户名与私有仓库名');
    return owner + '/' + repo;
  }

  async function githubFetchBookmarks(cfg) {
    const branch = encodeURIComponent(String(cfg.branch || 'main').trim());
    const url = API_BASE + '/repos/' + repoSlug(cfg) + '/contents/' + FILE_PATH + '?ref=' + branch + '&_ts=' + Date.now();
    const res = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(cfg.pat),
      cache: 'no-store'
    });
    if (res.status === 404) {
      return { exists: false, sha: null, doc: null };
    }
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try {
        const j = await res.json();
        if (j && j.message) msg += ': ' + j.message;
      } catch (_e) {}
      throw new Error(msg);
    }
    const payload = await res.json();
    const jsonStr = bytesToUtf8(base64ToBytes(payload.content || ''));
    const doc = JSON.parse(jsonStr);
    return {
      exists: true,
      sha: payload.sha,
      doc: {
        format: 'arkive-bookmarks',
        version: 1,
        updatedAt: doc.updatedAt || '',
        updatedBy: doc.updatedBy || 'remote',
        bar: canonicalizeBar(doc.bar)
      }
    };
  }

  async function githubPutBookmarks(cfg, barNodes, sha, message) {
    const url = API_BASE + '/repos/' + repoSlug(cfg) + '/contents/' + FILE_PATH;
    const doc = {
      format: 'arkive-bookmarks',
      version: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: 'extension',
      bar: canonicalizeBar(barNodes)
    };
    const contentB64 = bytesToBase64(utf8ToBytes(JSON.stringify(doc, null, 2)));
    const body = {
      message: message || 'chore(arkive): auto-sync browser bookmark bar',
      content: contentB64,
      branch: String(cfg.branch || 'main').trim()
    };
    if (sha) body.sha = sha;

    const res = await fetch(url, {
      method: 'PUT',
      headers: buildHeaders(cfg.pat, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      cache: 'no-store'
    });
    if (res.status === 409 || res.status === 422) {
      const err = new Error('CONFLICT');
      err.code = 'CONFLICT';
      throw err;
    }
    if (!res.ok) {
      let msg = 'HTTP ' + res.status;
      try {
        const j = await res.json();
        if (j && j.message) msg += ': ' + j.message;
      } catch (_e) {}
      throw new Error(msg);
    }
    const data = await res.json();
    return {
      sha: data && data.content ? data.content.sha : null,
      doc: doc
    };
  }

  const api = {
    FILE_PATH: FILE_PATH,
    BOOKMARK_SETUP_PREFIX: BOOKMARK_SETUP_PREFIX,
    decodeBookmarkSetupCode: decodeBookmarkSetupCode,
    decodeSetupCode: decodeSetupCode,
    extractBarNodes: extractBarNodes,
    canonicalizeBar: canonicalizeBar,
    treesEqual: treesEqual,
    decideStartupAction: decideStartupAction,
    githubFetchBookmarks: githubFetchBookmarks,
    githubPutBookmarks: githubPutBookmarks
  };

  root.ArkiveExt = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
