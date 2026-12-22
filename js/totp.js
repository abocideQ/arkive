(function (root) {
  'use strict';

  const cryptoObj = root.crypto || (typeof globalThis !== 'undefined' ? globalThis.crypto : null);
  const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

  function getSubtle() {
    if (!cryptoObj || !cryptoObj.subtle) {
      throw new Error('WEB_CRYPTO_UNAVAILABLE');
    }
    return cryptoObj.subtle;
  }

  function cleanBase32(input) {
    return String(input || '').toUpperCase().replace(/[\s\-=]+/g, '');
  }

  function base32ToBytes(input) {
    const cleaned = cleanBase32(input);
    if (!cleaned) {
      throw new Error('EMPTY_SECRET');
    }
    let bits = 0;
    let value = 0;
    const out = [];
    for (let i = 0; i < cleaned.length; i++) {
      const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
      if (idx === -1) {
        throw new Error('INVALID_BASE32_SECRET');
      }
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        out.push((value >>> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }
    if (out.length === 0) {
      throw new Error('INVALID_BASE32_SECRET');
    }
    return new Uint8Array(out);
  }

  function bytesToBase32(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bits = 0;
    let value = 0;
    let output = '';
    for (let i = 0; i < arr.length; i++) {
      value = (value << 8) | arr[i];
      bits += 8;
      while (bits >= 5) {
        output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
        bits -= 5;
      }
    }
    if (bits > 0) {
      output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    }
    return output;
  }

  function normalizeAlgorithm(algo) {
    const up = String(algo || 'SHA1').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (up === 'SHA256') return 'SHA256';
    if (up === 'SHA512') return 'SHA512';
    return 'SHA1';
  }

  function toWebCryptoHash(algo) {
    const norm = normalizeAlgorithm(algo);
    if (norm === 'SHA256') return 'SHA-256';
    if (norm === 'SHA512') return 'SHA-512';
    return 'SHA-1';
  }

  async function generateTotp(secretBase32, options) {
    const opts = options || {};
    const algorithm = normalizeAlgorithm(opts.algorithm || 'SHA1');
    const digits = Number(opts.digits) === 8 ? 8 : 6;
    const period = Math.max(1, Number(opts.period) || 30);
    const timestampMs = typeof opts.timestampMs === 'number' ? opts.timestampMs : Date.now();

    const epochSec = Math.floor(timestampMs / 1000);
    const counter = Math.floor(epochSec / period);
    const remaining = period - (epochSec % period);
    const progress = remaining / period;

    const counterBuf = new Uint8Array(8);
    let c = BigInt(counter);
    for (let i = 7; i >= 0; i--) {
      counterBuf[i] = Number(c & 0xffn);
      c >>= 8n;
    }

    const keyBytes = base32ToBytes(secretBase32);
    const subtle = getSubtle();
    const hmacKey = await subtle.importKey(
      'raw',
      keyBytes,
      { name: 'HMAC', hash: { name: toWebCryptoHash(algorithm) } },
      false,
      ['sign']
    );
    const sigBuf = await subtle.sign('HMAC', hmacKey, counterBuf);
    const hash = new Uint8Array(sigBuf);
    const offset = hash[hash.length - 1] & 0x0f;
    const binCode =
      ((hash[offset] & 0x7f) << 24) |
      ((hash[offset + 1] & 0xff) << 16) |
      ((hash[offset + 2] & 0xff) << 8) |
      (hash[offset + 3] & 0xff);
    const mod = Math.pow(10, digits);
    const code = String(binCode % mod).padStart(digits, '0');

    return {
      code: code,
      remaining: remaining,
      period: period,
      progress: progress
    };
  }

  function formatCode(code) {
    const s = String(code || '');
    if (s.length === 6) return s.slice(0, 3) + ' ' + s.slice(3);
    if (s.length === 8) return s.slice(0, 4) + ' ' + s.slice(4);
    return s;
  }

  function splitLabel(rawLabel, explicitIssuer) {
    const decoded = String(rawLabel || '').trim();
    let issuer = String(explicitIssuer || '').trim();
    let account = decoded;
    const colonIdx = decoded.indexOf(':');
    if (colonIdx !== -1) {
      const labelIssuer = decoded.slice(0, colonIdx).trim();
      const labelAccount = decoded.slice(colonIdx + 1).trim();
      if (!issuer) issuer = labelIssuer;
      account = labelAccount;
    }
    if (!issuer && account) {
      issuer = account;
      account = '';
    }
    if (!issuer) issuer = '未命名';
    return { issuer: issuer, account: account };
  }

  function parseOtpAuthUri(uri) {
    const trimmed = String(uri || '').trim();
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (_err) {
      throw new Error('INVALID_OTPAUTH_URI');
    }
    if (parsed.protocol !== 'otpauth:') {
      throw new Error('INVALID_OTPAUTH_URI');
    }
    const type = (parsed.hostname || '').toLowerCase();
    if (type !== 'totp') {
      throw new Error('UNSUPPORTED_OTP_TYPE');
    }
    const secret = cleanBase32(parsed.searchParams.get('secret') || '');
    base32ToBytes(secret); // validate
    const rawLabel = decodeURIComponent((parsed.pathname || '').replace(/^\/+/, ''));
    const explicitIssuer = parsed.searchParams.get('issuer') || '';
    const split = splitLabel(rawLabel, explicitIssuer);
    const algorithm = normalizeAlgorithm(parsed.searchParams.get('algorithm') || 'SHA1');
    const digits = Number(parsed.searchParams.get('digits')) === 8 ? 8 : 6;
    const period = Math.max(1, Number(parsed.searchParams.get('period')) || 30);

    return {
      issuer: split.issuer,
      account: split.account,
      secret: secret,
      algorithm: algorithm,
      digits: digits,
      period: period
    };
  }

  function buildOtpAuthUri(entry) {
    const issuer = String(entry.issuer || 'Arkive').trim();
    const account = String(entry.account || '').trim();
    const label = account ? issuer + ':' + account : issuer;
    const secret = cleanBase32(entry.secret);
    const params = new URLSearchParams();
    params.set('secret', secret);
    if (issuer) params.set('issuer', issuer);
    const algo = normalizeAlgorithm(entry.algorithm || 'SHA1');
    if (algo !== 'SHA1') params.set('algorithm', algo);
    const digits = Number(entry.digits) === 8 ? 8 : 6;
    if (digits !== 6) params.set('digits', String(digits));
    const period = Math.max(1, Number(entry.period) || 30);
    if (period !== 30) params.set('period', String(period));
    return 'otpauth://totp/' + encodeURIComponent(label) + '?' + params.toString();
  }

  // --- Minimal Protobuf Reader/Writer for Google Authenticator otpauth-migration:// ---

  function utf8Encode(str) {
    return new TextEncoder().encode(String(str));
  }

  function utf8Decode(bytes) {
    return new TextDecoder().decode(bytes);
  }

  function bytesToBase64(bytes) {
    if (root.Arkive && root.Arkive.crypto) {
      return root.Arkive.crypto.bytesToBase64(bytes);
    }
    if (typeof Buffer !== 'undefined' && typeof btoa === 'undefined') {
      return Buffer.from(bytes).toString('base64');
    }
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    if (root.Arkive && root.Arkive.crypto) {
      return root.Arkive.crypto.base64ToBytes(b64);
    }
    const cleaned = String(b64 || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
    if (typeof Buffer !== 'undefined' && typeof atob === 'undefined') {
      return new Uint8Array(Buffer.from(cleaned + pad, 'base64'));
    }
    const bin = atob(cleaned + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function readVarint(buf, offset) {
    let result = 0n;
    let shift = 0n;
    let pos = offset;
    while (pos < buf.length) {
      const byte = buf[pos++];
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) {
        return { value: Number(result), bigint: result, nextOffset: pos };
      }
      shift += 7n;
      if (shift > 63n) {
        throw new Error('PROTOBUF_VARINT_OVERFLOW');
      }
    }
    throw new Error('PROTOBUF_UNEXPECTED_EOF');
  }

  function writeVarint(out, num) {
    let v = BigInt(num);
    if (v < 0n) {
      v = BigInt.asUintN(64, v);
    }
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n));
      v >>= 7n;
    }
    out.push(Number(v));
  }

  function writeTag(out, fieldNumber, wireType) {
    writeVarint(out, (fieldNumber << 3) | wireType);
  }

  function writeLengthDelimited(out, fieldNumber, bytes) {
    writeTag(out, fieldNumber, 2);
    writeVarint(out, bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      out.push(bytes[i]);
    }
  }

  function skipField(buf, offset, wireType) {
    if (wireType === 0) {
      return readVarint(buf, offset).nextOffset;
    }
    if (wireType === 1) {
      return offset + 8;
    }
    if (wireType === 2) {
      const lenRes = readVarint(buf, offset);
      return lenRes.nextOffset + lenRes.value;
    }
    if (wireType === 5) {
      return offset + 4;
    }
    throw new Error('PROTOBUF_UNSUPPORTED_WIRE_TYPE');
  }

  function decodeOtpParameters(buf) {
    let pos = 0;
    let secretBytes = null;
    let name = '';
    let issuer = '';
    let algorithmEnum = 1; // SHA1
    let digitsEnum = 1;    // 6
    let typeEnum = 2;      // TOTP

    while (pos < buf.length) {
      const tagRes = readVarint(buf, pos);
      pos = tagRes.nextOffset;
      const fieldNum = tagRes.value >>> 3;
      const wireType = tagRes.value & 7;

      if (fieldNum === 1 && wireType === 2) {
        const lenRes = readVarint(buf, pos);
        pos = lenRes.nextOffset;
        secretBytes = buf.subarray(pos, pos + lenRes.value);
        pos += lenRes.value;
      } else if (fieldNum === 2 && wireType === 2) {
        const lenRes = readVarint(buf, pos);
        pos = lenRes.nextOffset;
        name = utf8Decode(buf.subarray(pos, pos + lenRes.value));
        pos += lenRes.value;
      } else if (fieldNum === 3 && wireType === 2) {
        const lenRes = readVarint(buf, pos);
        pos = lenRes.nextOffset;
        issuer = utf8Decode(buf.subarray(pos, pos + lenRes.value));
        pos += lenRes.value;
      } else if (fieldNum === 4 && wireType === 0) {
        const v = readVarint(buf, pos);
        pos = v.nextOffset;
        algorithmEnum = v.value;
      } else if (fieldNum === 5 && wireType === 0) {
        const v = readVarint(buf, pos);
        pos = v.nextOffset;
        digitsEnum = v.value;
      } else if (fieldNum === 6 && wireType === 0) {
        const v = readVarint(buf, pos);
        pos = v.nextOffset;
        typeEnum = v.value;
      } else {
        pos = skipField(buf, pos, wireType);
      }
    }

    if (typeEnum === 1) {
      return { isHotp: true };
    }
    if (!secretBytes || secretBytes.length === 0) {
      return null;
    }

    const algoMap = { 0: 'SHA1', 1: 'SHA1', 2: 'SHA256', 3: 'SHA512' };
    const algorithm = algoMap[algorithmEnum] || 'SHA1';
    const digits = digitsEnum === 2 ? 8 : 6;
    const split = splitLabel(name, issuer);

    return {
      isHotp: false,
      issuer: split.issuer,
      account: split.account,
      secret: bytesToBase32(secretBytes),
      algorithm: algorithm,
      digits: digits,
      period: 30
    };
  }

  function decodeMigrationUri(uri) {
    const trimmed = String(uri || '').trim();
    if (!trimmed.toLowerCase().startsWith('otpauth-migration://')) {
      throw new Error('INVALID_MIGRATION_URI');
    }
    let dataParam = '';
    const match = trimmed.match(/[?&]data=([^&]+)/i);
    if (match && match[1]) {
      dataParam = decodeURIComponent(match[1]);
    } else {
      throw new Error('MISSING_MIGRATION_DATA');
    }
    // Some QR parsers or URLSearchParams convert '+' into space
    dataParam = dataParam.replace(/ /g, '+');
    const payloadBuf = base64ToBytes(dataParam);

    let pos = 0;
    const items = [];
    let skippedHotp = 0;
    let version = 1;
    let batchSize = 1;
    let batchIndex = 0;
    let batchId = 0;

    while (pos < payloadBuf.length) {
      const tagRes = readVarint(payloadBuf, pos);
      pos = tagRes.nextOffset;
      const fieldNum = tagRes.value >>> 3;
      const wireType = tagRes.value & 7;

      if (fieldNum === 1 && wireType === 2) {
        const lenRes = readVarint(payloadBuf, pos);
        pos = lenRes.nextOffset;
        const msgBuf = payloadBuf.subarray(pos, pos + lenRes.value);
        pos += lenRes.value;
        const param = decodeOtpParameters(msgBuf);
        if (param) {
          if (param.isHotp) {
            skippedHotp++;
          } else {
            items.push({
              issuer: param.issuer,
              account: param.account,
              secret: param.secret,
              algorithm: param.algorithm,
              digits: param.digits,
              period: param.period
            });
          }
        }
      } else if (fieldNum === 2 && wireType === 0) {
        const v = readVarint(payloadBuf, pos);
        pos = v.nextOffset;
        version = v.value;
      } else if (fieldNum === 3 && wireType === 0) {
        const v = readVarint(payloadBuf, pos);
        pos = v.nextOffset;
        batchSize = v.value;
      } else if (fieldNum === 4 && wireType === 0) {
        const v = readVarint(payloadBuf, pos);
        pos = v.nextOffset;
        batchIndex = v.value;
      } else if (fieldNum === 5 && wireType === 0) {
        const v = readVarint(payloadBuf, pos);
        pos = v.nextOffset;
        batchId = v.value;
      } else {
        pos = skipField(payloadBuf, pos, wireType);
      }
    }

    return {
      items: items,
      skippedHotp: skippedHotp,
      version: version,
      batchSize: batchSize,
      batchIndex: batchIndex,
      batchId: batchId
    };
  }

  function encodeOtpParameters(entry) {
    const out = [];
    const secretBytes = base32ToBytes(entry.secret);
    writeLengthDelimited(out, 1, secretBytes);

    const issuer = String(entry.issuer || '').trim();
    const account = String(entry.account || '').trim();
    const name = issuer && account ? issuer + ':' + account : (account || issuer || 'Arkive');
    if (name) {
      writeLengthDelimited(out, 2, utf8Encode(name));
    }
    if (issuer) {
      writeLengthDelimited(out, 3, utf8Encode(issuer));
    }

    const algo = normalizeAlgorithm(entry.algorithm || 'SHA1');
    const algoEnum = algo === 'SHA256' ? 2 : (algo === 'SHA512' ? 3 : 1);
    writeTag(out, 4, 0);
    writeVarint(out, algoEnum);

    const digitsEnum = Number(entry.digits) === 8 ? 2 : 1;
    writeTag(out, 5, 0);
    writeVarint(out, digitsEnum);

    // type = 2 (TOTP)
    writeTag(out, 6, 0);
    writeVarint(out, 2);

    return new Uint8Array(out);
  }

  function encodeMigrationUris(entries, batchSize) {
    const list = Array.isArray(entries) ? entries : [];
    if (list.length === 0) {
      return [];
    }
    const perBatch = Math.max(1, Math.min(10, Number(batchSize) || 10));
    const chunks = [];
    for (let i = 0; i < list.length; i += perBatch) {
      chunks.push(list.slice(i, i + perBatch));
    }

    // Positive 31-bit random batch_id shared across all chunks
    const randBuf = new Uint32Array(1);
    cryptoObj.getRandomValues(randBuf);
    const batchId = (randBuf[0] & 0x7fffffff) || 1;

    return chunks.map(function (chunk, idx) {
      const out = [];
      for (let i = 0; i < chunk.length; i++) {
        const paramBytes = encodeOtpParameters(chunk[i]);
        writeLengthDelimited(out, 1, paramBytes);
      }
      // version = 1
      writeTag(out, 2, 0);
      writeVarint(out, 1);
      // batch_size
      writeTag(out, 3, 0);
      writeVarint(out, chunks.length);
      // batch_index
      writeTag(out, 4, 0);
      writeVarint(out, idx);
      // batch_id
      writeTag(out, 5, 0);
      writeVarint(out, batchId);

      const b64 = bytesToBase64(new Uint8Array(out));
      return 'otpauth-migration://offline?data=' + encodeURIComponent(b64);
    });
  }

  function parseImportInput(text, fallbackIssuer, fallbackAccount) {
    const raw = String(text || '').trim();
    if (!raw) {
      throw new Error('EMPTY_INPUT');
    }
    const lines = raw.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);
    const items = [];
    let skippedHotp = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^otpauth-migration:\/\//i.test(line)) {
        const res = decodeMigrationUri(line);
        for (let j = 0; j < res.items.length; j++) items.push(res.items[j]);
        skippedHotp += res.skippedHotp;
      } else if (/^otpauth:\/\//i.test(line)) {
        items.push(parseOtpAuthUri(line));
      } else if (lines.length === 1) {
        const secret = cleanBase32(line);
        base32ToBytes(secret); // validates
        items.push({
          issuer: String(fallbackIssuer || '').trim() || '未命名',
          account: String(fallbackAccount || '').trim(),
          secret: secret,
          algorithm: 'SHA1',
          digits: 6,
          period: 30
        });
      }
    }

    if (items.length === 0) {
      throw new Error('NO_VALID_TOTP_FOUND');
    }
    return { items: items, skippedHotp: skippedHotp };
  }

  const api = {
    cleanBase32: cleanBase32,
    base32ToBytes: base32ToBytes,
    bytesToBase32: bytesToBase32,
    normalizeAlgorithm: normalizeAlgorithm,
    generateTotp: generateTotp,
    formatCode: formatCode,
    parseOtpAuthUri: parseOtpAuthUri,
    buildOtpAuthUri: buildOtpAuthUri,
    decodeMigrationUri: decodeMigrationUri,
    encodeMigrationUris: encodeMigrationUris,
    parseImportInput: parseImportInput
  };

  root.Arkive = root.Arkive || {};
  root.Arkive.totp = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
