// ═══ Timeline Module ═══

const Timeline = (() => {
  const container = () => document.getElementById('timeline-container');
  let renderedImages = [];
  let activeThumbEl = null;
  let renderToken = 0;
  let thumbObserver = null;
  let isInitialized = false;

  function init() {
    if (isInitialized) return;
    isInitialized = true;

    const parent = container();
    if (!parent) return;

    if (typeof IntersectionObserver !== 'undefined') {
      thumbObserver = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (!entry.isIntersecting) return;
          const thumb = entry.target;
          thumbObserver.unobserve(thumb);
          const idx = parseInt(thumb.dataset.index, 10);
          const img = !isNaN(idx) ? renderedImages[idx] : null;
          if (!img) return;
          loadTimelineThumb(thumb, img, renderToken);
        });
      }, {
        root: parent,
        rootMargin: '250px 0px',
      });
    }

    // Event delegation for click and dblclick
    parent.addEventListener('click', (e) => {
      const thumb = e.target.closest('.timeline-thumb');
      if (!thumb) return;
      const idx = parseInt(thumb.dataset.index, 10);
      const img = !isNaN(idx) ? renderedImages[idx] : null;
      if (!img) return;

      if (activeThumbEl && activeThumbEl !== thumb) {
        activeThumbEl.style.outline = 'none';
      }
      thumb.style.outline = '2px solid var(--accent-primary)';
      activeThumbEl = thumb;

      if (typeof Sidebar !== 'undefined') {
        Sidebar.showPreview(img);
      }
      const statusEl = document.getElementById('status-text');
      if (statusEl) {
        statusEl.textContent = `Временная шкала │ ${img.filename} │ ${Utils.formatSize(img.file_size)}`;
      }
    });

    parent.addEventListener('dblclick', (e) => {
      const thumb = e.target.closest('.timeline-thumb');
      if (!thumb) return;
      const idx = parseInt(thumb.dataset.index, 10);
      const img = !isNaN(idx) ? renderedImages[idx] : null;
      if (img && typeof Viewer !== 'undefined') {
        Viewer.open(img);
      }
    });
  }

  function showTimelinePlaceholder(thumb, imgEl, label) {
    imgEl.style.display = 'none';
    let ph = thumb.querySelector('.thumb-placeholder');
    if (!ph) {
      ph = Utils.el('div', { className: 'thumb-placeholder' }, [
        Utils.el('span', { className: 'thumb-placeholder-text', textContent: label })
      ]);
      thumb.appendChild(ph);
    } else {
      ph.style.display = 'flex';
    }
  }

  function loadTimelineThumb(thumb, img, token) {
    const imgEl = thumb.querySelector('img');
    if (!imgEl) return;
    const expectedPath = img.path;
    const fallbackText = img.is_raw ? 'RAW' : (img.is_video ? 'VIDEO' : 'NO PREVIEW');
    let fallbackAttempted = false;
    let retryThumbAttempted = false;

    const fetchOnDemand = () => {
      if (retryThumbAttempted || !expectedPath || typeof API === 'undefined' || typeof API.getThumbnail !== 'function') {
        showTimelinePlaceholder(thumb, imgEl, fallbackText);
        return;
      }
      retryThumbAttempted = true;
      API.getThumbnail(expectedPath)
        .then(thumbPath => {
          if (token !== renderToken || thumb.dataset.path !== expectedPath) return;
          if (thumbPath) {
            img.thumbnail = thumbPath;
            imgEl.style.display = 'block';
            const ph = thumb.querySelector('.thumb-placeholder');
            if (ph) ph.style.display = 'none';
            imgEl.src = Utils.assetUrl(thumbPath);
          } else {
            showTimelinePlaceholder(thumb, imgEl, fallbackText);
          }
        })
        .catch(() => {
          if (token === renderToken && thumb.dataset.path === expectedPath) {
            showTimelinePlaceholder(thumb, imgEl, fallbackText);
          }
        });
    };

    imgEl.onload = () => {
      if (token !== renderToken || thumb.dataset.path !== expectedPath) return;
      imgEl.style.display = 'block';
      const ph = thumb.querySelector('.thumb-placeholder');
      if (ph) ph.style.display = 'none';
    };

    imgEl.onerror = () => {
      if (token !== renderToken || thumb.dataset.path !== expectedPath) return;
      if (!fallbackAttempted && !img.is_raw && !img.is_video && expectedPath) {
        fallbackAttempted = true;
        const directUrl = Utils.assetUrl(expectedPath);
        if (directUrl && imgEl.src !== directUrl) {
          imgEl.src = directUrl;
          return;
        }
      }
      fetchOnDemand();
    };

    const targetSrc = (img.thumbnail && img.thumbnail.trim() !== '')
      ? img.thumbnail
      : (!img.is_raw && !img.is_video ? img.path : '');

    if (targetSrc) {
      imgEl.src = Utils.assetUrl(targetSrc);
    } else if (expectedPath) {
      showTimelinePlaceholder(thumb, imgEl, fallbackText);
      fetchOnDemand();
    } else {
      showTimelinePlaceholder(thumb, imgEl, fallbackText);
    }
  }

  function render() {
    init();
    const parent = container();
    if (!parent) return;

    const token = ++renderToken;
    if (thumbObserver) thumbObserver.disconnect();
    activeThumbEl = null;
    parent.innerHTML = '';

    const images = Gallery.getFilteredImages();
    renderedImages = images;

    if (images.length === 0) {
      parent.innerHTML = `
        <div class="gallery-empty">
          <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1" opacity="0.3">
            <rect x="3" y="3" width="18" height="18" rx="2"/>
            <circle cx="8.5" cy="8.5" r="1.5"/>
            <polyline points="21 15 16 10 5 21"/>
          </svg>
          <p>Нет файлов для отображения</p>
        </div>
      `;
      return;
    }

    // Group images by year and month
    const groups = {};
    images.forEach((img, idx) => {
      let year = 'Без даты';
      let monthKey = '00';
      let monthName = 'Без даты';

      const date = Utils.parseExifDate(img.date_taken);
      if (date) {
        year = date.getFullYear().toString();
        const mVal = date.getMonth();
        monthKey = mVal.toString().padStart(2, '0');
        monthName = date.toLocaleDateString('ru-RU', { month: 'long' });
      }

      if (!groups[year]) groups[year] = {};
      if (!groups[year][monthKey]) groups[year][monthKey] = { name: monthName, items: [] };
      groups[year][monthKey].items.push({ img, idx });
    });

    const sortedYears = Object.keys(groups).sort((a, b) => {
      if (a === 'Без даты') return 1;
      if (b === 'Без даты') return -1;
      return b.localeCompare(a);
    });

    // Build month render tasks so large libraries render incrementally without freezing UI
    const monthTasks = [];
    sortedYears.forEach(year => {
      const yearDiv = Utils.el('div', { className: 'timeline-year' });
      const yearTitle = Utils.el('div', { className: 'timeline-year-title', textContent: year });
      yearDiv.appendChild(yearTitle);
      parent.appendChild(yearDiv);

      const months = groups[year];
      const sortedMonths = Object.keys(months).sort((a, b) => b.localeCompare(a));
      sortedMonths.forEach(mKey => {
        const monthInfo = months[mKey];
        const monthDiv = Utils.el('div', { className: 'timeline-month' });
        const monthTitle = Utils.el('div', {
          className: 'timeline-month-title',
          textContent: monthInfo.name.toUpperCase(),
        });
        const grid = Utils.el('div', { className: 'timeline-month-grid' });
        monthDiv.appendChild(monthTitle);
        monthDiv.appendChild(grid);
        yearDiv.appendChild(monthDiv);

        monthTasks.push({ grid, items: monthInfo.items, offset: 0 });
      });
    });

    let taskIdx = 0;
    const CHUNK_SIZE = 120;

    function processChunk() {
      if (token !== renderToken) return;
      let count = 0;

      while (taskIdx < monthTasks.length && count < CHUNK_SIZE) {
        const task = monthTasks[taskIdx];
        const frag = document.createDocumentFragment();

        while (task.offset < task.items.length && count < CHUNK_SIZE) {
          const { img, idx } = task.items[task.offset++];
          const thumb = Utils.el('div', {
            className: 'timeline-thumb',
            'data-index': String(idx),
            'data-path': img.path || '',
            'data-tooltip': img.filename || '',
          });

          const imgEl = Utils.el('img', {
            alt: img.filename || '',
            loading: 'lazy',
          });
          thumb.appendChild(imgEl);

          if (thumbObserver) {
            thumbObserver.observe(thumb);
          } else {
            loadTimelineThumb(thumb, img, token);
          }

          frag.appendChild(thumb);
          count++;
        }

        task.grid.appendChild(frag);
        if (task.offset >= task.items.length) {
          taskIdx++;
        }
      }

      if (taskIdx < monthTasks.length) {
        requestAnimationFrame(processChunk);
      }
    }

    processChunk();
  }

  return { init, render };
})();

window.Timeline = Timeline;
