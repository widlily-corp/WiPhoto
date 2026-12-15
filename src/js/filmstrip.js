// ═══ Filmstrip Module (Pooled / In-place DOM Updates) ═══

const Filmstrip = (() => {
  let images = [];
  let currentIndex = -1;
  let hideTimeout = null;
  let scrollTimeout = null;
  let renderToken = 0;
  let isInitialized = false;
  let lastImagesSig = '';
  const nodePoolByIndex = new Map(); // index -> wrapper element
  const WINDOW_RADIUS = 10;

  function init() {
    if (isInitialized) return;
    isInitialized = true;
    const container = document.getElementById('filmstrip-container');
    if (!container) return;

    const viewer = document.getElementById('fullscreen-viewer');
    if (viewer) {
      let lastMove = 0;
      viewer.addEventListener('mousemove', (e) => {
        const now = Date.now();
        if (now - lastMove < 80) return;
        lastMove = now;
        if (window.innerHeight - e.clientY < 150) {
          show();
        } else {
          startAutoHide();
        }
      });
    }

    container.addEventListener('mouseenter', () => {
      clearTimeout(hideTimeout);
      container.classList.remove('hidden');
    });

    container.addEventListener('mouseleave', () => {
      startAutoHide();
    });

    container.addEventListener('wheel', (e) => {
      e.preventDefault();
      container.scrollLeft += e.deltaY;
    }, { passive: false });

    container.addEventListener('click', (e) => {
      const thumbWrap = e.target.closest('.filmstrip-thumb-wrap');
      if (!thumbWrap) return;
      const idx = parseInt(thumbWrap.dataset.index, 10);
      if (!isNaN(idx) && images[idx] && typeof Viewer !== 'undefined') {
        if (typeof Viewer.goTo === 'function') {
          Viewer.goTo(idx);
        } else {
          Viewer.open(images[idx]);
        }
      }
    });
  }

  function getListSignature(imgList) {
    if (!Array.isArray(imgList) || imgList.length === 0) return '';
    return `${imgList.length}:${imgList[0]?.path || ''}:${imgList[imgList.length - 1]?.path || ''}`;
  }

  function update(imgList, currentIdx) {
    images = Array.isArray(imgList) ? imgList : [];
    currentIndex = currentIdx;
    render();
    show();
    startAutoHide();
  }

  function toggle() {
    const container = document.getElementById('filmstrip-container');
    if (container) {
      if (container.classList.contains('hidden')) {
        show();
        startAutoHide();
      } else {
        container.classList.add('hidden');
        clearTimeout(hideTimeout);
      }
    }
  }

  function show() {
    const container = document.getElementById('filmstrip-container');
    if (container) container.classList.remove('hidden');
  }

  function startAutoHide() {
    clearTimeout(hideTimeout);
    hideTimeout = setTimeout(() => {
      const container = document.getElementById('filmstrip-container');
      if (container) container.classList.add('hidden');
    }, 3000);
  }

  function cleanup() {
    clearTimeout(hideTimeout);
    hideTimeout = null;
    clearTimeout(scrollTimeout);
    scrollTimeout = null;
  }

  function loadFilmstripThumb(thumbImg, img, token) {
    const expectedPath = img.path;
    let fallbackAttempted = false;
    let retryThumbAttempted = false;

    const fetchOnDemand = () => {
      if (retryThumbAttempted || !expectedPath || typeof API === 'undefined' || typeof API.getThumbnail !== 'function') {
        return;
      }
      retryThumbAttempted = true;
      API.getThumbnail(expectedPath)
        .then(thumbPath => {
          if (token !== renderToken || thumbImg.dataset.path !== expectedPath) return;
          if (thumbPath) {
            img.thumbnail = thumbPath;
            thumbImg.src = Utils.assetUrl(thumbPath);
          }
        })
        .catch(() => {});
    };

    thumbImg.onerror = () => {
      if (token !== renderToken || thumbImg.dataset.path !== expectedPath) return;
      if (!fallbackAttempted && !img.is_raw && !img.is_video && expectedPath) {
        fallbackAttempted = true;
        const directUrl = Utils.assetUrl(expectedPath);
        if (directUrl && thumbImg.src !== directUrl) {
          thumbImg.src = directUrl;
          return;
        }
      }
      fetchOnDemand();
    };

    const targetSrc = (img.thumbnail && img.thumbnail.trim() !== '')
      ? img.thumbnail
      : (!img.is_raw && !img.is_video ? img.path : '');

    if (targetSrc) {
      const url = Utils.assetUrl(targetSrc);
      if (thumbImg.src !== url) thumbImg.src = url;
    } else if (expectedPath) {
      fetchOnDemand();
    }
  }

  function createThumbNode(idx, img, token) {
    const wrap = document.createElement('div');
    wrap.className = 'filmstrip-thumb-wrap';
    wrap.dataset.index = String(idx);
    wrap.dataset.path = img.path || '';

    const thumb = document.createElement('img');
    thumb.className = 'filmstrip-thumb';
    thumb.alt = img.filename || '';
    thumb.dataset.path = img.path || '';
    loadFilmstripThumb(thumb, img, token);

    const badgeRow = document.createElement('div');
    badgeRow.className = 'filmstrip-badge-row';

    const ratingSpan = document.createElement('span');
    ratingSpan.className = 'filmstrip-rating';

    const rightBadges = document.createElement('span');
    rightBadges.style.display = 'inline-flex';
    rightBadges.style.alignItems = 'center';
    rightBadges.style.gap = '2px';

    const flagSpan = document.createElement('span');
    flagSpan.className = 'filmstrip-flag';

    const labelDot = document.createElement('span');
    labelDot.className = 'filmstrip-label-dot';

    rightBadges.appendChild(flagSpan);
    rightBadges.appendChild(labelDot);
    badgeRow.appendChild(ratingSpan);
    badgeRow.appendChild(rightBadges);

    wrap.appendChild(thumb);
    wrap.appendChild(badgeRow);
    updateNodeBadges(wrap, img, idx === currentIndex);
    return wrap;
  }

  function updateNodeBadges(wrap, img, isActive) {
    wrap.classList.toggle('active', Boolean(isActive));

    const ratingSpan = wrap.querySelector('.filmstrip-rating');
    if (ratingSpan) {
      ratingSpan.textContent = img.rating > 0 ? '★'.repeat(img.rating) : '';
    }

    const flagSpan = wrap.querySelector('.filmstrip-flag');
    if (flagSpan) {
      if (img.flag_status === 'picked') {
        flagSpan.textContent = '✓';
        flagSpan.className = 'filmstrip-flag picked';
      } else if (img.flag_status === 'rejected') {
        flagSpan.textContent = '✕';
        flagSpan.className = 'filmstrip-flag rejected';
      } else {
        flagSpan.textContent = '';
        flagSpan.className = 'filmstrip-flag';
      }
    }

    const labelDot = wrap.querySelector('.filmstrip-label-dot');
    if (labelDot) {
      if (img.color_label) {
        labelDot.className = `filmstrip-label-dot ${img.color_label}`;
        labelDot.style.display = 'inline-block';
      } else {
        labelDot.className = 'filmstrip-label-dot';
        labelDot.style.display = 'none';
      }
    }
  }

  function render() {
    const container = document.getElementById('filmstrip-container');
    if (!container) return;

    const token = ++renderToken;
    clearTimeout(scrollTimeout);

    if (images.length === 0) {
      container.textContent = '';
      nodePoolByIndex.clear();
      lastImagesSig = '';
      return;
    }

    const sig = getListSignature(images);
    if (sig !== lastImagesSig) {
      container.textContent = '';
      nodePoolByIndex.clear();
      lastImagesSig = sig;
    }

    const start = Math.max(0, currentIndex - WINDOW_RADIUS);
    const end = Math.min(images.length - 1, currentIndex + WINDOW_RADIUS);

    // Remove out-of-window nodes without touching in-window loaded <img> nodes
    for (const [idx, node] of nodePoolByIndex.entries()) {
      if (idx < start || idx > end || node.dataset.path !== (images[idx]?.path || '')) {
        node.remove();
        nodePoolByIndex.delete(idx);
      }
    }

    // Ensure all [start..end] nodes exist in order
    for (let i = start; i <= end; i++) {
      const img = images[i];
      let node = nodePoolByIndex.get(i);
      if (!node) {
        node = createThumbNode(i, img, token);
        nodePoolByIndex.set(i, node);
      } else {
        updateNodeBadges(node, img, i === currentIndex);
      }

      // Maintain DOM order incrementally
      const expectedAtPos = container.children[i - start];
      if (expectedAtPos !== node) {
        container.insertBefore(node, expectedAtPos || null);
      }
    }

    scrollTimeout = setTimeout(() => {
      if (token !== renderToken) return;
      const activeThumb = nodePoolByIndex.get(currentIndex);
      if (activeThumb && typeof container.scrollTo === 'function') {
        const centerPos = activeThumb.offsetLeft - (container.offsetWidth / 2) + (activeThumb.offsetWidth / 2);
        container.scrollTo({ left: centerPos, behavior: 'smooth' });
      }
    }, 50);
  }

  return { init, update, toggle, cleanup };
})();

if (typeof window !== 'undefined') {
  window.Filmstrip = Filmstrip;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Filmstrip;
}
