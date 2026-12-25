// ═══ Gallery Module ═══
// v4.0 — Lightroom Library Pro: Composable Filters, Fast Culling, Quick Collection, Survey Mode

const Gallery = (() => {
  const QUICK_COLLECTION_KEY = 'wiphoto_quick_collection';
  const DEVELOP_CLIPBOARD_KEY = 'wiphoto_develop_clipboard';

  let allImages = [];
  let filteredImages = [];
  let selectedPaths = new Set();
  let lastSelectedIndex = -1;
  let selectionAnchorIndex = -1;

  // Composable filter & sort state
  const filterState = {
    collection: 'all', // all | best | duplicates | faces | videos | raw | gps | rated | quick
    flag: 'all',       // all | picked | unflagged | rejected
    minRating: 0,      // 0..5
    colorLabels: new Set(), // red | yellow | green | blue | purple
    mediaType: 'all',  // all | photo | raw | video | edited
    camera: '',
    lens: '',
    iso: '',
    folder: '',
    tag: '',
  };

  let currentSort = 'name';
  let sortDir = 1; // 1 = asc, -1 = desc
  let searchQuery = '';
  let thumbSize = 180;
  let duplicateGroups = [];
  let semanticPathScoreMap = null; // Map<path, score> for CLIP semantic search
  let cachedFilteredBytes = 0;

  let scanRefreshTimer = null;
  let lastStatsRefreshAt = 0;
  let filterRequestId = 0;

  let autoAdvance = false;
  let quickCollectionPaths = loadQuickCollection();
  let developClipboard = loadDevelopClipboard();
  let pendingRenameImg = null;
  let isSingleRenameBound = false;

  function loadQuickCollection() {
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(QUICK_COLLECTION_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) return new Set(parsed);
        }
      }
    } catch (_err) {
      // ignore storage errors
    }
    return new Set();
  }

  function saveQuickCollection() {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(QUICK_COLLECTION_KEY, JSON.stringify(Array.from(quickCollectionPaths)));
      }
    } catch (_err) {
      // ignore storage errors
    }
  }

  function loadDevelopClipboard() {
    try {
      if (typeof localStorage !== 'undefined') {
        return localStorage.getItem(DEVELOP_CLIPBOARD_KEY) || null;
      }
    } catch (_err) {
      // ignore
    }
    return null;
  }

  function saveDevelopClipboard(json) {
    developClipboard = json || null;
    try {
      if (typeof localStorage !== 'undefined') {
        if (developClipboard) localStorage.setItem(DEVELOP_CLIPBOARD_KEY, developClipboard);
        else localStorage.removeItem(DEVELOP_CLIPBOARD_KEY);
      }
    } catch (_err) {
      // ignore
    }
  }

  function hasDevelopEdits(img) {
    if (!img) return false;
    if (img.has_edits) return true;
    const ds = img.develop_settings;
    if (!ds || typeof ds !== 'string') return false;
    const trimmed = ds.trim();
    return trimmed !== '' && trimmed !== '{}' && trimmed !== '[]' && trimmed !== 'null';
  }

  function matchesIsoBucket(isoVal, isoFilter) {
    if (!isoFilter) return true;
    const iso = Number(isoVal) || 0;
    if (isoFilter === 'low') return iso > 0 && iso <= 200;
    if (isoFilter === 'mid') return iso > 200 && iso <= 800;
    if (isoFilter === 'high') return iso > 800 && iso <= 3200;
    if (isoFilter === 'vhigh') return iso > 3200;
    return String(iso) === String(isoFilter);
  }

  function showCullFeedback(msg, accentColor = '') {
    if (typeof Utils !== 'undefined' && typeof Utils.hudPill === 'function') {
      Utils.hudPill(msg, accentColor);
    } else if (typeof Utils !== 'undefined' && typeof Utils.toast === 'function') {
      Utils.toast(msg, 'info');
    }
  }

  async function persistPhotoMetadata(img, historyEntry = null) {
    if (!img || !img.path || typeof API === 'undefined') return;
    const rating = Number(img.rating) || 0;
    const colorLabel = img.color_label || '';
    const flagStatus = img.flag_status || '';
    const tags = Array.isArray(img.tags) ? img.tags : [];
    const tasks = [];
    if (typeof API.updatePhotoMetadata === 'function') {
      tasks.push(
        Promise.resolve(API.updatePhotoMetadata(img.path, rating, colorLabel, flagStatus, tags))
          .catch(err => Logger.error('Gallery', 'Failed to update SQLite metadata:', err))
      );
    }
    if (typeof API.writeXmpSidecar === 'function') {
      tasks.push(
        Promise.resolve(API.writeXmpSidecar(img.path, rating, colorLabel, flagStatus, tags, historyEntry))
          .catch(err => Logger.error('Gallery', 'Failed to write XMP sidecar:', err))
      );
    }
    await Promise.all(tasks);
  }

  // Deduplicated bounded-concurrency thumbnail fetch queue
  const MAX_CONCURRENT_THUMBS = 6;
  const thumbQueue = [];
  const inFlightThumbs = new Map();
  let activeThumbFetches = 0;

  function pumpThumbQueue() {
    while (activeThumbFetches < MAX_CONCURRENT_THUMBS && thumbQueue.length > 0) {
      const task = thumbQueue.shift();
      const stillVisible = Array.from(task.cards).some(c => c && c.dataset && c.dataset.path === task.path);
      if (!stillVisible) {
        inFlightThumbs.delete(task.path);
        task.resolve(null);
        continue;
      }

      activeThumbFetches++;
      API.getThumbnail(task.path)
        .then(res => task.resolve(res))
        .catch(err => task.reject(err))
        .finally(() => {
          activeThumbFetches--;
          inFlightThumbs.delete(task.path);
          pumpThumbQueue();
        });
    }
  }

  function requestThumbnail(path, card) {
    if (!path || typeof API === 'undefined' || typeof API.getThumbnail !== 'function') {
      return Promise.resolve(null);
    }
    if (inFlightThumbs.has(path)) {
      const existing = inFlightThumbs.get(path);
      if (card) existing.cards.add(card);
      return existing.promise;
    }

    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });
    const entry = {
      path,
      cards: new Set(card ? [card] : []),
      promise,
      resolve: resolveFn,
      reject: rejectFn,
    };
    inFlightThumbs.set(path, entry);
    thumbQueue.push(entry);
    pumpThumbQueue();
    return promise;
  }

  const grid = () => document.getElementById('gallery-grid');
  const emptyState = () => document.getElementById('gallery-empty');

  function syncLeftSidebarActive() {
    if (typeof Sidebar !== 'undefined' && typeof Sidebar.clearLeftNavActive === 'function') {
      Sidebar.clearLeftNavActive();
    } else {
      document.querySelectorAll('.filter-btn.active, .collection-btn.active, .folder-tree-item.active').forEach(el => {
        el.classList.remove('active');
      });
    }

    if (filterState.folder) {
      document.querySelectorAll('.folder-tree-item').forEach(item => {
        if (item.dataset.path === filterState.folder) item.classList.add('active');
      });
      return;
    }

    if (filterState.collection === 'all' && filterState.flag === 'all') {
      document.querySelector('.filter-btn[data-filter="all"]')?.classList.add('active');
    } else if (filterState.flag === 'picked' && filterState.collection === 'all') {
      document.querySelector('.filter-btn[data-filter="picked"]')?.classList.add('active');
    } else if (filterState.flag === 'rejected' && filterState.collection === 'all') {
      document.querySelector('.filter-btn[data-filter="rejected"]')?.classList.add('active');
    } else if (filterState.collection === 'best' || filterState.collection === 'duplicates') {
      document.querySelector(`.filter-btn[data-filter="${filterState.collection}"]`)?.classList.add('active');
    } else if (filterState.collection !== 'all') {
      document.querySelector(`.collection-btn[data-collection="${filterState.collection}"]`)?.classList.add('active');
    }
  }

  function syncFilterBarUi() {
    if (typeof document === 'undefined') return;

    document.querySelectorAll('#filter-flag-group .filter-pill').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.flag === filterState.flag);
    });

    document.querySelectorAll('#filter-rating-group .filter-star-btn').forEach(btn => {
      const val = parseInt(btn.dataset.minRating, 10) || 0;
      btn.classList.toggle('active', filterState.minRating > 0 && val <= filterState.minRating);
    });

    document.querySelectorAll('#filter-color-group .filter-color-dot').forEach(btn => {
      btn.classList.toggle('active', filterState.colorLabels.has(btn.dataset.color));
    });

    document.querySelectorAll('#filter-media-group .filter-pill').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.media === filterState.mediaType);
    });

    const camSel = document.getElementById('filter-camera-select');
    if (camSel) camSel.value = filterState.camera;
    const lensSel = document.getElementById('filter-lens-select');
    if (lensSel) lensSel.value = filterState.lens;
    const isoSel = document.getElementById('filter-iso-select');
    if (isoSel) isoSel.value = filterState.iso;

    const sortDirBtn = document.getElementById('btn-sort-dir');
    if (sortDirBtn) {
      sortDirBtn.dataset.dir = String(sortDir);
      sortDirBtn.textContent = sortDir === 1 ? '↑' : '↓';
      sortDirBtn.classList.toggle('desc', sortDir === -1);
    }

    const autoBtn = document.getElementById('btn-auto-advance');
    if (autoBtn) {
      autoBtn.classList.toggle('active', autoAdvance);
      autoBtn.setAttribute('aria-pressed', String(autoAdvance));
    }

    renderBreadcrumbAndChips();
  }

  function hasAnyActiveFilter() {
    return (
      filterState.collection !== 'all' ||
      filterState.flag !== 'all' ||
      filterState.minRating > 0 ||
      filterState.colorLabels.size > 0 ||
      filterState.mediaType !== 'all' ||
      Boolean(filterState.camera) ||
      Boolean(filterState.lens) ||
      Boolean(filterState.iso) ||
      Boolean(filterState.folder) ||
      Boolean(filterState.tag) ||
      Boolean(searchQuery && searchQuery.trim()) ||
      semanticPathScoreMap !== null
    );
  }

  function renderBreadcrumbAndChips() {
    const resetBtn = document.getElementById('btn-reset-filters');
    const bar = document.getElementById('library-breadcrumb-bar');
    const pathEl = document.getElementById('library-breadcrumb-path');
    const chipsEl = document.getElementById('library-active-chips');
    const active = hasAnyActiveFilter();

    if (resetBtn) {
      resetBtn.classList.toggle('hidden', !active);
    }
    if (!bar || !chipsEl) return;

    const rootName = (typeof App !== 'undefined' && App.currentFolder) ? Utils.getFilename(App.currentFolder) : '';
    const folderName = filterState.folder ? Utils.getFilename(filterState.folder) : '';
    if (pathEl) {
      if (folderName && rootName && folderName !== rootName) {
        pathEl.textContent = `📁 ${rootName} › ${folderName}`;
      } else if (rootName) {
        pathEl.textContent = `📁 ${rootName}`;
      } else {
        pathEl.textContent = '';
      }
    }

    chipsEl.innerHTML = '';
    const addChip = (label, onRemove) => {
      const chip = Utils.el('span', { className: 'active-filter-chip' }, [
        document.createTextNode(label),
        Utils.el('button', {
          type: 'button',
          className: 'active-filter-chip-x',
          textContent: '✕',
          onClick: (e) => {
            e.stopPropagation();
            onRemove();
            syncFilterBarUi();
            syncLeftSidebarActive();
            applyFilters();
          }
        })
      ]);
      chipsEl.appendChild(chip);
    };

    if (filterState.collection !== 'all') {
      const names = {
        best: 'Лучшие', duplicates: 'Дубликаты', faces: 'С лицами',
        videos: 'Видео', raw: 'RAW', gps: 'С GPS', rated: 'С рейтингом', quick: 'Быстрая подборка'
      };
      addChip(`Коллекция: ${names[filterState.collection] || filterState.collection}`, () => { filterState.collection = 'all'; });
    }
    if (filterState.flag !== 'all') {
      const flagNames = { picked: '✓ Отобранные', unflagged: '○ Без флага', rejected: '✗ Отклонённые' };
      addChip(flagNames[filterState.flag] || filterState.flag, () => { filterState.flag = 'all'; });
    }
    if (filterState.minRating > 0) {
      addChip(`${filterState.minRating}★+`, () => { filterState.minRating = 0; });
    }
    if (filterState.colorLabels.size > 0) {
      const cNames = { red: 'Красная', yellow: 'Жёлтая', green: 'Зелёная', blue: 'Синяя', purple: 'Фиолетовая' };
      for (const c of Array.from(filterState.colorLabels)) {
        addChip(`Метка: ${cNames[c] || c}`, () => { filterState.colorLabels.delete(c); });
      }
    }
    if (filterState.mediaType !== 'all') {
      const mNames = { photo: 'Фото', raw: 'RAW', video: 'Видео', edited: 'С правками' };
      addChip(`Тип: ${mNames[filterState.mediaType] || filterState.mediaType}`, () => { filterState.mediaType = 'all'; });
    }
    if (filterState.camera) addChip(`Камера: ${filterState.camera}`, () => { filterState.camera = ''; });
    if (filterState.lens) addChip(`Объектив: ${filterState.lens}`, () => { filterState.lens = ''; });
    if (filterState.iso) {
      const isoNames = { low: 'ISO ≤200', mid: 'ISO 201–800', high: 'ISO 801–3200', vhigh: 'ISO >3200' };
      addChip(isoNames[filterState.iso] || `ISO: ${filterState.iso}`, () => { filterState.iso = ''; });
    }
    if (filterState.folder) {
      addChip(`Папка: ${folderName || filterState.folder}`, () => { filterState.folder = ''; });
    }
    if (filterState.tag) {
      addChip(`Тег: #${filterState.tag}`, () => {
        filterState.tag = '';
        if (typeof Tags !== 'undefined' && typeof Tags.clearFilterState === 'function') Tags.clearFilterState();
      });
    }
    if (semanticPathScoreMap !== null) {
      addChip('AI Поиск (CLIP)', () => {
        if (typeof Search !== 'undefined' && typeof Search.clearSemanticSearch === 'function') Search.clearSemanticSearch();
        else semanticPathScoreMap = null;
      });
    } else if (searchQuery && searchQuery.trim()) {
      addChip(`Поиск: "${searchQuery.trim()}"`, () => {
        searchQuery = '';
        const si = document.getElementById('search-input');
        if (si) si.value = '';
      });
    }

    bar.classList.toggle('hidden', !active && !filterState.folder);
  }

  function populateMetadataFacets(facetsFromBackend = null) {
    if (typeof document === 'undefined') return;
    const camSel = document.getElementById('filter-camera-select');
    const lensSel = document.getElementById('filter-lens-select');
    const isoSel = document.getElementById('filter-iso-select');
    if (!camSel && !lensSel && !isoSel) return;

    const cameras = new Set(Array.isArray(facetsFromBackend?.cameras) ? facetsFromBackend.cameras : []);
    const lenses = new Set(Array.isArray(facetsFromBackend?.lenses) ? facetsFromBackend.lenses : []);
    let hasIso = Array.isArray(facetsFromBackend?.isos) && facetsFromBackend.isos.length > 0;

    for (let i = 0; i < allImages.length; i++) {
      const img = allImages[i];
      if (img.camera_model && img.camera_model.trim()) cameras.add(img.camera_model.trim());
      if (img.lens_model && img.lens_model.trim()) lenses.add(img.lens_model.trim());
      if (Number(img.iso) > 0) hasIso = true;
    }

    const rebuildSelect = (sel, defaultLabel, items) => {
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = '';
      sel.appendChild(Utils.el('option', { value: '', textContent: defaultLabel }));
      Array.from(items).sort((a, b) => a.localeCompare(b)).forEach(val => {
        sel.appendChild(Utils.el('option', { value: val, textContent: val }));
      });
      sel.value = items.has(prev) ? prev : '';
    };

    rebuildSelect(camSel, 'Камера: все', cameras);
    rebuildSelect(lensSel, 'Объектив: все', lenses);

    if (isoSel) {
      const prevIso = isoSel.value;
      isoSel.innerHTML = '';
      isoSel.appendChild(Utils.el('option', { value: '', textContent: 'ISO: все' }));
      if (hasIso || prevIso) {
        [
          ['low', 'ISO ≤ 200'],
          ['mid', 'ISO 201–800'],
          ['high', 'ISO 801–3200'],
          ['vhigh', 'ISO > 3200']
        ].forEach(([val, label]) => {
          isoSel.appendChild(Utils.el('option', { value: val, textContent: label }));
        });
      }
      isoSel.value = prevIso;
    }
  }

  function bindSingleRenameModal() {
    if (isSingleRenameBound) return;
    isSingleRenameBound = true;
    const confirmBtn = document.getElementById('btn-confirm-single-rename');
    const input = document.getElementById('single-rename-input');
    confirmBtn?.addEventListener('click', confirmSingleRename);
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmSingleRename();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        document.getElementById('modal-single-rename')?.classList.add('hidden');
        pendingRenameImg = null;
      }
    });
  }

  function showSingleRenameModal(img) {
    if (!img) return;
    bindSingleRenameModal();
    pendingRenameImg = img;
    const oldName = img.filename || Utils.getFilename(img.path) || '';
    const lastDot = oldName.lastIndexOf('.');
    const hasExt = lastDot > 0;
    const ext = hasExt ? oldName.slice(lastDot + 1) : '';
    const stem = hasExt ? oldName.slice(0, lastDot) : oldName;

    const modal = document.getElementById('modal-single-rename');
    const input = document.getElementById('single-rename-input');
    const extEl = document.getElementById('single-rename-ext');
    if (!modal || !input) return;

    input.value = stem;
    if (extEl) extEl.textContent = ext ? `.${ext}` : '';
    modal.classList.remove('hidden');
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  async function confirmSingleRename() {
    const img = pendingRenameImg;
    const modal = document.getElementById('modal-single-rename');
    const input = document.getElementById('single-rename-input');
    if (!img || !input) return;

    const oldName = img.filename || Utils.getFilename(img.path) || '';
    const lastDot = oldName.lastIndexOf('.');
    const hasExt = lastDot > 0;
    const ext = hasExt ? oldName.slice(lastDot + 1) : '';
    const stem = hasExt ? oldName.slice(0, lastDot) : oldName;

    const newName = input.value.trim();
    if (!newName || newName === stem) {
      modal?.classList.add('hidden');
      pendingRenameImg = null;
      return;
    }
    if (/[\\/:*?"<>|]/.test(newName) || newName === '.' || newName === '..' || newName.includes('..')) {
      Utils.toast('Недопустимые символы в имени файла', 'warning');
      return;
    }

    const sep = img.path.includes('/') ? '/' : '\\';
    const lastSep = Math.max(img.path.lastIndexOf('/'), img.path.lastIndexOf('\\'));
    const dir = lastSep >= 0 ? img.path.substring(0, lastSep) : '';
    const finalFilename = hasExt ? `${newName}.${ext}` : newName;
    const newPath = dir ? `${dir}${sep}${finalFilename}` : finalFilename;
    const oldPath = img.path;

    try {
      await API.batchRename([[oldPath, newPath]]);
      img.path = newPath;
      img.filename = finalFilename;
      renameSelectedPath(oldPath, newPath);
      if (quickCollectionPaths.delete(oldPath)) {
        quickCollectionPaths.add(newPath);
        saveQuickCollection();
      }
      modal?.classList.add('hidden');
      pendingRenameImg = null;
      applyFilters({ sync: true });
      if (typeof Sidebar !== 'undefined') {
        Sidebar.showPreview(img);
      }
      Utils.toast('Файл переименован', 'success');
    } catch (err) {
      Utils.toast(`Ошибка переименования: ${err}`, 'error');
    }
  }

  function init() {
    // Initialize VirtualGrid
    const scrollContainer = document.getElementById('gallery-scroll-container') || document.getElementById('view-gallery');
    if (scrollContainer && grid()) {
      VirtualGrid.init({
        container: grid(),
        scrollContainer: scrollContainer,
        cardRenderer: createThumbCard,
      });

      // Bind events using event delegation
      const g = grid();
      g.addEventListener('dragstart', (e) => {
        const card = e.target.closest('.thumb-card');
        if (!card) return;

        const path = card.dataset.path;
        
        let dragPaths = [];
        if (selectedPaths.has(path)) {
          dragPaths = getSelectedImages().map(img => img.path);
        } else {
          dragPaths = [path];
        }

        e.dataTransfer.setData('application/json', JSON.stringify(dragPaths));
        e.dataTransfer.setData('application/wiphoto-paths', JSON.stringify(dragPaths));
        e.dataTransfer.effectAllowed = 'copyMove';
        card.classList.add('dragging');
      });

      g.addEventListener('dragend', (e) => {
        const card = e.target.closest('.thumb-card');
        if (card) card.classList.remove('dragging');
      });

      g.addEventListener('click', (e) => {
        const card = e.target.closest('.thumb-card');
        if (card) {
          const idx = parseInt(card.dataset.index, 10);
          handleClick(idx, e);
        }
      });

      g.addEventListener('dblclick', (e) => {
        const card = e.target.closest('.thumb-card');
        if (card) {
          const idx = parseInt(card.dataset.index, 10);
          handleDoubleClick(VirtualGrid.getItemAtIndex(idx));
        }
      });

      g.addEventListener('contextmenu', (e) => {
        const card = e.target.closest('.thumb-card');
        if (card) {
          const idx = parseInt(card.dataset.index, 10);
          handleContextMenu(e, VirtualGrid.getItemAtIndex(idx), idx);
        }
      });
    }

    // Zoom slider
    const zoomSlider = document.getElementById('zoom-slider');
    if (zoomSlider) {
      zoomSlider.addEventListener('input', (e) => {
        thumbSize = parseInt(e.target.value, 10);
        grid()?.style.setProperty('--thumb-size', `${thumbSize}px`);
        VirtualGrid.updateThumbSize(thumbSize);
      });
    }

    // Search
    const searchInput = document.getElementById('search-input');
    if (searchInput) {
      searchInput.addEventListener('input', Utils.debounce((e) => {
        searchQuery = e.target.value.toLowerCase();
        applyFilters();
      }, 200));
    }

    // Sort & Sort Direction
    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', (e) => {
        currentSort = e.target.value;
        sortDir = (currentSort === 'date' || currentSort === 'size' || currentSort === 'rating') ? -1 : 1;
        syncFilterBarUi();
        applyFilters();
      });
    }

    document.getElementById('btn-sort-dir')?.addEventListener('click', () => {
      sortDir = sortDir === 1 ? -1 : 1;
      syncFilterBarUi();
      applyFilters();
    });

    // Auto-advance & Survey toolbar buttons
    document.getElementById('btn-auto-advance')?.addEventListener('click', () => {
      toggleAutoAdvance();
    });
    document.getElementById('btn-survey')?.addEventListener('click', () => {
      if (typeof SurveyMode !== 'undefined') SurveyMode.open(getSelectedImages());
    });
    document.getElementById('btn-survey-contextual')?.addEventListener('click', () => {
      if (typeof SurveyMode !== 'undefined') SurveyMode.open(getSelectedImages());
    });
    document.getElementById('btn-quick-collect')?.addEventListener('click', () => {
      toggleQuickCollection();
    });

    // Composable Filter Bar bindings
    document.getElementById('filter-flag-group')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-pill[data-flag]');
      if (!btn) return;
      filterState.flag = btn.dataset.flag;
      syncFilterBarUi();
      syncLeftSidebarActive();
      applyFilters();
    });

    document.getElementById('filter-rating-group')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-star-btn[data-min-rating]');
      if (!btn) return;
      const val = parseInt(btn.dataset.minRating, 10) || 0;
      filterState.minRating = filterState.minRating === val ? 0 : val;
      syncFilterBarUi();
      applyFilters();
    });

    document.getElementById('filter-color-group')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-color-dot[data-color]');
      if (!btn) return;
      const color = btn.dataset.color;
      if (filterState.colorLabels.has(color)) filterState.colorLabels.delete(color);
      else filterState.colorLabels.add(color);
      syncFilterBarUi();
      applyFilters();
    });

    document.getElementById('filter-media-group')?.addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-pill[data-media]');
      if (!btn) return;
      filterState.mediaType = btn.dataset.media;
      syncFilterBarUi();
      applyFilters();
    });

    document.getElementById('filter-camera-select')?.addEventListener('change', (e) => {
      filterState.camera = e.target.value;
      syncFilterBarUi();
      applyFilters();
    });

    document.getElementById('filter-lens-select')?.addEventListener('change', (e) => {
      filterState.lens = e.target.value;
      syncFilterBarUi();
      applyFilters();
    });

    document.getElementById('filter-iso-select')?.addEventListener('change', (e) => {
      filterState.iso = e.target.value;
      syncFilterBarUi();
      applyFilters();
    });

    document.getElementById('btn-reset-filters')?.addEventListener('click', () => {
      resetAllFilters();
    });

    document.getElementById('btn-delete-rejected')?.addEventListener('click', () => {
      deleteRejected();
    });

    // Left Sidebar Filter buttons
    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const f = btn.dataset.filter;
        filterState.folder = '';
        if (f === 'all') {
          filterState.collection = 'all';
          filterState.flag = 'all';
        } else if (f === 'picked' || f === 'rejected') {
          filterState.collection = 'all';
          filterState.flag = f;
        } else {
          filterState.collection = f;
          filterState.flag = 'all';
        }
        syncLeftSidebarActive();
        syncFilterBarUi();
        applyFilters();

        if (f === 'duplicates' && (!duplicateGroups || duplicateGroups.length === 0)) {
          if (typeof Settings !== 'undefined' && typeof Settings.showDuplicateFinder === 'function') {
            Settings.showDuplicateFinder();
          }
        }
      });
    });

    // Left Sidebar Collection buttons
    document.querySelectorAll('.collection-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.collection === 'trash') {
          if (typeof Trash !== 'undefined') {
            Trash.open();
          }
          return;
        }
        filterState.collection = btn.dataset.collection;
        filterState.flag = 'all';
        filterState.folder = '';
        syncLeftSidebarActive();
        syncFilterBarUi();
        applyFilters();
      });
    });

    // Click outside to deselect
    grid()?.addEventListener('click', (e) => {
      if (
        e.target === grid()
        || e.target.classList.contains('vgrid-content')
        || e.target.classList.contains('vgrid-spacer-top')
        || e.target.classList.contains('vgrid-spacer-bottom')
      ) {
        clearSelection();
        updateStatusBar();
        if (typeof Sidebar !== 'undefined') {
          Sidebar.clearPreview();
        }
      }
    });

    bindSingleRenameModal();
    syncFilterBarUi();
    syncLeftSidebarActive();
  }

  function scheduleScanRefresh() {
    if (scanRefreshTimer) return;
    scanRefreshTimer = setTimeout(() => {
      scanRefreshTimer = null;
      updateBadges();
      applyFilters({ incremental: true, sync: true });
      const now = Date.now();
      if (now - lastStatsRefreshAt >= 1800) {
        lastStatsRefreshAt = now;
        populateMetadataFacets();
        if (typeof Sidebar !== 'undefined') {
          Sidebar.updateLibraryStats(allImages);
        }
      }
    }, 550);
  }

  function setImages(images) {
    Logger.debug('Gallery', "setImages called with: " + images.length + " images");
    if (scanRefreshTimer) {
      clearTimeout(scanRefreshTimer);
      scanRefreshTimer = null;
    }
    allImages = images;
    selectedPaths.clear();
    lastSelectedIndex = -1;
    selectionAnchorIndex = -1;
    semanticPathScoreMap = null;
    lastStatsRefreshAt = Date.now();
    updateBadges();
    populateMetadataFacets();
    if (allImages.length > 0 && typeof API !== 'undefined' && typeof API.getMetadataFacets === 'function') {
      Promise.resolve(API.getMetadataFacets())
        .then(facets => {
          if (facets && allImages.length > 0) populateMetadataFacets(facets);
        })
        .catch(() => {});
    }
    applyFilters({ sync: true });
    Logger.debug('Gallery', "setImages finished applying filters");
    if (typeof Sidebar !== 'undefined') {
      Sidebar.updateLibraryStats(allImages);
    }
    Logger.debug('Gallery', "setImages complete");
  }

  function addImage(info) {
    allImages.push(info);
    scheduleScanRefresh();
  }

  function addImageBatch(batch) {
    allImages.push(...batch);
    scheduleScanRefresh();
  }

  function setSemanticSearchResults(results) {
    if (!Array.isArray(results) || results.length === 0) {
      semanticPathScoreMap = null;
    } else {
      semanticPathScoreMap = new Map(results.map(r => [r.path, r.score]));
    }
    applyFilters();
  }

  function clearSemanticSearch() {
    semanticPathScoreMap = null;
    applyFilters();
  }

  function updateBadges() {
    const set = (id, count) => {
      const el = document.getElementById(id);
      if (el) el.textContent = count;
    };
    let faces = 0;
    let videos = 0;
    let raw = 0;
    let gps = 0;
    let rated = 0;
    let rejected = 0;
    let quickCount = 0;
    for (let i = 0; i < allImages.length; i++) {
      const img = allImages[i];
      if (img.faces_count > 0) faces++;
      if (img.is_video) videos++;
      if (img.is_raw) raw++;
      if (img.gps_location) gps++;
      if (img.rating > 0) rated++;
      if (img.flag_status === 'rejected') rejected++;
      if (quickCollectionPaths.has(img.path)) quickCount++;
    }
    set('badge-all', allImages.length);
    set('badge-quick', quickCount);
    set('badge-faces', faces);
    set('badge-videos', videos);
    set('badge-raw', raw);
    set('badge-gps', gps);
    set('badge-rated', rated);

    const delRejectedBtn = document.getElementById('btn-delete-rejected');
    if (delRejectedBtn) {
      delRejectedBtn.classList.toggle('hidden', rejected === 0);
      delRejectedBtn.textContent = rejected > 0 ? `🗑️ Удалить отбракованные (${rejected})` : '🗑️ Удалить отбракованные';
    }
  }

  function buildFilterPayload() {
    const aiSearchMode = typeof Search !== 'undefined' && typeof Search.isAiModeEnabled === 'function'
      ? Search.isAiModeEnabled()
      : false;
    return {
      items: allImages,
      filters: {
        collection: filterState.collection,
        flag: filterState.flag,
        minRating: filterState.minRating,
        colorLabels: Array.from(filterState.colorLabels),
        mediaType: filterState.mediaType,
        camera: filterState.camera,
        lens: filterState.lens,
        iso: filterState.iso,
        folderFilter: filterState.folder,
        tag: filterState.tag,
        searchQuery,
        aiSearchMode,
        quickPaths: Array.from(quickCollectionPaths),
      },
      semanticScores: semanticPathScoreMap ? Array.from(semanticPathScoreMap.entries()) : null,
      sortBy: currentSort,
      sortDir,
    };
  }

  function filterAndSortSync(payload) {
    if (typeof GridLogic !== 'undefined' && typeof GridLogic.filterAndSortItems === 'function') {
      return GridLogic.filterAndSortItems(payload);
    }

    const scoreMap = semanticPathScoreMap;
    const f = payload.filters;
    const colorSet = new Set(f.colorLabels || []);
    const quickSet = quickCollectionPaths;
    const q = (scoreMap === null && !f.aiSearchMode && f.searchQuery) ? f.searchQuery.trim().toLowerCase() : '';

    const images = allImages.filter(i => {
      if (scoreMap !== null && !scoreMap.has(i.path)) return false;

      if (f.folderFilter) {
        if (typeof Utils !== 'undefined' && typeof Utils.isSameOrSubpath === 'function') {
          if (!Utils.isSameOrSubpath(Utils.getDirname(i.path), f.folderFilter)) return false;
        } else {
          const sep = i.path.includes('/') ? '/' : '\\';
          const dir = i.path.substring(0, i.path.lastIndexOf(sep));
          if (dir !== f.folderFilter && !dir.startsWith(f.folderFilter + sep)) return false;
        }
      }

      if (f.collection === 'best' && !i.is_best_in_group) return false;
      if (f.collection === 'duplicates' && !i.group_id) return false;
      if (f.collection === 'faces' && !(i.faces_count > 0)) return false;
      if (f.collection === 'videos' && !i.is_video) return false;
      if (f.collection === 'raw' && !i.is_raw) return false;
      if (f.collection === 'gps' && !i.gps_location) return false;
      if (f.collection === 'rated' && !((i.rating || 0) > 0)) return false;
      if (f.collection === 'quick' && !quickSet.has(i.path)) return false;

      if (f.flag === 'picked' && i.flag_status !== 'picked') return false;
      if (f.flag === 'rejected' && i.flag_status !== 'rejected') return false;
      if (f.flag === 'unflagged' && i.flag_status) return false;

      if (f.minRating > 0 && (i.rating || 0) < f.minRating) return false;
      if (colorSet.size > 0 && !colorSet.has(i.color_label || '')) return false;

      if (f.mediaType === 'photo' && (i.is_raw || i.is_video)) return false;
      if (f.mediaType === 'raw' && !i.is_raw) return false;
      if (f.mediaType === 'video' && !i.is_video) return false;
      if (f.mediaType === 'edited' && !hasDevelopEdits(i)) return false;

      if (f.camera && (i.camera_model || '').trim() !== f.camera) return false;
      if (f.lens && (i.lens_model || '').trim() !== f.lens) return false;
      if (f.iso && !matchesIsoBucket(i.iso, f.iso)) return false;

      if (f.tag && (!i.tags || !i.tags.includes(f.tag))) return false;

      if (q) {
        const nameMatch = (i.filename || '').toLowerCase().includes(q);
        const tagMatch = i.tags && i.tags.some(t => t.toLowerCase().includes(q));
        const cameraMatch = i.camera_model && i.camera_model.toLowerCase().includes(q);
        const lensMatch = i.lens_model && i.lens_model.toLowerCase().includes(q);
        if (!nameMatch && !tagMatch && !cameraMatch && !lensMatch) return false;
      }

      return true;
    });

    if (scoreMap !== null && currentSort === 'name') {
      const sign = sortDir === -1 ? -1 : 1;
      images.sort((a, b) => ((scoreMap.get(b.path) || 0) - (scoreMap.get(a.path) || 0)) * sign);
    } else {
      images.sort((a, b) => {
        let cmp = 0;
        switch (currentSort) {
          case 'date': cmp = (a.date_taken || '').localeCompare(b.date_taken || ''); break;
          case 'size': cmp = (a.file_size || 0) - (b.file_size || 0); break;
          case 'camera': cmp = (a.camera_model || '').localeCompare(b.camera_model || ''); break;
          case 'rating': cmp = (a.rating || 0) - (b.rating || 0); break;
          default: cmp = (a.filename || '').localeCompare(b.filename || ''); break;
        }
        return cmp * sortDir;
      });
    }
    return images;
  }

  function finalizeFilteredImages(images, options = {}) {
    filteredImages = images;
    let totalBytes = 0;
    if (selectedPaths.size > 0) {
      const visiblePaths = new Set();
      for (let i = 0; i < filteredImages.length; i++) {
        const img = filteredImages[i];
        visiblePaths.add(img.path);
        totalBytes += img.file_size || 0;
      }
      for (const p of Array.from(selectedPaths)) {
        if (!visiblePaths.has(p)) {
          selectedPaths.delete(p);
        }
      }
    } else {
      for (let i = 0; i < filteredImages.length; i++) {
        totalBytes += filteredImages[i].file_size || 0;
      }
    }
    cachedFilteredBytes = totalBytes;

    Logger.debug('Gallery', "applyFilters: filteredImages count: " + filteredImages.length);
    renderGrid(options.incremental);
    renderBreadcrumbAndChips();
    // Keep active Map/Timeline views synchronized with live scan batches and filter updates
    if (
      typeof WiPhotoMap !== 'undefined'
      && typeof WiPhotoMap.render === 'function'
      && document.getElementById('view-map')?.classList.contains('active')
    ) {
      WiPhotoMap.render(filteredImages);
    }
    if (!options.incremental && typeof Tags !== 'undefined') {
      Tags.renderGlobalTags();
    }
  }

  function applyFilters(options = {}) {
    const reqId = ++filterRequestId;
    const payload = buildFilterPayload();
    const canUseWorker = !options.sync && !options.incremental
      && allImages.length >= 600
      && typeof Worker !== 'undefined'
      && typeof VirtualGrid !== 'undefined'
      && typeof VirtualGrid.filterAndSortInWorker === 'function';

    if (canUseWorker) {
      VirtualGrid.filterAndSortInWorker(payload).then((res) => {
        if (reqId !== filterRequestId || !res || res.cancelled) return;
        const byPath = new Map(allImages.map(img => [img.path, img]));
        const hydrated = res.items.map(item => byPath.get(item.path) || item);
        finalizeFilteredImages(hydrated, options);
      }).catch(() => {
        if (reqId !== filterRequestId) return;
        finalizeFilteredImages(filterAndSortSync(payload), options);
      });
      return;
    }

    const images = filterAndSortSync(payload);
    finalizeFilteredImages(images, options);
  }

  function renderGrid(incremental = false) {
    // Note: Do NOT clear selectedPaths here so background scan updates do not wipe selection state.
    Logger.debug('Gallery', "renderGrid: filteredImages count: " + filteredImages.length);

    const empty = emptyState();
    const g = grid();
    if (filteredImages.length === 0) {
      Logger.debug('Gallery', "renderGrid: emptyState shown");
      VirtualGrid.setItems([], thumbSize);
      if (empty) empty.classList.remove('hidden');
      if (g) g.classList.add('hidden');
      updateStatusBar();
      return;
    }

    Logger.debug('Gallery', "renderGrid: displaying grid and calling VirtualGrid.setItems");
    if (empty) empty.classList.add('hidden');
    if (g) {
      g.classList.remove('hidden');
      g.style.setProperty('--thumb-size', `${thumbSize}px`);
    }

    // Use incremental VirtualGrid reconciliation during scan to prevent card thrashing
    if (incremental && typeof VirtualGrid.updateItems === 'function') {
      VirtualGrid.updateItems(filteredImages, thumbSize);
    } else {
      VirtualGrid.setItems(filteredImages, thumbSize);
    }
    updateStatusBar();
  }

  function updateCardImage(card, img) {
    const expectedPath = img.path;
    card.dataset.path = expectedPath;
    delete card.dataset.retryThumb;
    delete card.dataset.fallbackAttempted;

    let imgEl = card.querySelector('.thumb-img');
    if (!imgEl) {
      imgEl = Utils.el('img', { className: 'thumb-img' });
      card.insertBefore(imgEl, card.firstChild);
    }

    imgEl.onload = null;
    imgEl.onerror = null;

    let placeholderEl = card.querySelector('.thumb-placeholder');

    const showPlaceholder = (text) => {
      if (card.dataset.path !== expectedPath) return;
      imgEl.style.display = 'none';
      if (!placeholderEl) {
        placeholderEl = Utils.el('div', { className: 'thumb-placeholder' }, [
          Utils.el('span', { className: 'thumb-placeholder-icon', textContent: '🖼️' }),
          Utils.el('span', { className: 'thumb-placeholder-text', textContent: text })
        ]);
        card.insertBefore(placeholderEl, card.firstChild);
      } else {
        placeholderEl.style.display = 'flex';
        const txtEl = placeholderEl.querySelector('.thumb-placeholder-text');
        if (txtEl) txtEl.textContent = text;
      }
    };

    const hidePlaceholder = () => {
      if (card.dataset.path !== expectedPath) return;
      imgEl.style.display = 'block';
      if (placeholderEl) {
        placeholderEl.style.display = 'none';
      }
    };

    imgEl.alt = img.filename || 'Image';
    const fallbackText = img.is_raw ? 'RAW' : (img.is_video ? 'VIDEO' : 'NO PREVIEW');

    imgEl.onerror = () => {
      if (card.dataset.path !== expectedPath) return;

      // 1. If thumbnail failed on standard image, fallback to original path once
      if (!card.dataset.fallbackAttempted && img.path && !img.is_raw && !img.is_video) {
        card.dataset.fallbackAttempted = '1';
        const directUrl = Utils.assetUrl(img.path);
        if (directUrl && imgEl.src !== directUrl) {
          imgEl.src = directUrl;
          return;
        }
      }

      // 2. If thumbnail failed or is missing, asynchronously request on-demand generation from backend
      if (img.path && !card.dataset.retryThumb) {
        card.dataset.retryThumb = '1';
        requestThumbnail(expectedPath, card)
          .then(thumbPath => {
            if (card.dataset.path !== expectedPath) return;
            if (thumbPath) {
              img.thumbnail = thumbPath;
              imgEl.src = Utils.assetUrl(thumbPath);
            } else {
              showPlaceholder(fallbackText);
            }
          })
          .catch(() => {
            if (card.dataset.path !== expectedPath) return;
            showPlaceholder(fallbackText);
          });
        return;
      }

      showPlaceholder(fallbackText);
    };

    imgEl.onload = () => {
      if (card.dataset.path !== expectedPath) return;
      hidePlaceholder();
    };

    const targetSrc = (img.thumbnail && img.thumbnail.trim() !== '')
      ? img.thumbnail
      : (!img.is_raw && !img.is_video ? img.path : '');

    if (targetSrc) {
      imgEl.src = Utils.assetUrl(targetSrc);
    } else if (img.path) {
      // For RAW/video without pre-generated thumbnail, show placeholder and fetch asynchronously
      imgEl.removeAttribute('src');
      showPlaceholder(fallbackText);
      card.dataset.retryThumb = '1';
      requestThumbnail(expectedPath, card)
        .then(thumbPath => {
          if (card.dataset.path !== expectedPath) return;
          if (thumbPath) {
            img.thumbnail = thumbPath;
            imgEl.src = Utils.assetUrl(thumbPath);
          }
        })
        .catch(() => {
          if (card.dataset.path !== expectedPath) return;
          showPlaceholder(fallbackText);
        });
    } else {
      imgEl.removeAttribute('src');
      showPlaceholder(fallbackText);
    }
  }

  function updateCardOverlays(card, img) {
    // Video play indicator
    let videoPlayEl = card.querySelector('.thumb-badge-video-play');
    if (img.is_video) {
      if (!videoPlayEl) {
        videoPlayEl = Utils.el('div', { className: 'thumb-badge-video-play', textContent: '▶' });
        card.appendChild(videoPlayEl);
      }
    } else if (videoPlayEl) {
      videoPlayEl.remove();
    }

    // Overlay & filename
    let filenameEl = card.querySelector('.thumb-filename');
    if (filenameEl) {
      filenameEl.textContent = img.filename;
    } else {
      let overlay = card.querySelector('.thumb-overlay');
      if (!overlay) {
        overlay = Utils.el('div', { className: 'thumb-overlay' });
        card.appendChild(overlay);
      }
      filenameEl = Utils.el('div', { className: 'thumb-filename', textContent: img.filename });
      overlay.appendChild(filenameEl);
    }

    // Rating
    let ratingEl = card.querySelector('.thumb-rating');
    card.classList.toggle('has-rating', img.rating > 0);
    if (img.rating > 0) {
      if (!ratingEl) {
        ratingEl = Utils.el('div', { className: 'thumb-rating' });
        card.appendChild(ratingEl);
      }
      ratingEl.innerHTML = '';
      for (let r = 0; r < img.rating; r++) {
        ratingEl.appendChild(Utils.el('span', { className: 'thumb-star', textContent: '★' }));
      }
    } else if (ratingEl) {
      ratingEl.remove();
    }

    // Color label
    let colorEl = card.querySelector('.thumb-color-label');
    if (img.color_label) {
      if (!colorEl) {
        colorEl = Utils.el('div');
        card.appendChild(colorEl);
      }
      colorEl.className = `thumb-color-label ${img.color_label}`;
    } else if (colorEl) {
      colorEl.remove();
    }

    // Flag indicator
    let flagEl = card.querySelector('.thumb-flag');
    if (img.flag_status) {
      const flagChar = img.flag_status === 'picked' ? '✓' : '✗';
      const flagStyle = img.flag_status === 'picked' ? 'color: var(--flag-picked, #10b981)' : 'color: var(--flag-rejected, #ef4444)';
      if (!flagEl) {
        flagEl = Utils.el('span', { className: 'thumb-flag' });
        card.appendChild(flagEl);
      }
      flagEl.className = `thumb-flag ${img.flag_status}`;
      flagEl.textContent = flagChar;
      flagEl.style.cssText = flagStyle;
    } else if (flagEl) {
      flagEl.remove();
    }

    // Badges
    let badgesEl = card.querySelector('.thumb-badges');
    if (badgesEl) badgesEl.remove();

    const badges = Utils.el('div', { className: 'thumb-badges' });
    if (quickCollectionPaths.has(img.path)) {
      badges.appendChild(Utils.el('span', { className: 'thumb-badge-quick', textContent: '📌' }));
    }
    if (hasDevelopEdits(img)) {
      badges.appendChild(Utils.el('span', { className: 'thumb-badge-edited', textContent: '±' }));
    }
    if (img.is_best_in_group) {
      badges.appendChild(Utils.el('span', { className: 'thumb-badge-best', textContent: '★' }));
    } else if (img.group_id) {
      badges.appendChild(Utils.el('span', { className: 'thumb-badge-dup', textContent: '⊞' }));
    }
    if (img.is_raw) {
      badges.appendChild(Utils.el('span', { className: 'thumb-badge-raw', textContent: 'RAW' }));
    }
    if (img.is_video) {
      badges.appendChild(Utils.el('span', { className: 'thumb-badge-video', textContent: 'VID' }));
    }
    if (badges.children.length) card.appendChild(badges);
  }

  function createThumbCard(img, index, recycledCard = null) {
    const isSelected = selectedPaths.has(img.path);
    const card = recycledCard || Utils.el('div');

    card.className = `thumb-card${img.flag_status === 'picked' ? ' picked' : ''}${img.flag_status === 'rejected' ? ' rejected' : ''}${img.rating > 0 ? ' has-rating' : ''}${isSelected ? ' selected' : ''}`;
    card.dataset.path = img.path;
    card.dataset.index = index;
    card.setAttribute('draggable', 'true');
    card.setAttribute('role', 'button');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', img.filename);

    updateCardImage(card, img);
    updateCardOverlays(card, img);
    return card;
  }

  function handleClick(index, e) {
    const img = filteredImages[index];
    if (!img) return;

    if (e.ctrlKey || e.metaKey) {
      toggleSelection(img.path, index);
      lastSelectedIndex = index;
      updateStatusBar();
      showPreview();
      return;
    }
    
    if (e.shiftKey && lastSelectedIndex >= 0) {
      rangeSelect(lastSelectedIndex, index);
      lastSelectedIndex = index;
      updateStatusBar();
      showPreview();
      return;
    }
    
    clearSelection();
    selectPath(img.path, index);
    lastSelectedIndex = index;
    updateStatusBar();
    showPreview();
  }

  function handleDoubleClick(img) {
    if (!img) return;
    if (typeof Viewer !== 'undefined' && typeof Viewer.open === 'function') {
      Viewer.open(img);
    } else if (typeof App !== 'undefined' && typeof App.openEditor === 'function') {
      App.openEditor(img);
    }
  }

  function handleContextMenu(e, img, index) {
    e.preventDefault();
    if (!img) return;
    if (!selectedPaths.has(img.path)) {
      clearSelection();
      selectPath(img.path, index);
    }
    ContextMenu.show(e.clientX, e.clientY, img);
  }

  function selectPath(path, index) {
    selectedPaths.add(path);
    const card = VirtualGrid.getRenderedCard(index);
    if (card) card.classList.add('selected');
  }

  function toggleSelection(path, index) {
    if (selectedPaths.has(path)) {
      selectedPaths.delete(path);
      const card = VirtualGrid.getRenderedCard(index);
      if (card) card.classList.remove('selected');
      return;
    }
    selectPath(path, index);
  }

  function rangeSelect(from, to) {
    const start = Math.min(from, to);
    const end = Math.max(from, to);
    for (let i = start; i <= end; i++) {
      const img = filteredImages[i];
      if (img) {
        selectPath(img.path, i);
      }
    }
  }

  function clearSelection() {
    selectedPaths.clear();
    selectionAnchorIndex = -1;
    if (typeof VirtualGrid !== 'undefined' && typeof VirtualGrid.getActiveCards === 'function') {
      for (const card of VirtualGrid.getActiveCards().values()) {
        card.classList.remove('selected');
      }
    } else if (grid()) {
      grid().querySelectorAll('.thumb-card.selected').forEach(c => c.classList.remove('selected'));
    }
  }

  
  function invertSelection() {
    const newSet = new Set();
    filteredImages.forEach(img => {
      if (!selectedPaths.has(img.path)) {
        newSet.add(img.path);
      }
    });
    selectedPaths = newSet;
    const rendered = VirtualGrid.getActiveCards();
    for (const [idx, card] of rendered.entries()) {
      const item = filteredImages[idx];
      if (item) {
        card.classList.toggle('selected', selectedPaths.has(item.path));
      }
    }
    updateStatusBar();
    showPreview();
  }

  function navigateSelection(direction, isRange) {
    if (!filteredImages || filteredImages.length === 0) return;

    const cols = (typeof VirtualGrid !== 'undefined' && typeof VirtualGrid.getColumns === 'function')
      ? VirtualGrid.getColumns()
      : Math.max(1, Math.floor((document.getElementById('view-gallery')?.clientWidth || 800) / (thumbSize + 6)));

    let targetIndex = lastSelectedIndex;

    if (targetIndex < 0 || targetIndex >= filteredImages.length) {
      targetIndex = 0;
    } else {
      switch (direction) {
        case 'right':
          targetIndex = Math.min(filteredImages.length - 1, targetIndex + 1);
          break;
        case 'left':
          targetIndex = Math.max(0, targetIndex - 1);
          break;
        case 'down':
          targetIndex = Math.min(filteredImages.length - 1, targetIndex + cols);
          break;
        case 'up':
          targetIndex = Math.max(0, targetIndex - cols);
          break;
        case 'home':
          targetIndex = 0;
          break;
        case 'end':
          targetIndex = filteredImages.length - 1;
          break;
        case 'pageup':
          targetIndex = Math.max(0, targetIndex - cols * 4);
          break;
        case 'pagedown':
          targetIndex = Math.min(filteredImages.length - 1, targetIndex + cols * 4);
          break;
      }
    }

    if (isRange && lastSelectedIndex >= 0) {
      if (selectionAnchorIndex < 0) selectionAnchorIndex = lastSelectedIndex;
      clearSelection();
      rangeSelect(selectionAnchorIndex, targetIndex);
      lastSelectedIndex = targetIndex;
    } else {
      selectionAnchorIndex = targetIndex;
      clearSelection();
      selectPath(filteredImages[targetIndex].path, targetIndex);
      lastSelectedIndex = targetIndex;
    }

    updateStatusBar();
    showPreview();

    if (typeof VirtualGrid !== 'undefined' && typeof VirtualGrid.ensureIndexVisible === 'function') {
      VirtualGrid.ensureIndexVisible(targetIndex);
    }
  }

  function getSelectedImages() {
    return allImages.filter(img => selectedPaths.has(img.path));
  }

  function showPreview() {
    if (typeof Sidebar === 'undefined') return;
    const selected = getSelectedImages();
    if (typeof Sidebar.schedulePreview === 'function') {
      Sidebar.schedulePreview(selected);
    } else if (selected.length === 1) {
      Sidebar.showPreview(selected[0]);
    } else if (selected.length > 1 && typeof Sidebar.showMultiSelectionSummary === 'function') {
      Sidebar.showMultiSelectionSummary(selected);
    } else {
      Sidebar.clearPreview();
    }
  }

  function selectAll() {
    filteredImages.forEach((img, i) => {
      selectPath(img.path, i);
    });
    updateStatusBar();
    showPreview();
  }

  function deselectPath(path) {
    if (!selectedPaths.delete(path)) return false;
    if (typeof VirtualGrid !== 'undefined' && typeof VirtualGrid.getActiveCards === 'function') {
      for (const card of VirtualGrid.getActiveCards().values()) {
        if (card.dataset.path === path) {
          card.classList.remove('selected');
        }
      }
    }
    updateStatusBar();
    showPreview();
    return true;
  }

  function updateStatusBar() {
    const total = filteredImages.length;
    const sel = selectedPaths.size;
    const parts = [`${total} файлов`, `${sel} выбрано`];
    if (sel === 1) {
      const img = getSelectedImages()[0];
      if (img) {
        parts.push(img.filename);
        if (img.width && img.height) parts.push(`${img.width}×${img.height}`);
        if (img.camera_model) parts.push(img.camera_model);
        if (img.rating > 0) parts.push('★'.repeat(img.rating));
      }
    }
    // Total size
    if (total > 0) {
      parts.push(Utils.formatSize(cachedFilteredBytes));
    }
    const statusEl = document.getElementById('status-text');
    if (statusEl) {
      statusEl.textContent = parts.join(' │ ');
    }

    // Update Contextual Action Bar
    const contextualBar = document.getElementById('contextual-bar');
    const contextualCount = document.getElementById('contextual-count');
    if (!contextualBar || !contextualCount) return;
    
    if (sel === 0) {
      contextualBar.classList.add('hidden');
      return;
    }
    
    contextualCount.textContent = `Выбрано: ${sel} файл(ов)`;
    contextualBar.classList.remove('hidden');
  }

  function patchVisibleSelectedCards(updatedImages) {
    if (typeof VirtualGrid === 'undefined' || typeof VirtualGrid.getActiveCards !== 'function') return;
    const byPath = new Map(updatedImages.map(img => [img.path, img]));
    for (const card of VirtualGrid.getActiveCards().values()) {
      const img = byPath.get(card.dataset.path);
      if (img) {
        card.classList.toggle('picked', img.flag_status === 'picked');
        card.classList.toggle('rejected', img.flag_status === 'rejected');
        updateCardOverlays(card, img);
      }
    }
  }

  function advanceAfterCull(prevCount, didFilterOut) {
    if (!autoAdvance || filteredImages.length === 0) return;
    if (prevCount > 1) return; // Multi-select batch cull stays on batch
    let nextIdx = didFilterOut ? lastSelectedIndex : lastSelectedIndex + 1;
    if (nextIdx < 0) nextIdx = 0;
    if (nextIdx >= filteredImages.length) {
      nextIdx = filteredImages.length - 1;
    }
    if (filteredImages[nextIdx]) {
      selectionAnchorIndex = nextIdx;
      clearSelection();
      selectPath(filteredImages[nextIdx].path, nextIdx);
      lastSelectedIndex = nextIdx;
      updateStatusBar();
      showPreview();
      if (typeof VirtualGrid !== 'undefined' && typeof VirtualGrid.ensureIndexVisible === 'function') {
        VirtualGrid.ensureIndexVisible(nextIdx);
      }
    }
  }

  function setRating(rating, options = {}) {
    const selected = getSelectedImages();
    if (!selected.length) return;
    selected.forEach(img => {
      img.rating = rating;
      persistPhotoMetadata(img);
    });
    updateBadges();
    const affectsFilter = filterState.collection === 'rated' || filterState.minRating > 0 || currentSort === 'rating';
    if (affectsFilter) {
      applyFilters({ sync: true });
    } else {
      patchVisibleSelectedCards(selected);
      updateStatusBar();
    }
    if (options.feedback !== false) {
      showCullFeedback(rating > 0 ? `${'★'.repeat(rating)} Рейтинг ${rating}` : 'Рейтинг сброшен', 'var(--star-active)');
    }
    if (options.autoAdvance !== false) {
      advanceAfterCull(selected.length, affectsFilter && rating < filterState.minRating);
    }
  }

  function setColorLabel(color, options = {}) {
    const selected = getSelectedImages();
    if (!selected.length) return;
    let appliedColor = color;
    selected.forEach(img => {
      img.color_label = img.color_label === color ? '' : color;
      appliedColor = img.color_label;
      persistPhotoMetadata(img);
    });
    const affectsFilter = filterState.colorLabels.size > 0;
    if (affectsFilter) {
      applyFilters({ sync: true });
    } else {
      patchVisibleSelectedCards(selected);
    }
    if (options.feedback !== false) {
      const labelNames = { red: 'Красная', yellow: 'Жёлтая', green: 'Зелёная', blue: 'Синяя', purple: 'Фиолетовая' };
      showCullFeedback(appliedColor ? `Метка: ${labelNames[appliedColor] || appliedColor}` : 'Метка снята', appliedColor ? `var(--label-${appliedColor})` : '');
    }
    if (options.autoAdvance !== false) {
      advanceAfterCull(selected.length, affectsFilter && !filterState.colorLabels.has(appliedColor));
    }
  }

  function setFlagStatus(status, options = {}) {
    const selected = getSelectedImages();
    if (!selected.length) return;
    selected.forEach(img => {
      img.flag_status = status;
      persistPhotoMetadata(img);
    });
    updateBadges();
    const affectsFilter = filterState.flag !== 'all';
    if (affectsFilter) {
      applyFilters({ sync: true });
    } else {
      patchVisibleSelectedCards(selected);
      updateStatusBar();
    }
    if (options.feedback !== false) {
      const text = status === 'picked' ? '✓ Отобрано' : (status === 'rejected' ? '✗ Отклонено' : '○ Флаг снят');
      const color = status === 'picked' ? 'var(--flag-picked)' : (status === 'rejected' ? 'var(--flag-rejected)' : '');
      showCullFeedback(text, color);
    }
    if (options.autoAdvance !== false) {
      advanceAfterCull(selected.length, affectsFilter && status !== filterState.flag);
    }
  }

  function setAutoAdvance(enabled) {
    autoAdvance = Boolean(enabled);
    syncFilterBarUi();
    showCullFeedback(autoAdvance ? 'Автопереход: ВКЛ' : 'Автопереход: ВЫКЛ');
    return autoAdvance;
  }

  function toggleAutoAdvance() {
    return setAutoAdvance(!autoAdvance);
  }

  function toggleQuickCollection(pathsArg = null) {
    const paths = Array.isArray(pathsArg) ? pathsArg : getSelectedImages().map(i => i.path);
    if (!paths.length) {
      Utils.toast('Выберите фото для быстрой подборки', 'warning');
      return false;
    }
    const allIn = paths.every(p => quickCollectionPaths.has(p));
    paths.forEach(p => {
      if (allIn) quickCollectionPaths.delete(p);
      else quickCollectionPaths.add(p);
    });
    saveQuickCollection();
    updateBadges();

    if (filterState.collection === 'quick') {
      applyFilters({ sync: true });
    } else {
      const targetImages = allImages.filter(i => paths.includes(i.path));
      patchVisibleSelectedCards(targetImages);
    }
    showCullFeedback(allIn ? `Убрано из подборки (${paths.length})` : `📌 В быстрой подборке (${paths.length})`, 'var(--accent-primary)');
    return !allIn;
  }

  async function deleteRejected() {
    const rejected = allImages.filter(i => i.flag_status === 'rejected');
    if (rejected.length === 0) {
      Utils.toast('Нет отклонённых фотографий', 'info');
      return 0;
    }
    const ok = await API.askConfirm(`Удалить ${rejected.length} отклонённых (✗) файл(ов) в корзину WiPhoto?`, 'Удалить отбракованные');
    if (!ok) return 0;

    try {
      const deleted = await API.deleteFiles(rejected.map(i => i.path));
      if (Array.isArray(deleted) && deleted.length > 0) {
        removeImages(deleted);
        if (typeof Sidebar !== 'undefined') {
          Sidebar.clearPreview();
          if (typeof App !== 'undefined' && App.currentFolder) {
            Sidebar.loadFolderTree(App.currentFolder);
          }
        }
        Utils.toast(`Удалено отбракованных: ${deleted.length}`, 'success');
        return deleted.length;
      }
      Utils.toast('Не удалось удалить отбракованные файлы', 'warning');
      return 0;
    } catch (err) {
      Utils.toast(`Ошибка удаления отбракованных: ${err}`, 'error');
      return 0;
    }
  }

  async function copyDevelopSettings() {
    const selected = getSelectedImages();
    if (!selected.length) {
      Utils.toast('Выберите фото для копирования настроек проявки', 'warning');
      return null;
    }
    const img = selected[0];
    let settingsJson = null;

    if (typeof API !== 'undefined' && typeof API.getDevelopSettings === 'function') {
      try {
        const res = await API.getDevelopSettings(img.path);
        if (res && typeof res === 'string' && res.trim() !== '' && res.trim() !== '{}') {
          settingsJson = res;
        }
      } catch (_err) {
        // fallback below
      }
    }
    if (!settingsJson && img.develop_settings && img.develop_settings.trim() !== '') {
      settingsJson = img.develop_settings;
    }
    if (!settingsJson && typeof Editor !== 'undefined' && typeof Editor.getClipboardSettings === 'function') {
      const edClip = Editor.getClipboardSettings();
      if (edClip) {
        settingsJson = typeof edClip === 'string' ? edClip : JSON.stringify(edClip);
      }
    }

    if (!settingsJson) {
      Utils.toast('У выбранного фото нет настроек проявки', 'info');
      return null;
    }

    saveDevelopClipboard(settingsJson);
    showCullFeedback('🎨 Настройки проявки скопированы', 'var(--accent-primary)');
    return settingsJson;
  }

  function setDevelopClipboard(settings) {
    if (!settings) {
      saveDevelopClipboard(null);
      return;
    }
    const json = typeof settings === 'string' ? settings : JSON.stringify(settings);
    saveDevelopClipboard(json);
  }

  async function pasteDevelopSettings() {
    const selected = getSelectedImages();
    if (!selected.length) {
      Utils.toast('Выберите фото для вставки настроек проявки', 'warning');
      return 0;
    }

    let settingsJson = loadDevelopClipboard() || developClipboard;
    if (!settingsJson && typeof Editor !== 'undefined' && typeof Editor.getClipboardSettings === 'function') {
      const edClip = Editor.getClipboardSettings();
      if (edClip) {
        settingsJson = typeof edClip === 'string' ? edClip : JSON.stringify(edClip);
      }
    }

    if (!settingsJson) {
      Utils.toast('Буфер проявки пуст (сначала нажмите Ctrl+Shift+C)', 'warning');
      return 0;
    }

    const paths = selected.map(i => i.path);
    try {
      let count = paths.length;
      if (typeof API !== 'undefined' && typeof API.batchApplyDevelopSettings === 'function') {
        count = await API.batchApplyDevelopSettings(paths, settingsJson);
      }
      selected.forEach(img => {
        img.develop_settings = settingsJson;
        img.has_edits = true;
      });
      if (filterState.mediaType === 'edited') {
        applyFilters({ sync: true });
      } else {
        patchVisibleSelectedCards(selected);
      }
      showCullFeedback(`🖌️ Проявка применена (${count || paths.length})`, 'var(--color-success)');
      return count;
    } catch (err) {
      Utils.toast(`Ошибка применения проявки: ${err}`, 'error');
      return 0;
    }
  }

  function resetAllFilters() {
    filterState.collection = 'all';
    filterState.flag = 'all';
    filterState.minRating = 0;
    filterState.colorLabels.clear();
    filterState.mediaType = 'all';
    filterState.camera = '';
    filterState.lens = '';
    filterState.iso = '';
    filterState.folder = '';
    filterState.tag = '';
    searchQuery = '';
    const si = document.getElementById('search-input');
    if (si) si.value = '';
    if (typeof Tags !== 'undefined' && typeof Tags.clearFilterState === 'function') {
      Tags.clearFilterState();
    }
    if (typeof Search !== 'undefined' && typeof Search.clearSemanticSearch === 'function' && Search.isSemanticSearchActive) {
      Search.clearSemanticSearch();
    } else {
      semanticPathScoreMap = null;
    }
    syncLeftSidebarActive();
    syncFilterBarUi();
    applyFilters({ sync: true });
  }

  function setComposableFilter(patch = {}) {
    if (patch.collection !== undefined) filterState.collection = patch.collection;
    if (patch.flag !== undefined) filterState.flag = patch.flag;
    if (patch.minRating !== undefined) filterState.minRating = Number(patch.minRating) || 0;
    if (patch.colorLabels !== undefined) {
      filterState.colorLabels = patch.colorLabels instanceof Set ? new Set(patch.colorLabels) : new Set(patch.colorLabels || []);
    }
    if (patch.mediaType !== undefined) filterState.mediaType = patch.mediaType;
    if (patch.camera !== undefined) filterState.camera = patch.camera || '';
    if (patch.lens !== undefined) filterState.lens = patch.lens || '';
    if (patch.iso !== undefined) filterState.iso = patch.iso || '';
    if (patch.folder !== undefined) filterState.folder = patch.folder || '';
    if (patch.tag !== undefined) filterState.tag = patch.tag || '';
    syncLeftSidebarActive();
    syncFilterBarUi();
    applyFilters({ sync: true });
  }

  function removeImages(paths) {
    const pathSet = new Set(paths);
    allImages = allImages.filter(i => !pathSet.has(i.path));
    let quickChanged = false;
    paths.forEach(p => {
      selectedPaths.delete(p);
      if (quickCollectionPaths.delete(p)) quickChanged = true;
    });
    if (quickChanged) saveQuickCollection();
    lastSelectedIndex = -1;
    selectionAnchorIndex = -1;
    applyFilters({ sync: true });
    updateBadges();
    populateMetadataFacets();
    if (typeof Sidebar !== 'undefined') {
      Sidebar.updateLibraryStats(allImages);
    }
  }

  function setDuplicateGroups(groups) {
    duplicateGroups = groups;
    for (let i = 0; i < allImages.length; i++) {
      allImages[i].group_id = null;
      allImages[i].is_best_in_group = false;
    }
    const byPath = new Map(allImages.map(i => [i.path, i]));
    groups.forEach(group => {
      group.images.forEach(path => {
        const img = byPath.get(path);
        if (img) {
          img.group_id = group.group_id;
          img.is_best_in_group = path === group.best_path;
        }
      });
    });
    applyFilters();
    updateBadges();
  }

  function renameSelectedPath(oldPath, newPath) {
    if (selectedPaths.delete(oldPath)) {
      selectedPaths.add(newPath);
    }
    if (quickCollectionPaths.delete(oldPath)) {
      quickCollectionPaths.add(newPath);
      saveQuickCollection();
    }
  }

  // v3: folder filtering
  function filterByFolder(folderPath) {
    filterState.folder = folderPath || '';
    filterState.collection = 'all';
    filterState.flag = 'all';
    syncLeftSidebarActive();
    syncFilterBarUi();
    applyFilters({ sync: true });
  }

  // v3: tag filtering
  function filterByTag(tag) {
    filterState.tag = tag || '';
    syncFilterBarUi();
    applyFilters({ sync: true });
  }

  function clearTagFilter() {
    filterState.tag = '';
    syncFilterBarUi();
    applyFilters({ sync: true });
  }

  // v3: get all unique tags
  function getAllTags() {
    const tagSet = new Set();
    allImages.forEach(img => {
      if (img.tags) img.tags.forEach(t => tagSet.add(t));
    });
    return Array.from(tagSet).sort();
  }

  // v3: add tags to selected images
  function addTagToSelected(tag) {
    getSelectedImages().forEach(img => {
      if (!img.tags) img.tags = [];
      if (!img.tags.includes(tag)) {
        img.tags.push(tag);
        persistPhotoMetadata(img);
      }
    });
  }

  // v3: remove tag from selected images
  function removeTagFromSelected(tag) {
    getSelectedImages().forEach(img => {
      if (img.tags) {
        img.tags = img.tags.filter(t => t !== tag);
        persistPhotoMetadata(img);
      }
    });
  }

  return {
    init, setImages, addImage, applyFilters, getSelectedImages,
    clearSelection, selectAll, invertSelection, navigateSelection, deselectPath,
    setRating, setColorLabel, setFlagStatus,
    removeImages, setDuplicateGroups, getFilteredImages: () => filteredImages,
    getAllImages: () => allImages, updateStatusBar, patchVisibleSelectedCards,
    // v3 additions
    filterByFolder, filterByTag, clearTagFilter, getAllTags,
    addTagToSelected, removeTagFromSelected, addImageBatch,
    setSemanticSearchResults, clearSemanticSearch, renameSelectedPath,
    // v4 Lightroom Library Pro additions
    persistPhotoMetadata,
    setAutoAdvance,
    toggleAutoAdvance,
    isAutoAdvance: () => autoAdvance,
    toggleQuickCollection,
    isInQuickCollection: (path) => quickCollectionPaths.has(path),
    getQuickCollectionPaths: () => Array.from(quickCollectionPaths),
    deleteRejected,
    copyDevelopSettings,
    pasteDevelopSettings,
    setDevelopClipboard,
    resetAllFilters,
    setComposableFilter,
    getFilterState: () => ({ ...filterState, colorLabels: Array.from(filterState.colorLabels) }),
    showSingleRenameModal,
  };
})();

// ─── Context Menu ───
const ContextMenu = (() => {
  const menu = () => document.getElementById('context-menu');
  let _currentImage = null;

  function init() {
    document.addEventListener('click', () => hide());
    document.addEventListener('contextmenu', (e) => {
      if (!e.target.closest('.thumb-card')) hide();
    });

    const m = menu();
    if (!m) return;
    m.querySelectorAll('button[data-action]').forEach(btn => {
      btn.addEventListener('click', () => {
        handleAction(btn.dataset.action);
        hide();
      });
    });
  }

  function show(x, y, image) {
    _currentImage = image;
    const m = menu();
    if (!m) return;
    m.style.left = `${Math.min(x, window.innerWidth - 220)}px`;
    m.style.top = `${Math.min(y, window.innerHeight - 400)}px`;
    m.classList.remove('hidden');
  }

  function hide() {
    const m = menu();
    if (m) m.classList.add('hidden');
  }

  async function handleAction(action) {
    const selected = Gallery.getSelectedImages();
    if (!selected.length) return;

    switch (action) {
      case 'edit':
        App.openEditor(selected[0]);
        break;
      case 'view-fullscreen':
        Viewer.open(selected[0]);
        break;
      case 'survey':
        if (typeof SurveyMode !== 'undefined') SurveyMode.open(selected);
        break;
      case 'quick-collection':
        Gallery.toggleQuickCollection(selected.map(i => i.path));
        break;
      case 'copy-develop':
        await Gallery.copyDevelopSettings();
        break;
      case 'paste-develop':
        await Gallery.pasteDevelopSettings();
        break;
      case 'copy': {
        try {
          const dest = await API.openFolderDialog();
          if (dest) {
            const count = await API.copyFiles(selected.map(i => i.path), dest);
            Utils.toast(`Скопировано файлов: ${count}`, 'success');
          }
        } catch (err) {
          Utils.toast(`Ошибка копирования: ${err}`, 'error');
        }
        break;
      }
      case 'move': {
        try {
          const dest = await API.openFolderDialog();
          if (dest) {
            const sourcePaths = selected.map(i => i.path);
            const moved = await API.moveFiles(sourcePaths, dest);
            if (Array.isArray(moved) && moved.length > 0) {
              const removedSources = typeof Utils.resolveMovedSourcePaths === 'function'
                ? Utils.resolveMovedSourcePaths(sourcePaths, moved)
                : (moved.length === sourcePaths.length ? sourcePaths : moved);
              if (removedSources.length > 0) Gallery.removeImages(removedSources);
              if (typeof Sidebar !== 'undefined') {
                Sidebar.clearPreview();
                if (typeof App !== 'undefined' && App.currentFolder) {
                  Sidebar.loadFolderTree(App.currentFolder);
                }
              }
              Utils.toast(`Перемещено файлов: ${moved.length}`, 'success');
            } else {
              Utils.toast('Не удалось переместить файлы', 'warning');
            }
          }
        } catch (err) {
          Utils.toast(`Ошибка перемещения: ${err}`, 'error');
        }
        break;
      }
      case 'rename': {
        if (selected.length === 1) {
          Gallery.showSingleRenameModal(selected[0]);
        } else if (selected.length > 1) {
          if (typeof BatchOps !== 'undefined') {
            BatchOps.showRenameModal();
          }
        }
        break;
      }
      case 'export': {
        if (typeof BatchOps !== 'undefined') {
          BatchOps.showExportModal();
        }
        break;
      }
      case 'delete': {
        try {
          const ok = await API.askConfirm(`Удалить ${selected.length} файл(ов) в корзину WiPhoto?`);
          if (ok) {
            const deleted = await API.deleteFiles(selected.map(i => i.path));
            if (Array.isArray(deleted) && deleted.length > 0) {
              Gallery.removeImages(deleted);
              if (typeof Sidebar !== 'undefined') {
                Sidebar.clearPreview();
                if (typeof App !== 'undefined' && App.currentFolder) {
                  Sidebar.loadFolderTree(App.currentFolder);
                }
              }
              Utils.toast(`Удалено: ${deleted.length}`, 'success');
            } else {
              Utils.toast('Не удалось удалить файлы', 'warning');
            }
          }
        } catch (err) {
          Utils.toast(`Ошибка удаления: ${err}`, 'error');
        }
        break;
      }
      case 'rate-5': Gallery.setRating(5); break;
      case 'rate-3': Gallery.setRating(3); break;
      case 'rate-0': Gallery.setRating(0); break;
      case 'label-red': Gallery.setColorLabel('red'); break;
      case 'label-yellow': Gallery.setColorLabel('yellow'); break;
      case 'label-green': Gallery.setColorLabel('green'); break;
      case 'label-blue': Gallery.setColorLabel('blue'); break;
      case 'label-purple': Gallery.setColorLabel('purple'); break;
      case 'flag-pick': Gallery.setFlagStatus('picked'); break;
      case 'flag-reject': Gallery.setFlagStatus('rejected'); break;
      case 'flag-none': Gallery.setFlagStatus(''); break;
      case 'find-similar':
        App.showDuplicateFinder();
        break;
    }
  }

  return { init, show, hide };
})();

// ─── Survey Mode (N) — Side-by-side 2–6 photo culling ───
const SurveyMode = (() => {
  let surveyItems = [];
  let focusedIndex = 0;
  let isInitialized = false;

  const viewerEl = () => (typeof document !== 'undefined' ? document.getElementById('survey-viewer') : null);
  const gridEl = () => (typeof document !== 'undefined' ? document.getElementById('survey-grid') : null);
  const countEl = () => (typeof document !== 'undefined' ? document.getElementById('survey-count') : null);

  function init() {
    if (isInitialized || typeof document === 'undefined') return;
    isInitialized = true;
    document.getElementById('survey-close')?.addEventListener('click', close);
  }

  function isOpen() {
    const el = viewerEl();
    return Boolean(el && !el.classList.contains('hidden'));
  }

  function open(images) {
    init();
    const list = Array.isArray(images) ? images : (typeof Gallery !== 'undefined' ? Gallery.getSelectedImages() : []);
    if (!list || list.length < 2) {
      if (typeof Utils !== 'undefined' && typeof Utils.toast === 'function') {
        Utils.toast('Выберите от 2 до 6 фото для режима обзора (N)', 'warning');
      }
      return false;
    }
    surveyItems = list.slice(0, 6);
    focusedIndex = 0;
    const el = viewerEl();
    if (el) el.classList.remove('hidden');
    render();
    return true;
  }

  function close() {
    const el = viewerEl();
    if (el) el.classList.add('hidden');
    const grid = gridEl();
    if (grid) grid.innerHTML = '';
    surveyItems = [];
    focusedIndex = 0;
  }

  function dismissAt(index) {
    if (index < 0 || index >= surveyItems.length) return;
    const [removed] = surveyItems.splice(index, 1);
    if (removed && typeof Gallery !== 'undefined' && typeof Gallery.deselectPath === 'function') {
      Gallery.deselectPath(removed.path);
    }
    if (surveyItems.length === 0) {
      close();
      return;
    }
    if (focusedIndex >= surveyItems.length) {
      focusedIndex = surveyItems.length - 1;
    }
    render();
  }

  function moveFocus(delta) {
    if (surveyItems.length === 0) return;
    focusedIndex = (focusedIndex + delta + surveyItems.length) % surveyItems.length;
    const grid = gridEl();
    if (grid) {
      grid.querySelectorAll('.survey-card').forEach((card, idx) => {
        card.classList.toggle('focused', idx === focusedIndex);
      });
    }
  }

  function updateFocusedImage(mutator) {
    const img = surveyItems[focusedIndex];
    if (!img) return;
    mutator(img);
    if (typeof Gallery !== 'undefined') {
      Gallery.persistPhotoMetadata(img);
      Gallery.patchVisibleSelectedCards([img]);
      Gallery.updateStatusBar();
    }
    render();
  }

  function render() {
    const grid = gridEl();
    if (!grid) return;
    const cnt = countEl();
    if (cnt) cnt.textContent = `${surveyItems.length} фото`;

    grid.dataset.count = String(surveyItems.length);
    grid.innerHTML = '';

    surveyItems.forEach((img, idx) => {
      const card = Utils.el('div', {
        className: `survey-card${idx === focusedIndex ? ' focused' : ''}${img.flag_status === 'picked' ? ' picked' : ''}${img.flag_status === 'rejected' ? ' rejected' : ''}`,
        onClick: () => {
          focusedIndex = idx;
          grid.querySelectorAll('.survey-card').forEach((c, i) => c.classList.toggle('focused', i === idx));
        }
      });

      const dismissBtn = Utils.el('button', {
        type: 'button',
        className: 'survey-dismiss-btn',
        title: 'Убрать из обзора',
        textContent: '×',
        onClick: (e) => {
          e.stopPropagation();
          dismissAt(idx);
        }
      });

      const imgEl = Utils.el('img', {
        className: 'survey-img',
        alt: img.filename || ''
      });
      const previewTarget = (!img.is_raw && !img.is_video && img.path) ? img.path : (img.thumbnail || '');
      if (previewTarget) {
        imgEl.src = Utils.assetUrl(previewTarget);
      }
      if (typeof API !== 'undefined' && typeof API.loadFullImage === 'function' && img.path && !img.is_video) {
        API.loadFullImage(img.path, 1200)
          .then(fullPath => {
            if (fullPath && surveyItems.includes(img)) {
              imgEl.src = Utils.assetUrl(fullPath);
            }
          })
          .catch(() => {});
      }

      const metaParts = [img.filename || ''];
      if (img.camera_model) metaParts.push(img.camera_model);
      if (img.iso) metaParts.push(`ISO ${img.iso}`);

      const stars = [1, 2, 3, 4, 5].map(r => Utils.el('button', {
        type: 'button',
        className: `survey-star-btn${(img.rating || 0) >= r ? ' active' : ''}`,
        textContent: '★',
        onClick: (e) => {
          e.stopPropagation();
          focusedIndex = idx;
          img.rating = img.rating === r ? 0 : r;
          if (typeof Gallery !== 'undefined') {
            Gallery.persistPhotoMetadata(img);
            Gallery.patchVisibleSelectedCards([img]);
            Gallery.updateStatusBar();
          }
          render();
        }
      }));

      const controls = Utils.el('div', { className: 'survey-card-footer' }, [
        Utils.el('div', { className: 'survey-card-meta', textContent: metaParts.filter(Boolean).join(' • ') }),
        Utils.el('div', { className: 'survey-card-actions' }, [
          Utils.el('button', {
            type: 'button',
            className: `survey-flag-btn pick${img.flag_status === 'picked' ? ' active' : ''}`,
            title: 'Выбрать (P)',
            textContent: '✓',
            onClick: (e) => {
              e.stopPropagation();
              focusedIndex = idx;
              img.flag_status = img.flag_status === 'picked' ? '' : 'picked';
              if (typeof Gallery !== 'undefined') {
                Gallery.persistPhotoMetadata(img);
                Gallery.patchVisibleSelectedCards([img]);
              }
              render();
            }
          }),
          Utils.el('button', {
            type: 'button',
            className: `survey-flag-btn reject${img.flag_status === 'rejected' ? ' active' : ''}`,
            title: 'Отклонить (X)',
            textContent: '✗',
            onClick: (e) => {
              e.stopPropagation();
              focusedIndex = idx;
              img.flag_status = img.flag_status === 'rejected' ? '' : 'rejected';
              if (typeof Gallery !== 'undefined') {
                Gallery.persistPhotoMetadata(img);
                Gallery.patchVisibleSelectedCards([img]);
              }
              render();
            }
          }),
          Utils.el('div', { className: 'survey-stars' }, stars),
          img.color_label ? Utils.el('span', { className: `survey-color-dot ${img.color_label}` }) : null
        ])
      ]);

      card.appendChild(dismissBtn);
      card.appendChild(imgEl);
      card.appendChild(controls);
      grid.appendChild(card);
    });
  }

  return {
    init,
    open,
    close,
    dismissAt,
    moveFocus,
    updateFocusedImage,
    isOpen,
    getItems: () => [...surveyItems],
    getFocusedIndex: () => focusedIndex,
  };
})();

window.Gallery = Gallery;
window.ContextMenu = ContextMenu;
window.SurveyMode = SurveyMode;

