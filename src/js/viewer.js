// ═══ Fullscreen Viewer Module ═══

const Viewer = (() => {
  let isInitialized = false;
  let currentIndex = -1;
  let images = [];
  const preloadCache = new Map(); // path -> asset URL
  let showRequestId = 0;
  let isDeleteConfirmOpen = false;
  let previousFocusedElement = null;

  // Zoom & Pan state
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  let isPanning = false;
  let startPanX = 0;
  let startPanY = 0;
  let histogramTimer = null;
  let panRafId = null;
  let isPanListenersAttached = false;
  let lastIsZoomedOne = true;

  // Cached DOM / offscreen histogram buffers
  let zoomBtnsCache = null;
  let zoomFitBtnCache = null;
  let sampleCanvas = null;
  let sampleCtx = null;
  const rHist = new Uint32Array(256);
  const gHist = new Uint32Array(256);
  const bHist = new Uint32Array(256);
  const lHist = new Uint32Array(256);

  function getZoomButtons() {
    if (!zoomBtnsCache) {
      zoomBtnsCache = Array.from(document.querySelectorAll('.viewer-zoom-btn'));
      zoomFitBtnCache = document.getElementById('viewer-zoom-fit');
    }
    return zoomBtnsCache;
  }

  function attachPanListeners() {
    if (isPanListenersAttached) return;
    isPanListenersAttached = true;
    document.addEventListener('mousemove', handlePanning);
    document.addEventListener('mouseup', stopPanning);
  }

  function detachPanListeners() {
    if (!isPanListenersAttached) return;
    isPanListenersAttached = false;
    document.removeEventListener('mousemove', handlePanning);
    document.removeEventListener('mouseup', stopPanning);
  }

  function init() {
    if (isInitialized) return;
    isInitialized = true;
    document.getElementById('viewer-close')?.addEventListener('click', close);
    document.getElementById('viewer-prev')?.addEventListener('click', prev);
    document.getElementById('viewer-next')?.addEventListener('click', next);

    document.getElementById('viewer-zoom-fit')?.addEventListener('click', () => zoomTo('fit'));
    document.getElementById('viewer-zoom-fill')?.addEventListener('click', () => zoomTo('fill'));
    document.getElementById('viewer-zoom-100')?.addEventListener('click', () => zoomTo('100'));
    document.getElementById('viewer-zoom-200')?.addEventListener('click', () => zoomTo('200'));

    const viewer = document.getElementById('fullscreen-viewer');
    viewer?.addEventListener('keydown', (e) => {
      const noMod = !e.ctrlKey && !e.altKey && !e.metaKey;
      switch (e.key) {
        case 'Escape':
          e.preventDefault();
          e.stopPropagation();
          close();
          break;
        case 'ArrowLeft':
          if (isDeleteConfirmOpen) return;
          e.preventDefault();
          if (e.ctrlKey || e.altKey || e.shiftKey) {
            goTo(Math.max(0, currentIndex - 5));
          } else {
            prev();
          }
          break;
        case 'ArrowRight':
          if (isDeleteConfirmOpen) return;
          e.preventDefault();
          if (e.ctrlKey || e.altKey || e.shiftKey) {
            goTo(Math.min(images.length - 1, currentIndex + 5));
          } else {
            next();
          }
          break;
        case 'Home':
          if (isDeleteConfirmOpen) return;
          e.preventDefault();
          goTo(0);
          break;
        case 'End':
          if (isDeleteConfirmOpen) return;
          e.preventDefault();
          goTo(images.length - 1);
          break;
        case ' ':
        case 'Enter': {
          const currentImg = images[currentIndex];
          if (currentImg && currentImg.is_video) {
            e.preventDefault();
            API.openInSystemPlayer(currentImg.path);
          }
          break;
        }
        case 'f':
        case 'F':
          if (!e.ctrlKey && !e.altKey && !e.metaKey) {
            e.preventDefault();
            if (e.shiftKey) {
              if (typeof Filmstrip !== 'undefined') Filmstrip.toggle();
            } else {
              toggleInfoOverlay();
            }
          }
          break;
        case 't':
        case 'T':
          if (noMod) {
            e.preventDefault();
            if (typeof Filmstrip !== 'undefined') Filmstrip.toggle();
          }
          break;
        case 'i':
        case 'I':
          if (noMod) {
            e.preventDefault();
            toggleInfoOverlay();
          }
          break;
        case 'e':
        case 'E': {
          if (!noMod) break;
          const currentImg = images[currentIndex];
          if (currentImg && !currentImg.is_video) {
            e.preventDefault();
            close();
            App.openEditor(currentImg);
          }
          break;
        }
        case 'Delete': {
          if (isDeleteConfirmOpen) return;
          const currentImg = images[currentIndex];
          if (currentImg) {
            e.preventDefault();
            isDeleteConfirmOpen = true;
            const targetPath = currentImg.path;
            API.askConfirm(`Удалить "${currentImg.filename}" в корзину WiPhoto?`)
              .then(async (ok) => {
                if (ok) {
                  try {
                    await API.deleteFiles([targetPath]);
                    Gallery.removeImages([targetPath]);
                    const idx = images.findIndex(item => item.path === targetPath);
                    if (idx >= 0) {
                      images.splice(idx, 1);
                      if (idx < currentIndex) currentIndex--;
                    }
                    if (images.length === 0) {
                      close();
                    } else {
                      if (currentIndex >= images.length) currentIndex = images.length - 1;
                      if (currentIndex < 0) currentIndex = 0;
                      show();
                    }
                    Utils.toast('Файл перемещен в корзину', 'success');
                  } catch (err) {
                    Utils.toast(`Ошибка: ${err}`, 'error');
                  }
                }
              })
              .finally(() => {
                isDeleteConfirmOpen = false;
              });
          }
          break;
        }
        case '+':
        case '=':
          e.preventDefault();
          zoomIn();
          break;
        case '-':
          e.preventDefault();
          zoomOut();
          break;
        case '0':
          e.preventDefault();
          if (e.ctrlKey) {
            zoomTo('fit');
          } else if (noMod) {
            setViewerRating(0);
          }
          break;
        case '1':
          e.preventDefault();
          if (e.ctrlKey) zoomTo('100');
          else if (noMod) setViewerRating(1);
          break;
        case '2':
          e.preventDefault();
          if (e.ctrlKey) zoomTo('200');
          else if (noMod) setViewerRating(2);
          break;
        case '3':
          if (noMod) { e.preventDefault(); setViewerRating(3); }
          break;
        case '4':
          if (noMod) { e.preventDefault(); setViewerRating(4); }
          break;
        case '5':
          if (noMod) { e.preventDefault(); setViewerRating(5); }
          break;
        case 'p':
        case 'P':
          if (noMod) { e.preventDefault(); setViewerFlag('picked'); }
          break;
        case 'x':
        case 'X':
          if (noMod) { e.preventDefault(); setViewerFlag('rejected'); }
          break;
        case 'u':
        case 'U':
          if (noMod) { e.preventDefault(); setViewerFlag(''); }
          break;
      }
    });

    // Setup zoom and pan mouse handlers on the viewer image
    const imgEl = document.getElementById('viewer-image');
    if (imgEl) {
      imgEl.addEventListener('dblclick', toggleZoom);
      imgEl.addEventListener('wheel', handleWheelZoom, { passive: false });
      imgEl.addEventListener('mousedown', startPanning);

      imgEl.onload = () => {
        if (!imgEl.getAttribute('src')) return;
        resetZoom();
        const currentImg = images[currentIndex];
        if (!currentImg?.is_video) {
          drawHistogram(imgEl);
        }

        // Trigger loaded transition without forcing synchronous layout reflow
        imgEl.classList.remove('viewer-fade-in');
        requestAnimationFrame(() => {
          imgEl.classList.add('viewer-fade-in');
        });
      };
    }
  }

  function open(imageInfo) {
    const viewer = document.getElementById('fullscreen-viewer');
    if (viewer && !viewer.contains(document.activeElement)) {
      previousFocusedElement = document.activeElement;
    }
    images = Gallery.getFilteredImages().slice();
    currentIndex = images.findIndex(i => i.path === imageInfo.path);
    if (currentIndex < 0) currentIndex = 0;

    show();
  }

  async function show() {
    if (currentIndex < 0 || currentIndex >= images.length) return;
    const reqId = ++showRequestId;

    const viewer = document.getElementById('fullscreen-viewer');
    viewer.classList.remove('hidden');
    viewer.setAttribute('tabindex', '0');
    viewer.focus();

    const img = images[currentIndex];
    document.getElementById('viewer-filename').textContent = img.filename;
    document.getElementById('viewer-counter').textContent = `${currentIndex + 1} / ${images.length}`;

    // Clean active states
    clearTimeout(histogramTimer);
    resetZoom();

    const imgEl = document.getElementById('viewer-image');
    const videoEl = document.getElementById('viewer-video');

    // Hide video element completely to avoid Webview codec restrictions
    if (videoEl) {
      videoEl.pause();
      videoEl.src = '';
      videoEl.classList.add('hidden');
    }

    if (img.is_video) {
      // Show image element as a preview frame, hide video element
      imgEl.classList.remove('hidden');

      // Load generated thumbnail as preview
      if (img.thumbnail) {
        imgEl.src = Utils.assetUrl(img.thumbnail);
      } else {
        imgEl.removeAttribute('src');
      }

      // Add or show a play overlay button in the center
      let playBtn = document.getElementById('viewer-play-overlay');
      if (!playBtn) {
        playBtn = document.createElement('button');
        playBtn.id = 'viewer-play-overlay';
        playBtn.className = 'viewer-play-overlay';
        playBtn.innerHTML = `
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none">
            <path d="M8 5v14l11-7z" fill="white"/>
          </svg>
          <span>Открыть в системном плеере</span>
        `;
        playBtn.addEventListener('click', () => {
          const currentImg = images[currentIndex];
          if (currentImg) API.openInSystemPlayer(currentImg.path);
        });
        document.getElementById('fullscreen-viewer').appendChild(playBtn);
      }
      playBtn.classList.remove('hidden');

      // EXIF/Histogram
      document.getElementById('viewer-exif').textContent = 'Видео файл (Нажмите Space/Enter или кликните для запуска)';
      const canvas = document.getElementById('viewer-histogram');
      if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    } else {
      // Hide play button overlay
      document.getElementById('viewer-play-overlay')?.classList.add('hidden');
      imgEl.classList.remove('hidden');

      // EXIF loading
      loadExif(img.path, reqId);

      try {
        if (preloadCache.has(img.path)) {
          imgEl.src = preloadCache.get(img.path);
        } else {
          const fullPath = await API.loadFullImage(img.path, 3000);
          if (reqId !== showRequestId) return;
          const src = Utils.assetUrl(fullPath);
          imgEl.src = src;
          preloadCache.set(img.path, src);
        }
      } catch (err) {
        if (reqId !== showRequestId) return;
        Logger.error('Viewer', `Failed to load image at ${img.path}`, err);
        imgEl.removeAttribute('src');
      }
    }

    if (reqId !== showRequestId) return;

    // Trigger preloading for next/prev images
    triggerPreloads();

    if (typeof Filmstrip !== 'undefined') {
      Filmstrip.update(images, currentIndex);
    }
  }

  function close() {
    showRequestId++;
    clearTimeout(histogramTimer);
    if (panRafId !== null) {
      cancelAnimationFrame(panRafId);
      panRafId = null;
    }
    stopPanning();
    detachPanListeners();
    preloadCache.clear();

    const videoEl = document.getElementById('viewer-video');
    if (videoEl) {
      videoEl.pause();
      videoEl.src = '';
    }
    const imgEl = document.getElementById('viewer-image');
    if (imgEl) {
      imgEl.removeAttribute('src');
    }
    document.getElementById('viewer-play-overlay')?.classList.add('hidden');
    document.getElementById('fullscreen-viewer').classList.add('hidden');
    resetZoom();

    if (previousFocusedElement && typeof previousFocusedElement.focus === 'function') {
      try {
        previousFocusedElement.focus();
      } catch (_err) {
        // Ignore focus restoration errors
      }
      previousFocusedElement = null;
    }
  }

  function prev() {
    if (currentIndex > 0) { currentIndex--; show(); }
  }

  function next() {
    if (currentIndex < images.length - 1) { currentIndex++; show(); }
  }

  function goTo(index) {
    if (index >= 0 && index < images.length) { currentIndex = index; show(); }
  }

  // ─── Cache Preloading ───
  async function triggerPreloads() {
    // Clean old entries to limit memory
    if (preloadCache.size > 8) {
      const keepPaths = new Set();
      for (let i = -2; i <= 2; i++) {
        const idx = currentIndex + i;
        if (idx >= 0 && idx < images.length) keepPaths.add(images[idx].path);
      }
      for (const key of preloadCache.keys()) {
        if (!keepPaths.has(key)) {
          preloadCache.delete(key);
        }
      }
    }

    // Preload next
    if (currentIndex < images.length - 1 && !images[currentIndex + 1].is_video) {
      preloadPath(images[currentIndex + 1].path);
    }
    // Preload prev
    if (currentIndex > 0 && !images[currentIndex - 1].is_video) {
      preloadPath(images[currentIndex - 1].path);
    }
  }

  async function preloadPath(path) {
    if (preloadCache.has(path)) return;
    try {
      const fullPath = await API.loadFullImage(path, 3000);
      const src = Utils.assetUrl(fullPath);
      preloadCache.set(path, src);
      // Warm browser decode cache without retaining DOM references
      const preImg = new Image();
      preImg.src = src;
      if (typeof preImg.decode === 'function') {
        preImg.decode().catch(() => {});
      }
    } catch (err) {
      Logger.debug('Viewer', `Failed to preload image at ${path}: ${err}`);
    }
  }

  // ─── Zoom & Pan Operations ───
  function toggleZoom(e) {
    const currentImg = images[currentIndex];
    if (currentImg && currentImg.is_video) {
      API.openInSystemPlayer(currentImg.path);
      return;
    }
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    if (zoomScale === 1) {
      zoomScale = 2.5;
      imgEl.style.transition = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)';

      const rect = imgEl.getBoundingClientRect();
      const offsetX = e.clientX - rect.left - rect.width / 2;
      const offsetY = e.clientY - rect.top - rect.height / 2;
      panX = -offsetX * 1.5;
      panY = -offsetY * 1.5;
    } else {
      imgEl.style.transition = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)';
      resetZoom();
      return;
    }
    updateTransform();
  }

  function handleWheelZoom(e) {
    e.preventDefault();
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    imgEl.style.transition = 'none'; // Instant change when wheeling
    const delta = -e.deltaY;
    const factor = delta > 0 ? 1.15 : 1 / 1.15;
    const newScale = Math.min(8, Math.max(1, zoomScale * factor));

    if (newScale === 1) {
      resetZoom();
    } else {
      zoomScale = newScale;
      updateTransform();
    }
  }

  function startPanning(e) {
    if (zoomScale <= 1) return;
    e.preventDefault();
    isPanning = true;
    startPanX = e.clientX - panX;
    startPanY = e.clientY - panY;

    attachPanListeners();

    const imgEl = document.getElementById('viewer-image');
    if (imgEl) {
      imgEl.style.transition = 'none';
      imgEl.style.cursor = 'grabbing';
    }
  }

  function handlePanning(e) {
    if (!isPanning) return;
    panX = e.clientX - startPanX;
    panY = e.clientY - startPanY;
    if (panRafId === null) {
      panRafId = requestAnimationFrame(() => {
        panRafId = null;
        updateTransform();
      });
    }
  }

  function stopPanning() {
    if (isPanning) {
      isPanning = false;
      detachPanListeners();
      const imgEl = document.getElementById('viewer-image');
      if (imgEl) {
        imgEl.style.cursor = zoomScale > 1 ? 'grab' : 'default';
      }
    }
  }

  function resetZoom() {
    zoomScale = 1;
    panX = 0;
    panY = 0;
    updateTransform();

    // Sync UI buttons
    getZoomButtons().forEach(btn => btn.classList.remove('active'));
    zoomFitBtnCache?.classList.add('active');
    lastIsZoomedOne = true;
  }

  function updateTransform() {
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    imgEl.style.transform = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
    imgEl.style.cursor = isPanning ? 'grabbing' : (zoomScale > 1 ? 'grab' : 'default');

    const isZoomedOne = zoomScale === 1;
    if (isZoomedOne !== lastIsZoomedOne) {
      lastIsZoomedOne = isZoomedOne;
      if (isZoomedOne) {
        getZoomButtons().forEach(btn => btn.classList.remove('active'));
        zoomFitBtnCache?.classList.add('active');
      } else {
        zoomFitBtnCache?.classList.remove('active');
      }
    }
  }

  function persistImageMetadata(img) {
    if (typeof API !== 'undefined') {
      if (typeof API.updatePhotoMetadata === 'function') {
        API.updatePhotoMetadata(img.path, img.rating, img.color_label || '', img.flag_status || '', img.tags || []).catch(() => {});
      }
      if (typeof API.writeXmpSidecar === 'function') {
        API.writeXmpSidecar(img.path, img.rating, img.color_label || '', img.flag_status || '', img.tags || [])
          .catch(err => Logger.error('Viewer', 'Failed to write XMP sidecar:', err));
      }
    }
    if (typeof Gallery !== 'undefined' && typeof Gallery.getAllImages === 'function') {
      const target = Gallery.getAllImages().find(i => i.path === img.path);
      if (target && target !== img) {
        target.rating = img.rating;
        target.flag_status = img.flag_status;
      }
      if (typeof Gallery.applyFilters === 'function') {
        Gallery.applyFilters();
      }
    }
  }

  function setViewerRating(rating) {
    const currentImg = images[currentIndex];
    if (!currentImg) return;
    currentImg.rating = rating;
    persistImageMetadata(currentImg);
    Utils.toast(`Рейтинг: ${rating > 0 ? rating + '★' : 'сброшен'}`, 'info');
    loadExif(currentImg.path, showRequestId);
    if (typeof Filmstrip !== 'undefined') Filmstrip.update(images, currentIndex);
  }

  function setViewerFlag(flag) {
    const currentImg = images[currentIndex];
    if (!currentImg) return;
    currentImg.flag_status = flag;
    persistImageMetadata(currentImg);
    const label = flag === 'picked' ? 'Выбранные' : (flag === 'rejected' ? 'Отклонённые' : 'снят');
    Utils.toast(`Флаг: ${label}`, 'info');
  }

  function zoomIn() {
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;
    imgEl.style.transition = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)';
    zoomScale = Math.min(8, zoomScale * 1.3);
    updateTransform();
  }

  function zoomOut() {
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;
    imgEl.style.transition = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)';
    zoomScale = Math.max(1, zoomScale / 1.3);
    if (zoomScale <= 1) {
      resetZoom();
    } else {
      updateTransform();
    }
  }

  function zoomTo(mode) {
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    // Reset active button class
    getZoomButtons().forEach(btn => btn.classList.remove('active'));
    document.getElementById(`viewer-zoom-${mode}`)?.classList.add('active');

    imgEl.style.transition = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)';

    if (mode === 'fit') {
      resetZoom();
    } else {
      if (!imgEl.naturalWidth || !imgEl.naturalHeight) return;
      const scaleX = (window.innerWidth * 0.95) / imgEl.naturalWidth;
      const scaleY = (window.innerHeight * 0.90) / imgEl.naturalHeight;
      const baseScale = Math.min(scaleX, scaleY);
      if (!isFinite(baseScale) || baseScale <= 0) return;

      let targetScale = 1;
      if (mode === 'fill') {
        targetScale = Math.max(scaleX, scaleY) / baseScale;
      } else if (mode === '100') {
        targetScale = 1 / baseScale;
      } else if (mode === '200') {
        targetScale = 2 / baseScale;
      }

      zoomScale = Math.min(8, Math.max(1, targetScale));
      panX = 0;
      panY = 0;
      lastIsZoomedOne = zoomScale === 1;
      imgEl.style.transform = `translate(0px, 0px) scale(${zoomScale})`;
      imgEl.style.cursor = zoomScale > 1 ? 'grab' : 'default';
    }
  }

  function toggleInfoOverlay() {
    const overlay = document.getElementById('viewer-info-overlay');
    if (overlay) {
      overlay.classList.toggle('hidden');
    }
  }

  // ─── EXIF Loading ───
  async function loadExif(path, reqId = showRequestId) {
    const exifEl = document.getElementById('viewer-exif');
    if (!exifEl) return;
    exifEl.textContent = 'Загрузка EXIF...';

    try {
      const data = await API.readExif(path);
      if (reqId !== showRequestId) return;
      const cam = data.find(e => e.key === 'Камера')?.value || 'Unknown Camera';
      const lens = data.find(e => e.key === 'Объектив')?.value;
      const lensStr = lens ? `\n${lens}` : '';
      const exp = data.find(e => e.key === 'Выдержка')?.value || '';
      const f = data.find(e => e.key === 'Диафрагма')?.value;
      const fStr = f ? `f/${f}` : '';
      const iso = data.find(e => e.key === 'ISO')?.value;
      const isoStr = iso ? `ISO ${iso}` : '';
      const focal = data.find(e => e.key === 'Фокусное расстояние')?.value;
      const focalStr = focal ? `${focal}mm` : '';

      const settings = [exp, fStr, isoStr, focalStr].filter(Boolean).join('  ');
      exifEl.textContent = `${cam}${lensStr}\n${settings}`;
    } catch (err) {
      if (reqId !== showRequestId) return;
      Logger.warn('Viewer', `Failed to load EXIF for ${path}`, err);
      exifEl.textContent = 'EXIF не найден';
    }
  }

  // ─── Color Histogram Generation (Client-Side) ───
  function drawHistogram(img) {
    const canvas = document.getElementById('viewer-histogram');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);

    const reqId = showRequestId;
    clearTimeout(histogramTimer);
    histogramTimer = setTimeout(() => {
      if (reqId !== showRequestId) return;
      if (!img.naturalWidth || !img.naturalHeight) return;

      if (!sampleCanvas) {
        sampleCanvas = document.createElement('canvas');
        sampleCanvas.width = 120;
        sampleCanvas.height = 80;
        sampleCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!sampleCtx) return;

      try {
        sampleCtx.clearRect(0, 0, sampleCanvas.width, sampleCanvas.height);
        sampleCtx.drawImage(img, 0, 0, sampleCanvas.width, sampleCanvas.height);
        const imgData = sampleCtx.getImageData(0, 0, sampleCanvas.width, sampleCanvas.height);
        const data = imgData.data;

        rHist.fill(0);
        gHist.fill(0);
        bHist.fill(0);
        lHist.fill(0);
        let shadowCount = 0;
        let highlightCount = 0;
        const totalPixels = data.length / 4;

        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const l = Math.round(r * 0.299 + g * 0.587 + b * 0.114);

          rHist[r]++;
          gHist[g]++;
          bHist[b]++;
          lHist[l]++;

          if (l === 0) shadowCount++;
          if (l === 255) highlightCount++;
        }

        // Find max value to normalize height without stack spread
        let maxVal = 0;
        for (let i = 0; i < 256; i++) {
          if (rHist[i] > maxVal) maxVal = rHist[i];
          if (gHist[i] > maxVal) maxVal = gHist[i];
          if (bHist[i] > maxVal) maxVal = bHist[i];
          if (lHist[i] > maxVal) maxVal = lHist[i];
        }
        if (maxVal === 0) return;

        const w = canvas.width;
        const h = canvas.height;
        const step = w / 256;

        ctx.lineWidth = 1.5;
        ctx.globalCompositeOperation = 'screen';

        const drawChannel = (hist, color) => {
          ctx.strokeStyle = color;
          ctx.beginPath();
          for (let i = 0; i < 256; i++) {
            const x = i * step;
            const y = h - (hist[i] / maxVal) * h * 0.9;
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
        };

        drawChannel(rHist, 'rgba(239, 68, 68, 0.7)');
        drawChannel(gHist, 'rgba(34, 197, 94, 0.7)');
        drawChannel(bHist, 'rgba(59, 130, 246, 0.7)');

        ctx.globalCompositeOperation = 'source-over';
        drawChannel(lHist, 'rgba(255, 255, 255, 0.9)');

        const shadowPerc = (shadowCount / totalPixels) * 100;
        const highlightPerc = (highlightCount / totalPixels) * 100;

        const overlay = document.getElementById('viewer-info-overlay');
        if (overlay) {
          let clippingCont = document.getElementById('histogram-clipping');
          if (!clippingCont) {
            clippingCont = document.createElement('div');
            clippingCont.id = 'histogram-clipping';
            clippingCont.className = 'histogram-clipping';
            overlay.appendChild(clippingCont);
          }
          clippingCont.innerHTML = '';
          if (shadowPerc > 2) {
            const sh = document.createElement('div');
            sh.className = 'clipping-badge shadow-clipping';
            sh.title = `Shadow Clipping: ${shadowPerc.toFixed(1)}%`;
            clippingCont.appendChild(sh);
          }
          if (highlightPerc > 2) {
            const hl = document.createElement('div');
            hl.className = 'clipping-badge highlight-clipping';
            hl.title = `Highlight Clipping: ${highlightPerc.toFixed(1)}%`;
            clippingCont.appendChild(hl);
          }
        }
      } catch (err) {
        Logger.debug('Viewer', `Failed to draw histogram: ${err}`);
      }
    }, 150);
  }

  return { init, open, close };
})();

window.Viewer = Viewer;
