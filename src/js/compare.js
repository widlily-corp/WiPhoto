// ═══ Compare Mode Module ═══

const CompareMode = (() => {
  let images = [];
  let leftIndex = -1;
  let rightIndex = -1;
  let activePane = 'right'; // 'left' or 'right'
  let isInitialized = false;
  let leftLoadSeq = 0;
  let rightLoadSeq = 0;
  let renderedLeftPath = '';
  let renderedRightPath = '';

  let zoomScale = 1;
  let panX = 0;
  let panY = 0;
  let isPanning = false;
  let didPanDrag = false;
  let downX = 0;
  let downY = 0;
  let startPanX = 0;
  let startPanY = 0;
  let panRafId = null;
  let isPanListenersAttached = false;
  const DRAG_THRESHOLD_PX = 4;

  function isDragGesture(x1, y1, x2, y2) {
    return Math.hypot(x2 - x1, y2 - y1) > DRAG_THRESHOLD_PX;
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

  function persistCompareMetadata(img) {
    if (!img) return;
    if (typeof API !== 'undefined') {
      if (typeof API.updatePhotoMetadata === 'function') {
        API.updatePhotoMetadata(img.path, img.rating, img.color_label || '', img.flag_status || '', img.tags || []).catch(() => {});
      }
      if (typeof API.writeXmpSidecar === 'function') {
        API.writeXmpSidecar(img.path, img.rating, img.color_label || '', img.flag_status || '', img.tags || [])
          .catch(() => {});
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

  function renderPaneInfo(infoEl, img) {
    if (!infoEl || !img) return;
    infoEl.textContent = '';
    const nameEl = document.createElement('strong');
    nameEl.textContent = img.filename || '';
    infoEl.appendChild(nameEl);
    infoEl.appendChild(document.createElement('br'));
    const ratingStr = img.rating > 0 ? '★'.repeat(img.rating) : 'No Rating';
    const flagStr = img.flag_status === 'picked' ? ' • ✓' : (img.flag_status === 'rejected' ? ' • ✕' : '');
    const labelStr = img.color_label ? ` • ${img.color_label}` : '';
    infoEl.appendChild(document.createTextNode(`${img.camera_model || 'Unknown Camera'} • ${ratingStr}${flagStr}${labelStr}`));
  }

  async function loadCompareImage(el, img, isLeft) {
    if (!el || !img) return;
    const seq = isLeft ? ++leftLoadSeq : ++rightLoadSeq;
    const isCurrent = () => (isLeft ? seq === leftLoadSeq : seq === rightLoadSeq);

    // Clear stale image before loading the new one
    el.removeAttribute('src');
    const fallbackUrl = Utils.assetUrl(img.thumbnail || img.path);
    if (typeof API !== 'undefined' && typeof API.loadFullImage === 'function' && !img.is_video) {
      try {
        const fullPath = await API.loadFullImage(img.path, 3000);
        if (!isCurrent()) return;
        el.src = Utils.assetUrl(fullPath);
        return;
      } catch (_err) {
        if (!isCurrent()) return;
      }
    }
    el.src = fallbackUrl;
  }

  function init() {
    if (isInitialized) return;
    isInitialized = true;

    const viewer = document.getElementById('compare-viewer');
    if (!viewer) return;

    // Global keydown scoped cleanly while compare-viewer is visible
    window.addEventListener('keydown', handleCompareKeyDown);

    // Pane selection clicks (suppressed if user dragged to pan!)
    document.getElementById('compare-left-pane')?.addEventListener('click', () => {
      if (didPanDrag) {
        didPanDrag = false;
        return;
      }
      activePane = 'left';
      updateUI();
    });
    document.getElementById('compare-right-pane')?.addEventListener('click', () => {
      if (didPanDrag) {
        didPanDrag = false;
        return;
      }
      activePane = 'right';
      updateUI();
    });

    // Zoom/Pan
    viewer.addEventListener('wheel', handleWheelZoom, { passive: false });
    viewer.addEventListener('mousedown', startPanning);

    document.getElementById('compare-close')?.addEventListener('click', close);
    document.getElementById('compare-zoom-reset')?.addEventListener('click', resetZoom);
    document.getElementById('compare-swap-btn')?.addEventListener('click', swapPanes);
  }

  function swapPanes() {
    const tmp = leftIndex;
    leftIndex = rightIndex;
    rightIndex = tmp;
    updateUI();
    Utils.toast('Стороны сравнения поменялись местами', 'info');
  }

  function handleCompareKeyDown(e) {
    const viewer = document.getElementById('compare-viewer');
    if (!viewer || viewer.classList.contains('hidden')) return;
    if (document.querySelector('.modal:not(.hidden)')) return;
    const cp = document.getElementById('command-palette');
    if (cp && !cp.classList.contains('hidden')) return;

    const activeEl = document.activeElement;
    if (activeEl && (
      activeEl.tagName === 'INPUT'
      || activeEl.tagName === 'TEXTAREA'
      || activeEl.tagName === 'SELECT'
      || activeEl.isContentEditable
    )) {
      return;
    }

    const noMod = !e.ctrlKey && !e.altKey && !e.metaKey;
    switch (e.key) {
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
      case 'Tab':
        e.preventDefault();
        activePane = activePane === 'left' ? 'right' : 'left';
        updateUI();
        break;
      case 's':
      case 'S':
        if (noMod) {
          e.preventDefault();
          swapPanes();
        }
        break;
      case 'ArrowLeft':
        e.preventDefault();
        prev(e.shiftKey || activePane === 'left');
        break;
      case 'ArrowRight':
        e.preventDefault();
        next(e.shiftKey || activePane === 'left');
        break;
      case '0':
        if (e.ctrlKey && !e.altKey) {
          e.preventDefault();
          resetZoom();
        } else if (noMod) {
          const activeImg = activePane === 'left' ? images[leftIndex] : images[rightIndex];
          if (activeImg) {
            e.preventDefault();
            activeImg.rating = 0;
            persistCompareMetadata(activeImg);
            Utils.toast(`Рейтинг сброшен (${activePane === 'left' ? 'Слева' : 'Справа'})`, 'info');
            updateUI();
          }
        }
        break;
      case '+':
      case '=':
        e.preventDefault();
        zoomScale = Math.min(8, zoomScale * 1.25);
        updateTransform();
        break;
      case '-':
        e.preventDefault();
        zoomScale = Math.max(1, zoomScale / 1.25);
        if (zoomScale <= 1) resetZoom();
        else updateTransform();
        break;
      case '1':
      case '2':
      case '3':
      case '4':
      case '5': {
        if (!noMod) break;
        const activeImg = activePane === 'left' ? images[leftIndex] : images[rightIndex];
        if (activeImg) {
          e.preventDefault();
          const rating = parseInt(e.key, 10);
          activeImg.rating = rating;
          persistCompareMetadata(activeImg);
          Utils.toast(`Рейтинг: ${rating}★ (${activePane === 'left' ? 'Слева' : 'Справа'})`, 'info');
          updateUI();
        }
        break;
      }
      case '6':
      case '7':
      case '8':
      case '9': {
        if (!noMod) break;
        const colorMap = { '6': 'red', '7': 'yellow', '8': 'green', '9': 'blue' };
        const activeImg = activePane === 'left' ? images[leftIndex] : images[rightIndex];
        if (activeImg) {
          e.preventDefault();
          const c = colorMap[e.key];
          activeImg.color_label = activeImg.color_label === c ? '' : c;
          persistCompareMetadata(activeImg);
          Utils.toast(activeImg.color_label ? `Метка: ${activeImg.color_label}` : 'Метка снята', 'info');
          updateUI();
        }
        break;
      }
      case 'p':
      case 'P':
      case 'x':
      case 'X':
      case 'u':
      case 'U': {
        if (!noMod) break;
        const activeImg = activePane === 'left' ? images[leftIndex] : images[rightIndex];
        if (activeImg) {
          e.preventDefault();
          const flag = e.key.toLowerCase() === 'p' ? 'picked' : (e.key.toLowerCase() === 'x' ? 'rejected' : '');
          activeImg.flag_status = flag;
          persistCompareMetadata(activeImg);
          const flagName = flag === 'picked' ? 'Выбранные' : (flag === 'rejected' ? 'Отклонённые' : 'снят');
          Utils.toast(`Флаг: ${flagName} (${activePane === 'left' ? 'Слева' : 'Справа'})`, 'info');
          updateUI();
        }
        break;
      }
    }
  }

  function open(imgList, leftPath, rightPath) {
    images = Array.isArray(imgList) ? imgList.slice() : [];
    leftIndex = images.findIndex(i => i.path === leftPath);
    rightIndex = images.findIndex(i => i.path === rightPath);

    if (leftIndex < 0) leftIndex = 0;
    if (rightIndex < 0) rightIndex = Math.min(1, Math.max(0, images.length - 1));
    renderedLeftPath = '';
    renderedRightPath = '';

    const fsv = document.getElementById('fullscreen-viewer');
    if (fsv) fsv.classList.add('hidden');

    const viewer = document.getElementById('compare-viewer');
    if (viewer) {
      viewer.classList.remove('hidden');
      viewer.setAttribute('tabindex', '0');
      viewer.focus();
    }

    resetZoom();
    updateUI();
  }

  function close() {
    leftLoadSeq++;
    rightLoadSeq++;
    renderedLeftPath = '';
    renderedRightPath = '';
    didPanDrag = false;
    if (panRafId !== null) {
      cancelAnimationFrame(panRafId);
      panRafId = null;
    }
    stopPanning();
    detachPanListeners();

    const viewer = document.getElementById('compare-viewer');
    if (viewer) {
      viewer.classList.add('hidden');
      viewer.style.cursor = '';
    }
    const leftEl = document.getElementById('compare-left-img');
    const rightEl = document.getElementById('compare-right-img');
    if (leftEl) leftEl.removeAttribute('src');
    if (rightEl) rightEl.removeAttribute('src');
    resetZoom();
  }

  function updateUI() {
    const leftImg = images[leftIndex];
    const rightImg = images[rightIndex];

    const leftEl = document.getElementById('compare-left-img');
    const rightEl = document.getElementById('compare-right-img');

    const leftPane = document.getElementById('compare-left-pane') || leftEl?.parentElement;
    const rightPane = document.getElementById('compare-right-pane') || rightEl?.parentElement;
    if (leftPane) leftPane.classList.toggle('is-active', activePane === 'left');
    if (rightPane) rightPane.classList.toggle('is-active', activePane === 'right');

    if (leftImg && leftEl) {
      renderPaneInfo(document.getElementById('compare-left-info'), leftImg);
      if (leftImg.path !== renderedLeftPath) {
        renderedLeftPath = leftImg.path;
        loadCompareImage(leftEl, leftImg, true);
      }
    }
    if (rightImg && rightEl) {
      renderPaneInfo(document.getElementById('compare-right-info'), rightImg);
      if (rightImg.path !== renderedRightPath) {
        renderedRightPath = rightImg.path;
        loadCompareImage(rightEl, rightImg, false);
      }
    }

    updateTransform();
  }

  function prev(shiftKey) {
    if (shiftKey) {
      if (leftIndex > 0) leftIndex--;
    } else {
      if (rightIndex > 0) rightIndex--;
    }
    updateUI();
  }

  function next(shiftKey) {
    if (shiftKey) {
      if (leftIndex < images.length - 1) leftIndex++;
    } else {
      if (rightIndex < images.length - 1) rightIndex++;
    }
    updateUI();
  }

  function handleWheelZoom(e) {
    e.preventDefault();
    const delta = -e.deltaY;
    const factor = delta > 0 ? 1.15 : 1 / 1.15;
    zoomScale = Math.min(8, Math.max(1, zoomScale * factor));
    if (zoomScale <= 1.01) {
      resetZoom();
    } else {
      updateTransform();
    }
  }

  function startPanning(e) {
    if (zoomScale <= 1) return;
    if (e.target.closest('.viewer-toolbar')) return;
    e.preventDefault();
    isPanning = true;
    didPanDrag = false;
    downX = e.clientX;
    downY = e.clientY;
    startPanX = e.clientX - panX;
    startPanY = e.clientY - panY;
    attachPanListeners();
    const viewer = document.getElementById('compare-viewer');
    if (viewer) viewer.style.cursor = 'grabbing';
  }

  function handlePanning(e) {
    if (!isPanning) return;
    if (!didPanDrag && isDragGesture(downX, downY, e.clientX, e.clientY)) {
      didPanDrag = true;
    }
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
      const viewer = document.getElementById('compare-viewer');
      if (viewer) viewer.style.cursor = zoomScale > 1 ? 'grab' : '';
      // Reset didPanDrag on next tick in case mouseup wasn't followed by a click
      setTimeout(() => { didPanDrag = false; }, 0);
    }
  }

  function resetZoom() {
    zoomScale = 1;
    panX = 0;
    panY = 0;
    updateTransform();
  }

  function updateTransform() {
    const leftEl = document.getElementById('compare-left-img');
    const rightEl = document.getElementById('compare-right-img');
    const transformStr = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
    if (leftEl) leftEl.style.transform = transformStr;
    if (rightEl) rightEl.style.transform = transformStr;
  }

  return {
    init,
    open,
    close,
    isDragGesture,
    DRAG_THRESHOLD_PX,
  };
})();

if (typeof window !== 'undefined') {
  window.CompareMode = CompareMode;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = CompareMode;
}
