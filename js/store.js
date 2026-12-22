(function (root) {
  'use strict';

  const cryptoObj = root.crypto || (typeof globalThis !== 'undefined' ? globalThis.crypto : null);

  const KEYS = {
    CONFIG: 'arkive_v1_config',
    TOTP_CACHE: 'arkive_v1_totp_cache',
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

  function parseNetscapeBookmarksHtml(htmlString) {
    const src = String(htmlString || '');
    const results = [];
    const seenUrls = new Set();

    // Tokenize <H3 ...>Folder</H3>, <DL>, </DL>, <A HREF="...">Title</A>
    const tokenRegex = /<(H3)[^>]*>([\s\S]*?)<\/H3>|<(\/?DL)\b[^>]*>|<A\b([^>]*)>([\s\S]*?)<\/A>/gi;
    const folderStack = [];
    let pendingFolder = null;
    let match;

    while ((match = tokenRegex.exec(src)) !== null) {
      if (match[1]) {
        const folderName = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, '').trim());
        pendingFolder = folderName || null;
      } else if (match[3]) {
        const dlTag = match[3].toUpperCase();
        if (dlTag === 'DL') {
          folderStack.push(pendingFolder || '');
          pendingFolder = null;
        } else if (dlTag === '/DL') {
          if (folderStack.length > 0) folderStack.pop();
        }
      } else if (match[4] !== undefined) {
        const attrs = match[4];
        const titleRaw = match[5];
        const hrefMatch = attrs.match(/HREF\s*=\s*"([^"]+)"|HREF\s*=\s*'([^']+)'/i);
        const url = hrefMatch ? decodeHtmlEntities((hrefMatch[1] || hrefMatch[2] || '').trim()) : '';
        if (!url || !/^https?:\/\//i.test(url)) continue;
        if (seenUrls.has(url)) continue;
        seenUrls.add(url);

        const title = decodeHtmlEntities(titleRaw.replace(/<[^>]+>/g, '').trim()) || url;
        const folders = folderStack.filter(Boolean);
        const folder = folders.length > 0 ? folders[folders.length - 1] : '导入';
        results.push({
          title: title,
          url: url,
          folder: folder,
          description: '',
          tags: folders.length > 1 ? [folders[0]] : []
        });
      }
    }
    return results;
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
    normalizeVault: normalizeVault,
    mergeVaults: mergeVaults,
    dedupeTotps: dedupeTotps,
    generatePassword: generatePassword,
    parseNetscapeBookmarksHtml: parseNetscapeBookmarksHtml,
    loadConfig: loadConfig,
    saveConfig: saveConfig,
    loadTotpCache: loadTotpCache,
    saveTotpCache: saveTotpCache,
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
