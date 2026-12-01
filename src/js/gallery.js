// ═══ Gallery Module ═══
// v3.0 — VirtualGrid integration, folder filtering, drag support

const Gallery = (() => {
  let allImages = [];
  let filteredImages = [];
  let selectedPaths = new Set();
  let lastSelectedIndex = -1;
  let selectionAnchorIndex = -1;
  let currentFilter = 'all';
  let currentSort = 'name';
  let searchQuery = '';
  let thumbSize = 180;
  let duplicateGroups = [];
  let currentFolderFilter = '';  // v3: folder-level filtering
  let currentTagFilter = '';     // v3: tag filtering
  let semanticPathScoreMap = null; // Map<path, score> for CLIP semantic search
  let cachedFilteredBytes = 0;
  let scanRefreshTimer = null;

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

  function init() {
    // Initialize VirtualGrid
    const scrollContainer = document.getElementById('view-gallery');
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
        grid().style.setProperty('--thumb-size', `${thumbSize}px`);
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

    // Sort
    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', (e) => {
        currentSort = e.target.value;
        applyFilters();
      });
    }

    // Filter buttons
    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        currentFilter = btn.dataset.filter;
        currentFolderFilter = '';
        applyFilters();

        if (currentFilter === 'duplicates' && (!duplicateGroups || duplicateGroups.length === 0)) {
          if (typeof Settings !== 'undefined' && typeof Settings.showDuplicateFinder === 'function') {
            Settings.showDuplicateFinder();
          }
        }
      });
    });

    // Collection buttons
    document.querySelectorAll('.collection-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.collection === 'trash') {
          if (typeof Trash !== 'undefined') {
            Trash.open();
          }
          return;
        }
        currentFilter = btn.dataset.collection;
        currentFolderFilter = '';
        applyFilters();
      });
    });

    // Click outside to deselect
    grid().addEventListener('click', (e) => {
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
  }

  function scheduleScanRefresh() {
    if (scanRefreshTimer) return;
    scanRefreshTimer = setTimeout(() => {
      scanRefreshTimer = null;
      updateBadges();
      applyFilters();
      if (typeof Sidebar !== 'undefined') {
        Sidebar.updateLibraryStats(allImages);
      }
    }, 450);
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
    updateBadges();
    applyFilters();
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
    for (let i = 0; i < allImages.length; i++) {
      const img = allImages[i];
      if (img.faces_count > 0) faces++;
      if (img.is_video) videos++;
      if (img.is_raw) raw++;
      if (img.gps_location) gps++;
      if (img.rating > 0) rated++;
    }
    set('badge-all', allImages.length);
    set('badge-faces', faces);
    set('badge-videos', videos);
    set('badge-raw', raw);
    set('badge-gps', gps);
    set('badge-rated', rated);
  }

  function applyFilters() {
    let images = [...allImages];

    // Semantic CLIP Search Filter
    if (semanticPathScoreMap !== null) {
      images = images.filter(i => semanticPathScoreMap.has(i.path));
    }

    // Folder filter (v3) — normalized for Windows drive roots & case-insensitivity
    if (currentFolderFilter) {
      images = images.filter(i => {
        if (typeof Utils !== 'undefined' && typeof Utils.isSameOrSubpath === 'function') {
          return Utils.isSameOrSubpath(Utils.getDirname(i.path), currentFolderFilter);
        }
        const sep = i.path.includes('/') ? '/' : '\\';
        const dir = i.path.substring(0, i.path.lastIndexOf(sep));
        return dir === currentFolderFilter || dir.startsWith(currentFolderFilter + sep);
      });
    }

    // Filter
    switch (currentFilter) {
      case 'best':
        images = images.filter(i => i.is_best_in_group);
        break;
      case 'duplicates':
        images = images.filter(i => i.group_id);
        break;
      case 'picked':
        images = images.filter(i => i.flag_status === 'picked');
        break;
      case 'rejected':
        images = images.filter(i => i.flag_status === 'rejected');
        break;
      case 'faces':
        images = images.filter(i => i.faces_count > 0);
        break;
      case 'videos':
        images = images.filter(i => i.is_video);
        break;
      case 'raw':
        images = images.filter(i => i.is_raw);
        break;
      case 'gps':
        images = images.filter(i => i.gps_location);
        break;
      case 'rated':
        images = images.filter(i => i.rating > 0);
        break;
      case 'trash':
        // Handled separately via trash modal
        break;
    }

    // Tag filter (v3)
    if (currentTagFilter) {
      images = images.filter(i => i.tags && i.tags.includes(currentTagFilter));
    }

    // Search
    if (searchQuery) {
      images = images.filter(i => {
        const nameMatch = i.filename.toLowerCase().includes(searchQuery);
        const tagMatch = i.tags && i.tags.some(t => t.toLowerCase().includes(searchQuery));
        const cameraMatch = i.camera_model && i.camera_model.toLowerCase().includes(searchQuery);
        return nameMatch || tagMatch || cameraMatch;
      });
    }

    // Sort
    if (semanticPathScoreMap !== null && currentSort === 'name') {
      images.sort((a, b) => (semanticPathScoreMap.get(b.path) || 0) - (semanticPathScoreMap.get(a.path) || 0));
    } else {
      images.sort((a, b) => {
        switch (currentSort) {
          case 'date': return (b.date_taken || '').localeCompare(a.date_taken || '');
          case 'size': return b.file_size - a.file_size;
          case 'camera': return (a.camera_model || '').localeCompare(b.camera_model || '');
          case 'rating': return b.rating - a.rating;
          default: return a.filename.localeCompare(b.filename);
        }
      });
    }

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
    renderGrid();
    if (typeof Tags !== 'undefined') {
      Tags.renderGlobalTags();
    }
  }

  function renderGrid() {
    // Note: Do NOT clear selectedPaths here so background scan updates do not wipe selection state.
    Logger.debug('Gallery', "renderGrid: filteredImages count: " + filteredImages.length);

    if (filteredImages.length === 0) {
      Logger.debug('Gallery', "renderGrid: emptyState shown");
      VirtualGrid.setItems([], thumbSize);
      emptyState().classList.remove('hidden');
      grid().classList.add('hidden');
      updateStatusBar();
      return;
    }

    Logger.debug('Gallery', "renderGrid: displaying grid and calling VirtualGrid.setItems");
    emptyState().classList.add('hidden');
    grid().classList.remove('hidden');
    grid().style.setProperty('--thumb-size', `${thumbSize}px`);

    // Use VirtualGrid for rendering
    VirtualGrid.setItems(filteredImages, thumbSize);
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
      flagEl.textContent = flagChar;
      flagEl.style.cssText = flagStyle;
    } else if (flagEl) {
      flagEl.remove();
    }

    // Badges
    let badgesEl = card.querySelector('.thumb-badges');
    if (badgesEl) badgesEl.remove();

    const badges = Utils.el('div', { className: 'thumb-badges' });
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

    card.className = `thumb-card${img.flag_status === 'picked' ? ' picked' : ''}${img.flag_status === 'rejected' ? ' rejected' : ''}${isSelected ? ' selected' : ''}`;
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
    if (img.is_video) {
      Viewer.open(img);
      return;
    }
    App.openEditor(img);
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
    const selected = getSelectedImages();
    if (selected.length === 1) {
      Sidebar.showPreview(selected[0]);
    }
  }

  function selectAll() {
    filteredImages.forEach((img, i) => {
      selectPath(img.path, i);
    });
    updateStatusBar();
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

  function setRating(rating) {
    const selected = getSelectedImages();
    if (!selected.length) return;
    selected.forEach(img => {
      img.rating = rating;
      API.writeXmpSidecar(img.path, img.rating, img.color_label, img.flag_status, img.tags || [])
        .catch(err => Logger.error('Gallery', 'Failed to write XMP sidecar on setRating:', err));
    });
    updateBadges();
    if (currentFilter === 'rated' || currentSort === 'rating') {
      applyFilters();
    } else {
      patchVisibleSelectedCards(selected);
      updateStatusBar();
    }
  }

  function setColorLabel(color) {
    const selected = getSelectedImages();
    if (!selected.length) return;
    selected.forEach(img => {
      img.color_label = img.color_label === color ? '' : color;
      API.writeXmpSidecar(img.path, img.rating, img.color_label, img.flag_status, img.tags || [])
        .catch(err => Logger.error('Gallery', 'Failed to write XMP sidecar on setColorLabel:', err));
    });
    patchVisibleSelectedCards(selected);
  }

  function setFlagStatus(status) {
    const selected = getSelectedImages();
    if (!selected.length) return;
    selected.forEach(img => {
      img.flag_status = status;
      API.writeXmpSidecar(img.path, img.rating, img.color_label, img.flag_status, img.tags || [])
        .catch(err => Logger.error('Gallery', 'Failed to write XMP sidecar on setFlagStatus:', err));
    });
    if (currentFilter === 'picked' || currentFilter === 'rejected') {
      applyFilters();
    } else {
      patchVisibleSelectedCards(selected);
    }
  }

  function removeImages(paths) {
    const pathSet = new Set(paths);
    allImages = allImages.filter(i => !pathSet.has(i.path));
    paths.forEach(p => selectedPaths.delete(p));
    lastSelectedIndex = -1;
    selectionAnchorIndex = -1;
    applyFilters();
    updateBadges();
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
  }

  // v3: folder filtering
  function filterByFolder(folderPath) {
    currentFolderFilter = folderPath;
    currentFilter = 'all';
    document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    const allBtn = document.querySelector('.filter-btn[data-filter="all"]');
    if (allBtn) allBtn.classList.add('active');
    applyFilters();
  }

  // v3: tag filtering
  function filterByTag(tag) {
    currentTagFilter = tag;
    applyFilters();
  }

  function clearTagFilter() {
    currentTagFilter = '';
    applyFilters();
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
        API.writeXmpSidecar(img.path, img.rating, img.color_label, img.flag_status, img.tags)
          .catch(err => Logger.error('Gallery', 'Failed to write XMP sidecar on addTagToSelected:', err));
      }
    });
  }

  // v3: remove tag from selected images
  function removeTagFromSelected(tag) {
    getSelectedImages().forEach(img => {
      if (img.tags) {
        img.tags = img.tags.filter(t => t !== tag);
        API.writeXmpSidecar(img.path, img.rating, img.color_label, img.flag_status, img.tags)
          .catch(err => Logger.error('Gallery', 'Failed to write XMP sidecar on removeTagFromSelected:', err));
      }
    });
  }

  return {
    init, setImages, addImage, applyFilters, getSelectedImages,
    clearSelection, selectAll, invertSelection, navigateSelection, setRating, setColorLabel, setFlagStatus,
    removeImages, setDuplicateGroups, getFilteredImages: () => filteredImages,
    getAllImages: () => allImages, updateStatusBar,
    // v3 additions
    filterByFolder, filterByTag, clearTagFilter, getAllTags,
    addTagToSelected, removeTagFromSelected, addImageBatch,
    setSemanticSearchResults, clearSemanticSearch, renameSelectedPath,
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
            const moved = await API.moveFiles(selected.map(i => i.path), dest);
            if (Array.isArray(moved) && moved.length > 0) {
              Gallery.removeImages(moved);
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
          const img = selected[0];
          const oldName = img.filename || '';
          const lastDot = oldName.lastIndexOf('.');
          const hasExt = lastDot > 0;
          const ext = hasExt ? oldName.slice(lastDot + 1) : '';
          const stem = hasExt ? oldName.slice(0, lastDot) : oldName;
          const rawNewName = prompt('Новое имя файла:', stem);
          const newName = rawNewName !== null ? rawNewName.trim() : null;
          if (newName && newName !== stem) {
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
              Gallery.renameSelectedPath(oldPath, newPath);
              Gallery.applyFilters();
              if (typeof Sidebar !== 'undefined') {
                Sidebar.showPreview(img);
              }
              Utils.toast('Файл переименован', 'success');
            } catch (err) {
              Utils.toast(`Ошибка переименования: ${err}`, 'error');
            }
          }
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

window.Gallery = Gallery;
window.ContextMenu = ContextMenu;

