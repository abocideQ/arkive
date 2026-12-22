(function (root) {
  'use strict';

  const API_BASE = 'https://api.github.com';

  class ConflictError extends Error {
    constructor(message) {
      super(message || 'REMOTE_CONFLICT');
      this.name = 'ConflictError';
      this.code = 'CONFLICT';
    }
  }

  function getCrypto() {
    if (root.Arkive && root.Arkive.crypto) return root.Arkive.crypto;
    if (typeof require === 'function') return require('./crypto.js');
    throw new Error('CRYPTO_MODULE_MISSING');
  }

  function buildHeaders(pat, extra) {
    const headers = {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Authorization': 'Bearer ' + String(pat || '').trim()
    };
    if (extra) {
      Object.keys(extra).forEach(function (k) { headers[k] = extra[k]; });
    }
    return headers;
  }

  function encodePath(filePath) {
    return String(filePath || 'vault.enc.json')
      .replace(/^\/+/, '')
      .split('/')
      .map(encodeURIComponent)
      .join('/');
  }

  function repoPath(cfg) {
    const owner = encodeURIComponent(String(cfg.owner || '').trim());
    const repo = encodeURIComponent(String(cfg.repo || '').trim());
    if (!owner || !repo) {
      throw new Error('INVALID_REPO_CONFIG');
    }
    return owner + '/' + repo;
  }

  async function parseErrorResponse(res) {
    let detail = '';
    try {
      const j = await res.json();
      detail = j && j.message ? j.message : '';
    } catch (_e) {
      // ignore
    }
    if (res.status === 401) {
      const err = new Error('GITHUB_AUTH_FAILED: Token 无效或已过期');
      err.status = 401;
      return err;
    }
    if (res.status === 403) {
      const err = new Error('GITHUB_FORBIDDEN: Token 权限不足或触发限流' + (detail ? ' (' + detail + ')' : ''));
      err.status = 403;
      return err;
    }
    if (res.status === 404) {
      const err = new Error('GITHUB_NOT_FOUND: 仓库或文件不存在' + (detail ? ' (' + detail + ')' : ''));
      err.status = 404;
      return err;
    }
    const err = new Error('GITHUB_API_ERROR (' + res.status + ')' + (detail ? ': ' + detail : ''));
    err.status = res.status;
    return err;
  }

  async function verifyRepoAccess(cfg, pat) {
    const url = API_BASE + '/repos/' + repoPath(cfg);
    const res = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(pat),
      cache: 'no-store'
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const data = await res.json();
    return {
      fullName: data.full_name,
      isPrivate: !!data.private,
      defaultBranch: data.default_branch || 'main',
      permissions: data.permissions || null
    };
  }

  async function fetchJsonFile(cfg, pat, filePath) {
    const branch = encodeURIComponent(String(cfg.branch || 'main').trim());
    const pathPart = encodePath(filePath || 'vault.enc.json');
    const url = API_BASE + '/repos/' + repoPath(cfg) + '/contents/' + pathPart + '?ref=' + branch + '&_ts=' + Date.now();
    const res = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(pat),
      cache: 'no-store'
    });
    if (res.status === 404) {
      return { exists: false, sha: null, data: null };
    }
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const payload = await res.json();
    const cryptoMod = getCrypto();
    const rawContent = String(payload.content || '').replace(/\s+/g, '');
    const jsonText = cryptoMod.bytesToUtf8(cryptoMod.base64ToBytes(rawContent));
    return {
      exists: true,
      sha: payload.sha,
      data: JSON.parse(jsonText)
    };
  }

  async function putJsonFile(cfg, pat, filePath, jsonObj, sha, message) {
    const pathPart = encodePath(filePath || 'vault.enc.json');
    const url = API_BASE + '/repos/' + repoPath(cfg) + '/contents/' + pathPart;
    const cryptoMod = getCrypto();
    const contentText = JSON.stringify(jsonObj, null, 2);
    const contentB64 = cryptoMod.bytesToBase64(cryptoMod.utf8ToBytes(contentText));

    const body = {
      message: message || 'chore(arkive): sync data',
      content: contentB64,
      branch: String(cfg.branch || 'main').trim()
    };
    if (sha) {
      body.sha = sha;
    }

    const res = await fetch(url, {
      method: 'PUT',
      headers: buildHeaders(pat, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      cache: 'no-store'
    });

    if (res.status === 409) {
      throw new ConflictError('远端数据已更新，正在自动合并');
    }
    if (res.status === 422) {
      let msg = '';
      try {
        const j = await res.json();
        msg = j && j.message ? j.message : '';
      } catch (_e) {
        // ignore
      }
      if (/sha/i.test(msg)) {
        throw new ConflictError('远端文件 SHA 不一致，正在自动合并');
      }
      const err = new Error('GITHUB_VALIDATION_ERROR: ' + msg);
      err.status = 422;
      throw err;
    }
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const data = await res.json();
    return {
      sha: data && data.content ? data.content.sha : null,
      commitSha: data && data.commit ? data.commit.sha : null
    };
  }

  async function fetchVaultFile(cfg, pat) {
    const res = await fetchJsonFile(cfg, pat, cfg.filePath || 'vault.enc.json');
    return {
      exists: res.exists,
      sha: res.sha,
      envelope: res.data
    };
  }

  async function putVaultFile(cfg, pat, envelope, sha, message) {
    return putJsonFile(
      cfg,
      pat,
      cfg.filePath || 'vault.enc.json',
      envelope,
      sha,
      message || 'chore(arkive): sync encrypted vault'
    );
  }

  async function listVaultCommits(cfg, pat, limit) {
    const perPage = Math.max(1, Math.min(50, Number(limit) || 20));
    const branch = encodeURIComponent(String(cfg.branch || 'main').trim());
    const filePath = encodeURIComponent(String(cfg.filePath || 'vault.enc.json').replace(/^\/+/, ''));
    const url = API_BASE + '/repos/' + repoPath(cfg) + '/commits?path=' + filePath + '&sha=' + branch + '&per_page=' + perPage;
    const res = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(pat),
      cache: 'no-store'
    });
    if (res.status === 404) {
      return [];
    }
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const list = await res.json();
    return (Array.isArray(list) ? list : []).map(function (item) {
      return {
        sha: item.sha,
        shortSha: String(item.sha || '').slice(0, 7),
        message: item.commit ? item.commit.message : '',
        date: item.commit && item.commit.author ? item.commit.author.date : ''
      };
    });
  }

  async function fetchVaultAtCommit(cfg, pat, commitSha) {
    const pathPart = encodePath(cfg.filePath || 'vault.enc.json');
    const url = API_BASE + '/repos/' + repoPath(cfg) + '/contents/' + pathPart + '?ref=' + encodeURIComponent(commitSha);
    const res = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(pat),
      cache: 'no-store'
    });
    if (!res.ok) {
      throw await parseErrorResponse(res);
    }
    const data = await res.json();
    const cryptoMod = getCrypto();
    const rawContent = String(data.content || '').replace(/\s+/g, '');
    const jsonText = cryptoMod.bytesToUtf8(cryptoMod.base64ToBytes(rawContent));
    return JSON.parse(jsonText);
  }

  const api = {
    ConflictError: ConflictError,
    verifyRepoAccess: verifyRepoAccess,
    fetchJsonFile: fetchJsonFile,
    putJsonFile: putJsonFile,
    fetchVaultFile: fetchVaultFile,
    putVaultFile: putVaultFile,
    listVaultCommits: listVaultCommits,
    fetchVaultAtCommit: fetchVaultAtCommit
  };

  root.Arkive = root.Arkive || {};
  root.Arkive.github = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
