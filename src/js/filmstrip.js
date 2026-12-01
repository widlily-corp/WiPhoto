const Filmstrip = (() => {
  let images = [];
  let currentIndex = -1;
  let hideTimeout = null;
  let scrollTimeout = null;
  let renderToken = 0;
  let isInitialized = false;

  function init() {
    if (isInitialized) return;
    isInitialized = true;
    const container = document.getElementById('filmstrip-container');
    if (!container) return;

    // Mouse move logic to unhide (throttled)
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
    
    // Support horizontal scroll with wheel
    container.addEventListener('wheel', (e) => {
      e.preventDefault();
      container.scrollLeft += e.deltaY;
    }, { passive: false });

    // Event delegation for thumbnail click
    container.addEventListener('click', (e) => {
      const thumb = e.target.closest('.filmstrip-thumb');
      if (!thumb) return;
      const idx = parseInt(thumb.dataset.index, 10);
      if (!isNaN(idx) && images[idx] && typeof Viewer !== 'undefined') {
        Viewer.open(images[idx]);
      }
    });
  }

  function update(imgList, currentIdx) {
    images = imgList;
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

  function loadFilmstripThumb(thumb, img, token) {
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
          if (token !== renderToken || thumb.dataset.path !== expectedPath) return;
          if (thumbPath) {
            img.thumbnail = thumbPath;
            thumb.src = Utils.assetUrl(thumbPath);
          }
        })
        .catch(() => {});
    };

    thumb.onerror = () => {
      if (token !== renderToken || thumb.dataset.path !== expectedPath) return;
      if (!fallbackAttempted && !img.is_raw && !img.is_video && expectedPath) {
        fallbackAttempted = true;
        const directUrl = Utils.assetUrl(expectedPath);
        if (directUrl && thumb.src !== directUrl) {
          thumb.src = directUrl;
          return;
        }
      }
      fetchOnDemand();
    };

    const targetSrc = (img.thumbnail && img.thumbnail.trim() !== '')
      ? img.thumbnail
      : (!img.is_raw && !img.is_video ? img.path : '');

    if (targetSrc) {
      thumb.src = Utils.assetUrl(targetSrc);
    } else if (expectedPath) {
      fetchOnDemand();
    }
  }

  function render() {
    const container = document.getElementById('filmstrip-container');
    if (!container) return;

    const token = ++renderToken;
    clearTimeout(scrollTimeout);

    container.innerHTML = '';
    if (images.length === 0) return;

    const start = Math.max(0, currentIndex - 10);
    const end = Math.min(images.length - 1, currentIndex + 10);
    const fragment = document.createDocumentFragment();

    for (let i = start; i <= end; i++) {
      const img = images[i];
      const thumb = document.createElement('img');
      thumb.className = `filmstrip-thumb ${i === currentIndex ? 'active' : ''}`;
      thumb.alt = img.filename || '';
      thumb.dataset.index = i;
      thumb.dataset.path = img.path || '';
      loadFilmstripThumb(thumb, img, token);
      fragment.appendChild(thumb);
    }

    container.appendChild(fragment);

    // Auto-scroll to center active thumb
    scrollTimeout = setTimeout(() => {
      if (token !== renderToken) return;
      const activeThumb = container.querySelector('.filmstrip-thumb.active');
      if (activeThumb) {
        const centerPos = activeThumb.offsetLeft - (container.offsetWidth / 2) + (activeThumb.offsetWidth / 2);
        container.scrollTo({ left: centerPos, behavior: 'smooth' });
      }
    }, 50);
  }

  return { init, update, toggle };
})();

window.Filmstrip = Filmstrip;
