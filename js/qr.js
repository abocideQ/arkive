(function (root) {
  'use strict';

  function isMobileDevice() {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent || '';
    if (/Android|iPhone|iPad|iPod|Mobile|Windows Phone/i.test(ua)) {
      return true;
    }
    if (typeof window !== 'undefined' && window.matchMedia) {
      const coarse = window.matchMedia('(pointer: coarse)').matches;
      if (coarse && navigator.maxTouchPoints > 1) return true;
    }
    return false;
  }

  function canUseCameraScan() {
    return isMobileDevice() &&
      typeof navigator !== 'undefined' &&
      !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  }

  function runJsQrOnCanvas(canvas, ctx) {
    if (typeof root.jsQR !== 'function') {
      throw new Error('JSQR_NOT_LOADED');
    }
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const res = root.jsQR(imgData.data, imgData.width, imgData.height, {
      inversionAttempts: 'attemptBoth'
    });
    return res && res.data ? res.data : null;
  }

  function decodeImageElement(img) {
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    // Pass 1: Scaled down to <= 1200px (fast & accurate for typical screenshots)
    const maxDim = 1200;
    const scale1 = Math.min(1, maxDim / Math.max(w, h));
    canvas.width = Math.max(1, Math.round(w * scale1));
    canvas.height = Math.max(1, Math.round(h * scale1));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    let found = runJsQrOnCanvas(canvas, ctx);
    if (found) return found;

    // Pass 2: Original resolution if image was scaled down (important for dense migration QR)
    if (scale1 < 1 && Math.max(w, h) <= 3000) {
      canvas.width = w;
      canvas.height = h;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      found = runJsQrOnCanvas(canvas, ctx);
      if (found) return found;
    }

    // Pass 3: High-contrast grayscale threshold pass on 1000px canvas
    const scale3 = Math.min(1, 1000 / Math.max(w, h));
    canvas.width = Math.max(1, Math.round(w * scale3));
    canvas.height = Math.max(1, Math.round(h * scale3));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      const v = lum > 140 ? 255 : 0;
      d[i] = d[i + 1] = d[i + 2] = v;
      d[i + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
    found = runJsQrOnCanvas(canvas, ctx);
    if (found) return found;

    // Pass 4: Center 75% crop (handles phone screenshots with status bar / UI chrome)
    const cw = Math.round(w * 0.75);
    const ch = Math.round(h * 0.75);
    const cx = Math.round((w - cw) / 2);
    const cy = Math.round((h - ch) / 2);
    const scale4 = Math.min(1, 1000 / Math.max(cw, ch));
    canvas.width = Math.max(1, Math.round(cw * scale4));
    canvas.height = Math.max(1, Math.round(ch * scale4));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, cx, cy, cw, ch, 0, 0, canvas.width, canvas.height);
    return runJsQrOnCanvas(canvas, ctx);
  }

  function decodeFileOrBlob(file) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        try {
          const text = decodeImageElement(img);
          if (!text) {
            reject(new Error('QR_NOT_FOUND'));
          } else {
            resolve(text);
          }
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('IMAGE_LOAD_FAILED'));
      };
      img.src = url;
    });
  }

  async function startCameraScanner(videoEl, canvasEl, onDetect, onError) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('CAMERA_UNSUPPORTED');
    }
    let stream = null;
    let rafId = null;
    let stopped = false;

    function stop() {
      stopped = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (stream) {
        stream.getTracks().forEach(function (t) { t.stop(); });
        stream = null;
      }
      if (videoEl) {
        videoEl.srcObject = null;
      }
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      });
      videoEl.srcObject = stream;
      videoEl.setAttribute('playsinline', 'true');
      await videoEl.play();
    } catch (err) {
      stop();
      if (onError) onError(err);
      throw err;
    }

    const ctx = canvasEl.getContext('2d', { willReadFrequently: true });

    function tick() {
      if (stopped) return;
      if (videoEl.readyState === videoEl.HAVE_ENOUGH_DATA && videoEl.videoWidth > 0) {
        const maxSide = 720;
        const scale = Math.min(1, maxSide / Math.max(videoEl.videoWidth, videoEl.videoHeight));
        canvasEl.width = Math.round(videoEl.videoWidth * scale);
        canvasEl.height = Math.round(videoEl.videoHeight * scale);
        ctx.drawImage(videoEl, 0, 0, canvasEl.width, canvasEl.height);
        try {
          const text = runJsQrOnCanvas(canvasEl, ctx);
          if (text) {
            stop();
            if (onDetect) onDetect(text);
            return;
          }
        } catch (_e) {
          // continue scanning
        }
      }
      rafId = requestAnimationFrame(tick);
    }

    rafId = requestAnimationFrame(tick);
    return { stop: stop };
  }

  function renderQrToContainer(containerEl, text, options) {
    if (typeof root.qrcode !== 'function') {
      throw new Error('QRCODE_LIB_NOT_LOADED');
    }
    const opts = options || {};
    const str = String(text || '');
    // Use Error Correction L for long migration URIs so QR stays scannable, M for shorter URIs
    const ecLevel = opts.ecLevel || (str.length > 180 ? 'L' : 'M');
    const qr = root.qrcode(0, ecLevel);
    qr.addData(str, 'Byte');
    qr.make();

    const count = qr.getModuleCount();
    const quietZone = 4; // 4 modules white border
    const total = count + quietZone * 2;
    const targetPx = opts.size || 260;
    const cell = Math.max(2, Math.floor(targetPx / total));
    const size = total * cell;

    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    canvas.style.width = '100%';
    canvas.style.maxWidth = targetPx + 'px';
    canvas.style.height = 'auto';
    canvas.style.display = 'block';
    canvas.style.imageRendering = 'pixelated';

    const ctx = canvas.getContext('2d');
    // Pure white background (critical for scanning on dark UI)
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, size, size);

    ctx.fillStyle = '#000000';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) {
          ctx.fillRect((c + quietZone) * cell, (r + quietZone) * cell, cell, cell);
        }
      }
    }

    containerEl.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'qr-white-frame';
    card.appendChild(canvas);
    containerEl.appendChild(card);
    return canvas;
  }

  const api = {
    isMobileDevice: isMobileDevice,
    canUseCameraScan: canUseCameraScan,
    decodeFileOrBlob: decodeFileOrBlob,
    startCameraScanner: startCameraScanner,
    renderQrToContainer: renderQrToContainer
  };

  root.Arkive = root.Arkive || {};
  root.Arkive.qr = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
