(function (root) {
  'use strict';

  const cryptoObj = root.crypto || (typeof globalThis !== 'undefined' ? globalThis.crypto : null);
  const DEFAULT_ITERATIONS = 600000;
  const SETUP_PREFIX = 'ARKIVE1:';

  function getSubtle() {
    if (!cryptoObj || !cryptoObj.subtle) {
      throw new Error('WEB_CRYPTO_UNAVAILABLE');
    }
    return cryptoObj.subtle;
  }

  function randomBytes(length) {
    const out = new Uint8Array(length);
    cryptoObj.getRandomValues(out);
    return out;
  }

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
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < arr.length; i += chunkSize) {
      const slice = arr.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const cleaned = String(b64 || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
    const normalized = cleaned + pad;
    if (typeof Buffer !== 'undefined' && typeof atob === 'undefined') {
      return new Uint8Array(Buffer.from(normalized, 'base64'));
    }
    const binary = atob(normalized);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  async function deriveKey(password, saltBytes, iterations) {
    if (typeof password !== 'string' || password.length === 0) {
      throw new Error('EMPTY_PASSWORD');
    }
    const subtle = getSubtle();
    const iter = Number(iterations) || DEFAULT_ITERATIONS;
    const baseKey = await subtle.importKey(
      'raw',
      utf8ToBytes(password),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    return subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: iter,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptJson(obj, password, iterations) {
    const subtle = getSubtle();
    const iter = Number(iterations) || DEFAULT_ITERATIONS;
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = await deriveKey(password, salt, iter);
    const plaintext = utf8ToBytes(JSON.stringify(obj));
    const encryptedBuf = await subtle.encrypt(
      { name: 'AES-GCM', iv: iv },
      key,
      plaintext
    );
    return {
      kdf: {
        algo: 'PBKDF2-SHA256',
        iterations: iter,
        salt: bytesToBase64(salt)
      },
      cipher: {
        algo: 'AES-256-GCM',
        iv: bytesToBase64(iv),
        ciphertext: bytesToBase64(new Uint8Array(encryptedBuf))
      }
    };
  }

  async function decryptJson(envelope, password) {
    if (!envelope || !envelope.kdf || !envelope.cipher) {
      throw new Error('INVALID_ENVELOPE');
    }
    const subtle = getSubtle();
    const salt = base64ToBytes(envelope.kdf.salt);
    const iv = base64ToBytes(envelope.cipher.iv);
    const ciphertext = base64ToBytes(envelope.cipher.ciphertext);
    const key = await deriveKey(password, salt, envelope.kdf.iterations || DEFAULT_ITERATIONS);
    try {
      const plainBuf = await subtle.decrypt(
        { name: 'AES-GCM', iv: iv },
        key,
        ciphertext
      );
      return JSON.parse(bytesToUtf8(new Uint8Array(plainBuf)));
    } catch (_err) {
      throw new Error('INVALID_PASSWORD_OR_CORRUPT');
    }
  }

  async function encryptVault(vaultData, password, iterations) {
    const env = await encryptJson(vaultData, password, iterations);
    return {
      format: 'arkive-vault',
      version: 1,
      kdf: env.kdf,
      cipher: env.cipher,
      updatedAt: new Date().toISOString()
    };
  }

  async function decryptVault(envelope, password) {
    if (!envelope || envelope.format !== 'arkive-vault') {
      throw new Error('INVALID_VAULT_FORMAT');
    }
    return decryptJson(envelope, password);
  }

  async function encryptPat(pat, password, iterations) {
    if (typeof pat !== 'string' || !pat.trim()) {
      throw new Error('EMPTY_PAT');
    }
    const env = await encryptJson({ pat: pat.trim() }, password, iterations);
    return {
      salt: env.kdf.salt,
      iv: env.cipher.iv,
      ciphertext: env.cipher.ciphertext,
      iterations: env.kdf.iterations
    };
  }

  async function decryptPat(encryptedPat, password) {
    if (!encryptedPat || !encryptedPat.salt || !encryptedPat.iv || !encryptedPat.ciphertext) {
      throw new Error('INVALID_ENCRYPTED_PAT');
    }
    const envelope = {
      kdf: {
        algo: 'PBKDF2-SHA256',
        iterations: encryptedPat.iterations || DEFAULT_ITERATIONS,
        salt: encryptedPat.salt
      },
      cipher: {
        algo: 'AES-256-GCM',
        iv: encryptedPat.iv,
        ciphertext: encryptedPat.ciphertext
      }
    };
    const data = await decryptJson(envelope, password);
    if (!data || typeof data.pat !== 'string') {
      throw new Error('INVALID_PASSWORD_OR_CORRUPT');
    }
    return data.pat;
  }

  async function encodeSetupCode(payload, password, iterations) {
    const env = await encryptJson(payload, password, iterations);
    const compact = {
      v: 1,
      i: env.kdf.iterations,
      s: env.kdf.salt,
      n: env.cipher.iv,
      c: env.cipher.ciphertext
    };
    return SETUP_PREFIX + bytesToBase64(utf8ToBytes(JSON.stringify(compact)));
  }

  async function decodeSetupCode(code, password) {
    const trimmed = String(code || '').trim();
    if (!trimmed.startsWith(SETUP_PREFIX)) {
      throw new Error('INVALID_SETUP_CODE');
    }
    let compact;
    try {
      const jsonStr = bytesToUtf8(base64ToBytes(trimmed.slice(SETUP_PREFIX.length)));
      compact = JSON.parse(jsonStr);
    } catch (_err) {
      throw new Error('INVALID_SETUP_CODE');
    }
    if (!compact || !compact.s || !compact.n || !compact.c) {
      throw new Error('INVALID_SETUP_CODE');
    }
    const envelope = {
      kdf: {
        algo: 'PBKDF2-SHA256',
        iterations: compact.i || DEFAULT_ITERATIONS,
        salt: compact.s
      },
      cipher: {
        algo: 'AES-256-GCM',
        iv: compact.n,
        ciphertext: compact.c
      }
    };
    return decryptJson(envelope, password);
  }

  const api = {
    DEFAULT_ITERATIONS: DEFAULT_ITERATIONS,
    SETUP_PREFIX: SETUP_PREFIX,
    randomBytes: randomBytes,
    utf8ToBytes: utf8ToBytes,
    bytesToUtf8: bytesToUtf8,
    bytesToBase64: bytesToBase64,
    base64ToBytes: base64ToBytes,
    deriveKey: deriveKey,
    encryptJson: encryptJson,
    decryptJson: decryptJson,
    encryptVault: encryptVault,
    decryptVault: decryptVault,
    encryptPat: encryptPat,
    decryptPat: decryptPat,
    encodeSetupCode: encodeSetupCode,
    decodeSetupCode: decodeSetupCode
  };

  root.Arkive = root.Arkive || {};
  root.Arkive.crypto = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
