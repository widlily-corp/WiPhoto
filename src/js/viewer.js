// ═══ Fullscreen Viewer (Loupe Module) ═══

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
  let showClippingOverlay = false;

  // Cached DOM / offscreen histogram buffers
  let zoomBtnsCache = null;
  let sampleCanvas = null;
  let sampleCtx = null;
  const rHist = new Uint32Array(256);
  const gHist = new Uint32Array(256);
  const bHist = new Uint32Array(256);
  const lHist = new Uint32Array(256);

  // ─── Pure Testable Zoom / Pan Helpers ───
  function computeViewerZoomScale(mode, viewportW, viewportH, naturalW, naturalH, clientW = 0, clientH = 0) {
    if (mode === 'fit') return 1;
    if (!naturalW || !naturalH || !viewportW || !viewportH) return 1;

    const maxFitW = viewportW * 0.95;
    const maxFitH = viewportH * 0.90;
    const cssBaseScale = Math.min(1, maxFitW / naturalW, maxFitH / naturalH);
    const renderedW = clientW > 0 ? clientW : naturalW * cssBaseScale;
    const renderedH = clientH > 0 ? clientH : naturalH * cssBaseScale;
    const baseScale = renderedW > 0 ? renderedW / naturalW : cssBaseScale;
    if (!isFinite(baseScale) || baseScale <= 0) return 1;

    if (mode === 'fill') {
      const fillRatio = Math.max(maxFitW / renderedW, maxFitH / renderedH);
      return Math.min(8, Math.max(1, fillRatio));
    }
    if (mode === '100') {
      return Math.min(8, Math.max(1, 1 / baseScale));
    }
    if (mode === '200') {
      return Math.min(8, Math.max(1, 2 / baseScale));
    }
    return 1;
  }

  function computeCursorZoomPan(clientX, clientY, centerX, centerY, oldScale, newScale, curPanX, curPanY) {
    if (!oldScale || oldScale <= 0) return { panX: 0, panY: 0 };
    const dx = clientX - centerX;
    const dy = clientY - centerY;
    const ratio = newScale / oldScale;
    return {
      panX: dx - (dx - curPanX) * ratio,
      panY: dy - (dy - curPanY) * ratio,
    };
  }

  function clampViewerPan(curPanX, curPanY, renderedW, renderedH, scale, viewportW, viewportH) {
    if (scale <= 1.001) return { panX: 0, panY: 0 };
    const maxX = Math.max(0, (renderedW * scale - viewportW) / 2);
    const maxY = Math.max(0, (renderedH * scale - viewportH) / 2);
    return {
      panX: Math.max(-maxX, Math.min(maxX, curPanX)),
      panY: Math.max(-maxY, Math.min(maxY, curPanY)),
    };
  }

  function resolveViewerListAndIndex(imageInfo, filteredList, allList) {
    const filtered = Array.isArray(filteredList) ? filteredList : [];
    const idxInFiltered = filtered.findIndex(i => i.path === imageInfo.path);
    if (idxInFiltered >= 0) {
      return { list: filtered.slice(), index: idxInFiltered };
    }
    const all = Array.isArray(allList) ? allList : [];
    const idxInAll = all.findIndex(i => i.path === imageInfo.path);
    if (idxInAll >= 0) {
      return { list: all.slice(), index: idxInAll };
    }
    return { list: [imageInfo], index: 0 };
  }

  function getZoomButtons() {
    if (!zoomBtnsCache) {
      zoomBtnsCache = Array.from(document.querySelectorAll('.viewer-zoom-btn'));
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
    document.getElementById('viewer-clipping-btn')?.addEventListener('click', toggleClippingOverlay);
    document.getElementById('viewer-edit-btn')?.addEventListener('click', () => {
      const currentImg = images[currentIndex];
      if (currentImg && !currentImg.is_video) {
        close();
        App.openEditor(currentImg);
      }
    });

    const viewer = document.getElementById('fullscreen-viewer');
    viewer?.addEventListener('keydown', handleViewerKeyDown);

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
          if (showClippingOverlay) {
            renderClippingOverlay(imgEl);
          }
        }

        imgEl.classList.remove('viewer-fade-in');
        requestAnimationFrame(() => {
          imgEl.classList.add('viewer-fade-in');
        });
      };
    }
  }

  function handleViewerKeyDown(e) {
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
      case 'z':
      case 'Z':
        if (noMod) {
          e.preventDefault();
          toggleZoom(null);
        }
        break;
      case 'j':
      case 'J':
        if (noMod) {
          e.preventDefault();
          toggleClippingOverlay();
        }
        break;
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
      case '6':
      case '7':
      case '8':
      case '9': {
        if (!noMod) break;
        const colorMap = { '6': 'red', '7': 'yellow', '8': 'green', '9': 'blue' };
        e.preventDefault();
        setViewerColorLabel(colorMap[e.key]);
        break;
      }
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
  }

  function open(imageInfo) {
    if (!imageInfo) return;
    const viewer = document.getElementById('fullscreen-viewer');
    if (viewer && !viewer.contains(document.activeElement)) {
      previousFocusedElement = document.activeElement;
    }
    const filtered = typeof Gallery !== 'undefined' && typeof Gallery.getFilteredImages === 'function'
      ? Gallery.getFilteredImages()
      : [];
    const all = typeof Gallery !== 'undefined' && typeof Gallery.getAllImages === 'function'
      ? Gallery.getAllImages()
      : [];
    const resolved = resolveViewerListAndIndex(imageInfo, filtered, all);
    images = resolved.list;
    currentIndex = resolved.index;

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

    clearTimeout(histogramTimer);
    resetZoom();

    const imgEl = document.getElementById('viewer-image');
    const videoEl = document.getElementById('viewer-video');
    const clipOverlay = document.getElementById('viewer-clipping-overlay');
    if (clipOverlay) clipOverlay.classList.add('hidden');

    if (videoEl) {
      videoEl.pause();
      videoEl.src = '';
      videoEl.classList.add('hidden');
    }

    if (img.is_video) {
      imgEl.classList.remove('hidden');
      if (img.thumbnail) {
        imgEl.src = Utils.assetUrl(img.thumbnail);
      } else {
        imgEl.removeAttribute('src');
      }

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

      document.getElementById('viewer-exif').textContent = 'Видео файл (Нажмите Space/Enter или кликните для запуска)';
      const canvas = document.getElementById('viewer-histogram');
      if (canvas) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
    } else {
      document.getElementById('viewer-play-overlay')?.classList.add('hidden');
      imgEl.classList.remove('hidden');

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
    if (typeof Filmstrip !== 'undefined' && typeof Filmstrip.cleanup === 'function') {
      Filmstrip.cleanup();
    }

    const videoEl = document.getElementById('viewer-video');
    if (videoEl) {
      videoEl.pause();
      videoEl.src = '';
    }
    const imgEl = document.getElementById('viewer-image');
    if (imgEl) {
      imgEl.removeAttribute('src');
    }
    document.getElementById('viewer-clipping-overlay')?.classList.add('hidden');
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

    if (currentIndex < images.length - 1 && !images[currentIndex + 1].is_video) {
      preloadPath(images[currentIndex + 1].path);
    }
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
  function getScaleForMode(mode) {
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl || !imgEl.naturalWidth || !imgEl.naturalHeight) return 1;
    return computeViewerZoomScale(
      mode,
      window.innerWidth,
      window.innerHeight,
      imgEl.naturalWidth,
      imgEl.naturalHeight,
      imgEl.clientWidth,
      imgEl.clientHeight
    );
  }

  function toggleZoom(e) {
    const currentImg = images[currentIndex];
    if (currentImg && currentImg.is_video) {
      API.openInSystemPlayer(currentImg.path);
      return;
    }
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    imgEl.style.transition = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)';
    if (zoomScale <= 1.001) {
      let targetScale = getScaleForMode('100');
      if (targetScale <= 1.01) {
        targetScale = getScaleForMode('200');
      }
      if (targetScale <= 1.01) {
        targetScale = 2.0;
      }

      if (e && typeof e.clientX === 'number') {
        const rect = imgEl.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height / 2;
        const nextPan = computeCursorZoomPan(e.clientX, e.clientY, centerX, centerY, zoomScale, targetScale, panX, panY);
        panX = nextPan.panX;
        panY = nextPan.panY;
      } else {
        panX = 0;
        panY = 0;
      }
      zoomScale = targetScale;
      updateTransform();
    } else {
      resetZoom();
    }
  }

  function handleWheelZoom(e) {
    e.preventDefault();
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    imgEl.style.transition = 'none';
    const delta = -e.deltaY;
    const factor = delta > 0 ? 1.15 : 1 / 1.15;
    const oldScale = zoomScale;
    const newScale = Math.min(8, Math.max(1, oldScale * factor));

    if (newScale <= 1.01) {
      resetZoom();
      return;
    }

    // Rect center in unpanned screen coordinates: rect.left + rect.width/2 - panX
    const rect = imgEl.getBoundingClientRect();
    const baseCenterX = rect.left + rect.width / 2 - panX;
    const baseCenterY = rect.top + rect.height / 2 - panY;
    const nextPan = computeCursorZoomPan(e.clientX, e.clientY, baseCenterX, baseCenterY, oldScale, newScale, panX, panY);

    zoomScale = newScale;
    panX = nextPan.panX;
    panY = nextPan.panY;
    updateTransform();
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
  }

  function syncActiveZoomButtons() {
    const btns = getZoomButtons();
    btns.forEach(btn => btn.classList.remove('active'));
    if (zoomScale <= 1.001) {
      document.getElementById('viewer-zoom-fit')?.classList.add('active');
      return;
    }
    const s100 = getScaleForMode('100');
    const s200 = getScaleForMode('200');
    const sFill = getScaleForMode('fill');
    if (s100 > 1.01 && Math.abs(zoomScale - s100) < 0.03) {
      document.getElementById('viewer-zoom-100')?.classList.add('active');
    } else if (s200 > 1.01 && Math.abs(zoomScale - s200) < 0.03) {
      document.getElementById('viewer-zoom-200')?.classList.add('active');
    } else if (sFill > 1.01 && Math.abs(zoomScale - sFill) < 0.03) {
      document.getElementById('viewer-zoom-fill')?.classList.add('active');
    }
  }

  function updateTransform() {
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    const clamped = clampViewerPan(
      panX,
      panY,
      imgEl.clientWidth || window.innerWidth,
      imgEl.clientHeight || window.innerHeight,
      zoomScale,
      window.innerWidth,
      window.innerHeight
    );
    panX = clamped.panX;
    panY = clamped.panY;

    const transformVal = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
    imgEl.style.transform = transformVal;
    imgEl.style.cursor = isPanning ? 'grabbing' : (zoomScale > 1 ? 'grab' : 'default');

    const clipOverlay = document.getElementById('viewer-clipping-overlay');
    if (clipOverlay && !clipOverlay.classList.contains('hidden')) {
      clipOverlay.style.transform = transformVal;
    }

    syncActiveZoomButtons();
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
        target.color_label = img.color_label;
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
    if (typeof Filmstrip !== 'undefined') Filmstrip.update(images, currentIndex);
  }

  function setViewerColorLabel(color) {
    const currentImg = images[currentIndex];
    if (!currentImg) return;
    currentImg.color_label = currentImg.color_label === color ? '' : color;
    persistImageMetadata(currentImg);
    Utils.toast(currentImg.color_label ? `Метка: ${currentImg.color_label}` : 'Метка снята', 'info');
    if (typeof Filmstrip !== 'undefined') Filmstrip.update(images, currentIndex);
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
    if (zoomScale <= 1.01) {
      resetZoom();
    } else {
      updateTransform();
    }
  }

  function zoomTo(mode) {
    const imgEl = document.getElementById('viewer-image');
    if (!imgEl) return;

    imgEl.style.transition = 'transform 180ms cubic-bezier(0.32, 0.72, 0, 1)';
    if (mode === 'fit') {
      resetZoom();
      return;
    }

    if (!imgEl.naturalWidth || !imgEl.naturalHeight) return;
    zoomScale = getScaleForMode(mode);
    panX = 0;
    panY = 0;
    updateTransform();
  }

  function toggleInfoOverlay() {
    const overlay = document.getElementById('viewer-info-overlay');
    if (overlay) {
      overlay.classList.toggle('hidden');
    }
  }

  function toggleClippingOverlay() {
    showClippingOverlay = !showClippingOverlay;
    document.getElementById('viewer-clipping-btn')?.classList.toggle('active', showClippingOverlay);
    const imgEl = document.getElementById('viewer-image');
    if (showClippingOverlay && imgEl) {
      renderClippingOverlay(imgEl);
    } else {
      document.getElementById('viewer-clipping-overlay')?.classList.add('hidden');
    }
  }

  function renderClippingOverlay(imgEl) {
    const canvas = document.getElementById('viewer-clipping-overlay');
    if (!canvas || !showClippingOverlay || !imgEl || !imgEl.naturalWidth || !imgEl.clientWidth) {
      canvas?.classList.add('hidden');
      return;
    }

    const w = Math.min(480, imgEl.clientWidth);
    const h = Math.max(1, Math.round(w * (imgEl.clientHeight / Math.max(1, imgEl.clientWidth))));
    canvas.width = w;
    canvas.height = h;
    canvas.style.width = `${imgEl.clientWidth}px`;
    canvas.style.height = `${imgEl.clientHeight}px`;
    canvas.style.left = `${imgEl.offsetLeft}px`;
    canvas.style.top = `${imgEl.offsetTop}px`;
    canvas.style.transform = imgEl.style.transform || '';

    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    try {
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(imgEl, 0, 0, w, h);
      const imgData = ctx.getImageData(0, 0, w, h);
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i];
        const g = d[i + 1];
        const b = d[i + 2];
        if (r <= 1 && g <= 1 && b <= 1) {
          d[i] = 40;
          d[i + 1] = 115;
          d[i + 2] = 255;
          d[i + 3] = 210;
        } else if (r >= 254 && g >= 254 && b >= 254) {
          d[i] = 255;
          d[i + 1] = 40;
          d[i + 2] = 40;
          d[i + 3] = 210;
        } else {
          d[i + 3] = 0;
        }
      }
      ctx.putImageData(imgData, 0, 0);
      canvas.classList.remove('hidden');
    } catch (_err) {
      canvas.classList.add('hidden');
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
          clippingCont.textContent = '';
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

  return {
    init,
    open,
    close,
    goTo,
    computeViewerZoomScale,
    computeCursorZoomPan,
    clampViewerPan,
    resolveViewerListAndIndex,
  };
})();

if (typeof window !== 'undefined') {
  window.Viewer = Viewer;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Viewer;
}
