(function (root) {
  'use strict';

  const cryptoObj = root.crypto || (typeof globalThis !== 'undefined' ? globalThis.crypto : null);

  const KEYS = {
    CONFIG: 'arkive_v1_config',
    TOTP_CACHE: 'arkive_v1_totp_cache',
    BOOKMARKS_CACHE: 'arkive_v1_bookmarks_cache',
    BOOKMARKS_SHA: 'arkive_v1_bookmarks_sha',
    LAST_SHA: 'arkive_v1_last_sha',
    LAST_SYNC: 'arkive_v1_last_sync'
  };

  function uuid() {
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
      return cryptoObj.randomUUID();
    }
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function createEmptyVault() {
    return {
      schemaVersion: 1,
      totps: [],
      bookmarks: [],
      notes: []
    };
  }

  function normalizeVault(raw) {
    const v = raw && typeof raw === 'object' ? raw : {};
    return {
      schemaVersion: 1,
      totps: Array.isArray(v.totps) ? v.totps : [],
      bookmarks: Array.isArray(v.bookmarks) ? v.bookmarks : [],
      notes: Array.isArray(v.notes) ? v.notes : []
    };
  }

  function parseTimestamp(iso) {
    if (!iso) return 0;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : 0;
  }

  function mergeCollection(localList, remoteList) {
    const map = new Map();
    const all = [localList || [], remoteList || []];
    for (let s = 0; s < all.length; s++) {
      const list = all[s];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || !item.id) continue;
        const existing = map.get(item.id);
        if (!existing) {
          map.set(item.id, item);
        } else {
          const tNew = Math.max(parseTimestamp(item.updatedAt), parseTimestamp(item.deletedAt));
          const tOld = Math.max(parseTimestamp(existing.updatedAt), parseTimestamp(existing.deletedAt));
          if (tNew > tOld) {
            map.set(item.id, item);
          } else if (tNew === tOld && item.deletedAt && !existing.deletedAt) {
            map.set(item.id, item);
          }
        }
      }
    }
    return Array.from(map.values());
  }

  function mergeVaults(localVault, remoteVault) {
    const l = normalizeVault(localVault);
    const r = normalizeVault(remoteVault);
    return {
      schemaVersion: 1,
      totps: mergeCollection(l.totps, r.totps),
      bookmarks: mergeCollection(l.bookmarks, r.bookmarks),
      notes: mergeCollection(l.notes, r.notes)
    };
  }

  function dedupeTotps(existingList, incomingList) {
    const activeKeys = new Set();
    (existingList || []).forEach(function (item) {
      if (item && !item.deletedAt && item.secret) {
        const key = [
          String(item.secret).toUpperCase().replace(/[\s\-=]+/g, ''),
          String(item.issuer || '').trim().toLowerCase(),
          String(item.account || '').trim().toLowerCase()
        ].join('|');
        activeKeys.add(key);
      }
    });

    const added = [];
    let skipped = 0;
    const now = new Date().toISOString();

    (incomingList || []).forEach(function (inc) {
      const normSecret = String(inc.secret || '').toUpperCase().replace(/[\s\-=]+/g, '');
      if (!normSecret) return;
      const key = [
        normSecret,
        String(inc.issuer || '').trim().toLowerCase(),
        String(inc.account || '').trim().toLowerCase()
      ].join('|');
      if (activeKeys.has(key)) {
        skipped++;
        return;
      }
      activeKeys.add(key);
      added.push({
        id: uuid(),
        issuer: String(inc.issuer || '未命名').trim(),
        account: String(inc.account || '').trim(),
        secret: normSecret,
        algorithm: inc.algorithm || 'SHA1',
        digits: Number(inc.digits) === 8 ? 8 : 6,
        period: Math.max(1, Number(inc.period) || 30),
        pinned: false,
        tags: Array.isArray(inc.tags) ? inc.tags : [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null
      });
    });

    return { added: added, skipped: skipped };
  }

  function randomInt(maxExclusive) {
    if (maxExclusive <= 0) return 0;
    const limit = Math.floor(0x100000000 / maxExclusive) * maxExclusive;
    const buf = new Uint32Array(1);
    let val;
    do {
      cryptoObj.getRandomValues(buf);
      val = buf[0];
    } while (val >= limit);
    return val % maxExclusive;
  }

  function generatePassword(options) {
    const opts = options || {};
    const length = Math.max(6, Math.min(128, Number(opts.length) || 16));
    const useUpper = opts.upper !== false;
    const useLower = opts.lower !== false;
    const useDigits = opts.digits !== false;
    const useSymbols = opts.symbols !== false;

    const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const LOWER = 'abcdefghijkmnopqrstuvwxyz';
    const DIGITS = '23456789';
    const SYMBOLS = '!@#$%^&*-_=+?';

    const pools = [];
    if (useUpper) pools.push(UPPER);
    if (useLower) pools.push(LOWER);
    if (useDigits) pools.push(DIGITS);
    if (useSymbols) pools.push(SYMBOLS);
    if (pools.length === 0) pools.push(LOWER, DIGITS);

    const allChars = pools.join('');
    const chars = [];
    // Guarantee at least one character from each enabled pool
    for (let i = 0; i < pools.length && chars.length < length; i++) {
      const p = pools[i];
      chars.push(p[randomInt(p.length)]);
    }
    while (chars.length < length) {
      chars.push(allChars[randomInt(allChars.length)]);
    }
    // Fisher-Yates shuffle
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      const tmp = chars[i];
      chars[i] = chars[j];
      chars[j] = tmp;
    }
    return chars.join('');
  }

  function decodeHtmlEntities(str) {
    return String(str || '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x27;/g, "'");
  }

  function isRootBarFolderName(name) {
    const lower = String(name || '').trim().toLowerCase();
    return lower === '书签栏' || lower === '收藏夹栏' || lower === 'bookmarks bar' || lower === 'favorites bar' || lower === 'bookmarks toolbar';
  }

  function parseNetscapeBookmarksToTree(htmlString) {
    const src = String(htmlString || '');
    const tokenRegex = /<H3\b([^>]*)>([\s\S]*?)<\/H3>|<(\/?DL)\b[^>]*>|<A\b([^>]*)>([\s\S]*?)<\/A>/gi;
    const rootList = [];
    const stack = [{ list: rootList, isBarRoot: false }];
    let pendingFolder = null;
    let match;

    while ((match = tokenRegex.exec(src)) !== null) {
      if (match[1] !== undefined) {
        const attrs = match[1];
        const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, '').trim()) || '文件夹';
        const isPersonalToolbar = /PERSONAL_TOOLBAR_FOLDER\s*=\s*"?true"?/i.test(attrs);
        pendingFolder = {
          title: title,
          children: [],
          isBarRoot: isPersonalToolbar || (stack.length <= 2 && isRootBarFolderName(title))
        };
      } else if (match[3]) {
        const dlTag = match[3].toUpperCase();
        if (dlTag === 'DL') {
          if (pendingFolder) {
            const parent = stack[stack.length - 1];
            const folderNode = { title: pendingFolder.title, children: pendingFolder.children };
            if (pendingFolder.isBarRoot) {
              folderNode._isBarRoot = true;
            }
            parent.list.push(folderNode);
            stack.push({ list: folderNode.children, isBarRoot: pendingFolder.isBarRoot });
            pendingFolder = null;
          } else {
            // Outer wrapper <DL>
            stack.push({ list: stack[stack.length - 1].list, isBarRoot: false, synthetic: true });
          }
        } else if (dlTag === '/DL') {
          if (stack.length > 1) stack.pop();
          pendingFolder = null;
        }
      } else if (match[4] !== undefined) {
        const attrs = match[4];
        const titleRaw = match[5];
        const hrefMatch = attrs.match(/HREF\s*=\s*"([^"]+)"|HREF\s*=\s*'([^']+)'/i);
        const url = hrefMatch ? decodeHtmlEntities((hrefMatch[1] || hrefMatch[2] || '').trim()) : '';
        if (!url || !/^https?:\/\//i.test(url)) continue;
        const title = decodeHtmlEntities(titleRaw.replace(/<[^>]+>/g, '').trim());
        stack[stack.length - 1].list.push({ title: title, url: url });
      }
    }

    // Unwrap browser's root "书签栏 / Bookmarks bar" wrapper so its children sit at bar root
    const out = [];
    for (let i = 0; i < rootList.length; i++) {
      const node = rootList[i];
      if (node && node._isBarRoot && Array.isArray(node.children)) {
        for (let j = 0; j < node.children.length; j++) {
          out.push(node.children[j]);
        }
      } else if (node) {
        if (node._isBarRoot !== undefined) delete node._isBarRoot;
        out.push(node);
      }
    }
    return canonicalizeBookmarkTree(out);
  }

  function mergeBookmarkTrees(targetNodes, incomingNodes) {
    let addedCount = 0;
    const incoming = Array.isArray(incomingNodes) ? incomingNodes : [];
    for (let i = 0; i < incoming.length; i++) {
      const inc = incoming[i];
      if (!inc) continue;
      if (typeof inc.url === 'string' && inc.url.trim()) {
        const exists = targetNodes.find(function (n) { return n.url === inc.url; });
        if (!exists) {
          targetNodes.push({ title: inc.title == null ? '' : String(inc.title).trim(), url: inc.url.trim() });
          addedCount++;
        }
      } else if (Array.isArray(inc.children)) {
        let folder = targetNodes.find(function (n) { return Array.isArray(n.children) && n.title === inc.title; });
        if (!folder) {
          folder = { title: inc.title || '文件夹', children: [] };
          targetNodes.push(folder);
        }
        addedCount += mergeBookmarkTrees(folder.children, inc.children);
      }
    }
    return addedCount;
  }

  function parseNetscapeBookmarksHtml(htmlString) {
    const tree = parseNetscapeBookmarksToTree(htmlString);
    return flattenBookmarkTree(tree).map(function (item) {
      return {
        title: item.title || item.url,
        url: item.url,
        folder: item.folder,
        description: '',
        tags: []
      };
    });
  }

  // --- Safe localStorage wrappers ---
  function getStorage() {
    try {
      if (typeof localStorage !== 'undefined') return localStorage;
    } catch (_e) {
      // ignore
    }
    return null;
  }

  function loadConfig() {
    const st = getStorage();
    if (!st) return null;
    try {
      const raw = st.getItem(KEYS.CONFIG);
      return raw ? JSON.parse(raw) : null;
    } catch (_e) {
      return null;
    }
  }

  function saveConfig(cfg) {
    const st = getStorage();
    if (!st) return;
    st.setItem(KEYS.CONFIG, JSON.stringify(cfg));
  }

  function loadTotpCache() {
    const st = getStorage();
    if (!st) return [];
    try {
      const raw = st.getItem(KEYS.TOTP_CACHE);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch (_e) {
      return [];
    }
  }

  function saveTotpCache(totpList) {
    const st = getStorage();
    if (!st) return;
    const active = (totpList || [])
      .filter(function (t) { return t && !t.deletedAt && t.secret; })
      .map(function (t) {
        return {
          id: t.id,
          issuer: t.issuer || '未命名',
          account: t.account || '',
          secret: t.secret,
          algorithm: t.algorithm || 'SHA1',
          digits: Number(t.digits) === 8 ? 8 : 6,
          period: Math.max(1, Number(t.period) || 30),
          pinned: !!t.pinned,
          updatedAt: t.updatedAt || ''
        };
      });
    st.setItem(KEYS.TOTP_CACHE, JSON.stringify(active));
  }

  function createEmptyBookmarksDoc() {
    return {
      format: 'arkive-bookmarks',
      version: 2,
      updatedAt: '',
      snapshots: []
    };
  }

  function countTreeBookmarks(nodes) {
    let bookmarks = 0;
    let folders = 0;
    const arr = Array.isArray(nodes) ? nodes : [];
    for (let i = 0; i < arr.length; i++) {
      const n = arr[i];
      if (!n || typeof n !== 'object') continue;
      if (typeof n.url === 'string' && n.url.trim()) {
        bookmarks++;
      } else if (Array.isArray(n.children)) {
        folders++;
        const sub = countTreeBookmarks(n.children);
        bookmarks += sub.bookmarks;
        folders += sub.folders;
      }
    }
    return { bookmarks: bookmarks, folders: folders };
  }

  function filterBookmarkTree(nodes, query) {
    const q = String(query || '').trim().toLowerCase();
    const arr = Array.isArray(nodes) ? nodes : [];
    if (!q) return arr;
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const n = arr[i];
      if (!n || typeof n !== 'object') continue;
      if (typeof n.url === 'string' && n.url.trim()) {
        if ((n.title || '').toLowerCase().includes(q) || n.url.toLowerCase().includes(q)) {
          out.push(n);
        }
      } else if (Array.isArray(n.children)) {
        const titleMatch = (n.title || '').toLowerCase().includes(q);
        const filteredChildren = titleMatch ? n.children : filterBookmarkTree(n.children, q);
        if (filteredChildren.length > 0) {
          out.push({ title: n.title, children: filteredChildren });
        }
      }
    }
    return out;
  }

  function normalizeBookmarksDoc(raw) {
    if (!raw || typeof raw !== 'object') return createEmptyBookmarksDoc();
    let snapshots = [];
    if (Array.isArray(raw.snapshots)) {
      snapshots = raw.snapshots
        .filter(function (s) { return s && typeof s === 'object'; })
        .map(function (s) {
          const tree = canonicalizeBookmarkTree(s.tree);
          const counts = countTreeBookmarks(tree);
          return {
            id: s.id || uuid(),
            createdAt: s.createdAt || raw.updatedAt || '',
            browser: String(s.browser || '浏览器书签').trim(),
            label: String(s.label || '').trim(),
            totalCount: counts.bookmarks,
            folderCount: counts.folders,
            tree: tree
          };
        });
    } else if (Array.isArray(raw.bar)) {
      // Seamless v1 -> v2 migration
      const tree = canonicalizeBookmarkTree(raw.bar);
      const counts = countTreeBookmarks(tree);
      if (counts.bookmarks > 0 || counts.folders > 0) {
        snapshots.push({
          id: 'legacy-bar',
          createdAt: raw.updatedAt || '',
          browser: '历史导入书签',
          label: '',
          totalCount: counts.bookmarks,
          folderCount: counts.folders,
          tree: tree
        });
      }
    }
    return {
      format: 'arkive-bookmarks',
      version: 2,
      updatedAt: raw.updatedAt || '',
      snapshots: snapshots
    };
  }

  function canonicalizeBookmarkTree(nodes) {
    if (!Array.isArray(nodes)) return [];
    const out = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n || typeof n !== 'object') continue;
      if (typeof n.url === 'string' && n.url.trim()) {
        out.push({
          title: n.title == null ? '' : String(n.title).trim(),
          url: n.url.trim()
        });
      } else if (Array.isArray(n.children)) {
        out.push({
          title: String(n.title || '文件夹').trim(),
          children: canonicalizeBookmarkTree(n.children)
        });
      }
    }
    return out;
  }

  function flattenBookmarkTree(nodes, prefix) {
    const list = [];
    const curPrefix = prefix || '';
    const arr = Array.isArray(nodes) ? nodes : [];
    for (let i = 0; i < arr.length; i++) {
      const n = arr[i];
      if (!n || typeof n !== 'object') continue;
      if (typeof n.url === 'string' && n.url.trim()) {
        const folder = curPrefix || '书签栏';
        list.push({
          id: folder + '||' + n.url.trim() + '||' + i,
          title: n.title == null ? '' : String(n.title).trim(),
          url: n.url.trim(),
          folder: folder
        });
      } else if (Array.isArray(n.children)) {
        const nextPrefix = curPrefix ? curPrefix + ' / ' + String(n.title || '文件夹').trim() : String(n.title || '文件夹').trim();
        const sub = flattenBookmarkTree(n.children, nextPrefix);
        for (let j = 0; j < sub.length; j++) list.push(sub[j]);
      }
    }
    return list;
  }

  function ensureFolderPath(barNodes, folderPath) {
    const clean = String(folderPath || '').trim();
    if (!clean || clean === '书签栏' || clean === '默认') {
      return barNodes;
    }
    const parts = clean.split('/').map(function (s) { return s.trim(); }).filter(Boolean);
    let current = barNodes;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      let folder = current.find(function (n) { return Array.isArray(n.children) && n.title === name; });
      if (!folder) {
        folder = { title: name, children: [] };
        current.push(folder);
      }
      current = folder.children;
    }
    return current;
  }

  function addBookmarkToTree(barNodes, entry) {
    const target = ensureFolderPath(barNodes, entry.folder);
    const url = String(entry.url || '').trim();
    const title = String(entry.title || url).trim();
    const exists = target.find(function (n) { return n.url === url; });
    if (exists) {
      exists.title = title;
      return false;
    }
    target.push({ title: title, url: url });
    return true;
  }

  function removeBookmarkFromTree(barNodes, url, folderPath) {
    const clean = String(folderPath || '').trim();
    if (!clean || clean === '书签栏' || clean === '默认') {
      const idx = barNodes.findIndex(function (n) { return n.url === url; });
      if (idx !== -1) {
        barNodes.splice(idx, 1);
        return true;
      }
      return false;
    }
    const parts = clean.split('/').map(function (s) { return s.trim(); }).filter(Boolean);
    let current = barNodes;
    for (let i = 0; i < parts.length; i++) {
      const folder = current.find(function (n) { return Array.isArray(n.children) && n.title === parts[i]; });
      if (!folder) return false;
      current = folder.children;
    }
    const idx = current.findIndex(function (n) { return n.url === url; });
    if (idx !== -1) {
      current.splice(idx, 1);
      return true;
    }
    return false;
  }

  function updateBookmarkInTree(barNodes, oldUrl, oldFolder, nextEntry) {
    removeBookmarkFromTree(barNodes, oldUrl, oldFolder);
    addBookmarkToTree(barNodes, nextEntry);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function exportBookmarkTreeToNetscapeHtml(barNodes) {
    function renderNodes(nodes, indent) {
      let out = '';
      (nodes || []).forEach(function (n) {
        if (n.url) {
          out += indent + '<DT><A HREF="' + escapeHtml(n.url) + '">' + escapeHtml(n.title || n.url) + '</A>\n';
        } else if (Array.isArray(n.children)) {
          out += indent + '<DT><H3>' + escapeHtml(n.title || '文件夹') + '</H3>\n';
          out += indent + '<DL><p>\n';
          out += renderNodes(n.children, indent + '  ');
          out += indent + '</DL><p>\n';
        }
      });
      return out;
    }
    return '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n' +
      '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n' +
      '<TITLE>Arkive Bookmarks</TITLE>\n' +
      '<H1>Bookmarks</H1>\n' +
      '<DL><p>\n' +
      renderNodes(barNodes, '  ') +
      '</DL><p>\n';
  }

  function loadBookmarksCache() {
    const st = getStorage();
    if (!st) return createEmptyBookmarksDoc();
    try {
      const raw = st.getItem(KEYS.BOOKMARKS_CACHE);
      if (!raw) return createEmptyBookmarksDoc();
      return normalizeBookmarksDoc(JSON.parse(raw));
    } catch (_e) {
      return createEmptyBookmarksDoc();
    }
  }

  function saveBookmarksCache(doc) {
    const st = getStorage();
    if (!st) return;
    const clean = normalizeBookmarksDoc(doc);
    if (!clean.updatedAt) clean.updatedAt = new Date().toISOString();
    st.setItem(KEYS.BOOKMARKS_CACHE, JSON.stringify(clean));
  }

  function getBookmarksSha() {
    const st = getStorage();
    return st ? (st.getItem(KEYS.BOOKMARKS_SHA) || null) : null;
  }

  function saveBookmarksSha(sha) {
    const st = getStorage();
    if (st && sha) st.setItem(KEYS.BOOKMARKS_SHA, sha);
  }

  function getLastSyncMeta() {
    const st = getStorage();
    if (!st) return { sha: null, lastSync: null };
    return {
      sha: st.getItem(KEYS.LAST_SHA) || null,
      lastSync: st.getItem(KEYS.LAST_SYNC) || null
    };
  }

  function saveLastSyncMeta(sha, isoTime) {
    const st = getStorage();
    if (!st) return;
    if (sha) st.setItem(KEYS.LAST_SHA, sha);
    st.setItem(KEYS.LAST_SYNC, isoTime || new Date().toISOString());
  }

  function clearAllLocalData() {
    const st = getStorage();
    if (!st) return;
    Object.keys(KEYS).forEach(function (k) {
      st.removeItem(KEYS[k]);
    });
  }

  const api = {
    KEYS: KEYS,
    uuid: uuid,
    createEmptyVault: createEmptyVault,
    createEmptyBookmarksDoc: createEmptyBookmarksDoc,
    countTreeBookmarks: countTreeBookmarks,
    filterBookmarkTree: filterBookmarkTree,
    normalizeBookmarksDoc: normalizeBookmarksDoc,
    normalizeVault: normalizeVault,
    mergeVaults: mergeVaults,
    dedupeTotps: dedupeTotps,
    generatePassword: generatePassword,
    parseNetscapeBookmarksHtml: parseNetscapeBookmarksHtml,
    parseNetscapeBookmarksToTree: parseNetscapeBookmarksToTree,
    mergeBookmarkTrees: mergeBookmarkTrees,
    canonicalizeBookmarkTree: canonicalizeBookmarkTree,
    flattenBookmarkTree: flattenBookmarkTree,
    addBookmarkToTree: addBookmarkToTree,
    updateBookmarkInTree: updateBookmarkInTree,
    removeBookmarkFromTree: removeBookmarkFromTree,
    exportBookmarkTreeToNetscapeHtml: exportBookmarkTreeToNetscapeHtml,
    loadConfig: loadConfig,
    saveConfig: saveConfig,
    loadTotpCache: loadTotpCache,
    saveTotpCache: saveTotpCache,
    loadBookmarksCache: loadBookmarksCache,
    saveBookmarksCache: saveBookmarksCache,
    getBookmarksSha: getBookmarksSha,
    saveBookmarksSha: saveBookmarksSha,
    getLastSyncMeta: getLastSyncMeta,
    saveLastSyncMeta: saveLastSyncMeta,
    clearAllLocalData: clearAllLocalData
  };

  root.Arkive = root.Arkive || {};
  root.Arkive.store = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
