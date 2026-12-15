// ═══ Virtual Grid — Performant Scrolling for Large Galleries ═══
// Renders only visible cards + a small buffer. Critical for 10K+ image libraries.

const VirtualGrid = (() => {
  let container = null;
  let scrollContainer = null;
  let items = [];
  let thumbSize = 180;
  let gap = 6;
  let columns = 1;
  let rowHeight = 0;
  let totalRows = 0;
  let visibleStartRow = -1;
  let visibleEndRow = -1;
  let bufferRows = 3;

  // DOM recycling pool and active card map
  const MAX_POOL_SIZE = 150;
  let cardPool = []; // Pool of detached .thumb-card DOM elements for reuse
  let activeCardMap = new Map(); // Map<index, HTMLElement> for currently rendered cards

  // Cached container dimensions to avoid layout reads during scroll
  let cachedContainerWidth = 0;
  let cachedViewportHeight = 0;

  // Frame lock for rAF scroll handling
  let ticking = false;

  let contentArea = null;
  let isActive = false;
  let resizeObserver = null;

  let worker = null;
  let workerResolvers = new Map();
  let workerMsgId = 0;
  let sortToken = 0;

  function rejectPendingWorker(reason) {
    for (const pending of workerResolvers.values()) {
      pending.reject(reason);
    }
    workerResolvers.clear();
  }

  function ensureWorker() {
    if (worker) return worker;
    if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
    try {
      worker = new Worker('js/grid-worker.js');
      worker.onmessage = (e) => {
        const { id, type, data, error } = e.data || {};
        if (!workerResolvers.has(id)) return;
        const pending = workerResolvers.get(id);
        workerResolvers.delete(id);
        if (type === 'error') {
          pending.reject(new Error(error || 'Worker error'));
        } else {
          pending.resolve(data);
        }
      };
      worker.onerror = (err) => {
        rejectPendingWorker(err instanceof Error ? err : new Error(err?.message || 'Worker failed'));
        try {
          worker.terminate();
        } catch (_e) {
          // ignore
        }
        worker = null;
      };
      return worker;
    } catch (_e) {
      worker = null;
      return null;
    }
  }

  function postToWorker(type, data) {
    return new Promise((resolve, reject) => {
      const w = ensureWorker();
      if (!w) {
        reject(new Error('Worker unavailable'));
        return;
      }
      const id = ++workerMsgId;
      workerResolvers.set(id, { resolve, reject });
      w.postMessage({ type, data, id });
    });
  }

  // Callbacks
  let cardRenderer = null;

  function clearRecycledCard(card) {
    if (!card || typeof card.querySelector !== 'function') return;
    const img = card.querySelector('img');
    if (img) {
      img.onload = null;
      img.onerror = null;
      if (typeof img.removeAttribute === 'function') {
        img.removeAttribute('src');
      } else {
        img.src = '';
      }
    }
  }

  function pushToPool(card) {
    clearRecycledCard(card);
    if (cardPool.length < MAX_POOL_SIZE) {
      cardPool.push(card);
    }
  }

  function resetRenderedCards() {
    for (const card of activeCardMap.values()) {
      if (card.parentNode) {
        card.parentNode.removeChild(card);
      }
      pushToPool(card);
    }
    activeCardMap.clear();
    visibleStartRow = -1;
    visibleEndRow = -1;
  }

  function init(config) {
    if (scrollContainer && typeof scrollContainer.removeEventListener === 'function') {
      scrollContainer.removeEventListener('scroll', onScroll);
    }
    if (resizeObserver) {
      resizeObserver.disconnect();
    }

    container = config.container;
    scrollContainer = config.scrollContainer;
    cardRenderer = config.cardRenderer;

    // Create layout structure
    contentArea = Utils.el('div', { className: 'vgrid-content' });
    contentArea.style.position = 'absolute';
    contentArea.style.top = '0';
    contentArea.style.left = '0';
    contentArea.style.right = '0';

    // Listen to scroll events with rAF frame lock & passive listener
    scrollContainer.addEventListener('scroll', onScroll, { passive: true });

    // Track container resizes and cache dimensions
    resizeObserver = new ResizeObserver(Utils.debounce(() => {
      if (isActive) {
        requestAnimationFrame(() => {
          recalculate();
          renderVisible();
        });
      }
    }, 100));
    resizeObserver.observe(scrollContainer);
  }

  function setItems(newItems, newThumbSize) {
    Logger.debug('VirtualGrid', "setItems called, newItems count: " + newItems.length);
    items = newItems;
    thumbSize = newThumbSize || thumbSize;
    isActive = true;
    ++sortToken;

    resetRenderedCards();

    // Reset layout containers
    container.innerHTML = '';
    container.style.position = 'relative';
    container.appendChild(contentArea);

    recalculate();
    renderVisible();
  }

  function updateItems(newItems, newThumbSize) {
    if (!isActive || !contentArea || contentArea.parentNode !== container || newItems.length === 0) {
      setItems(newItems, newThumbSize);
      return;
    }

    items = newItems;
    if (newThumbSize) thumbSize = newThumbSize;
    ++sortToken;

    recalculate();

    // Reconcile active cards in-place so existing visible cards do not flicker or reload
    for (const [idx, card] of Array.from(activeCardMap.entries())) {
      if (idx >= items.length) {
        if (card.parentNode) card.parentNode.removeChild(card);
        activeCardMap.delete(idx);
        pushToPool(card);
      } else {
        const item = items[idx];
        if (!item || card.dataset?.path !== item.path) {
          if (card.parentNode) card.parentNode.removeChild(card);
          activeCardMap.delete(idx);
          pushToPool(card);
        }
      }
    }

    visibleStartRow = -1;
    visibleEndRow = -1;
    renderVisible();
  }

  function updateThumbSize(newSize) {
    thumbSize = newSize;
    if (isActive) {
      resetRenderedCards();
      recalculate();
      renderVisible();
    }
  }

  function recalculate() {
    if (!scrollContainer) return;
    const prevColumns = columns;
    const prevRowHeight = rowHeight;

    cachedContainerWidth = Math.max(0, scrollContainer.clientWidth - 16);
    cachedViewportHeight = scrollContainer.clientHeight || 0;

    columns = Math.max(1, Math.floor((cachedContainerWidth + gap) / (thumbSize + gap)));
    const innerWidth = Math.max(0, cachedContainerWidth - 8);
    const cellSize = cachedContainerWidth > 0
      ? Math.max(1, (innerWidth - gap * (columns - 1)) / columns)
      : thumbSize;
    rowHeight = cellSize + gap;
    totalRows = Math.ceil(items.length / columns);

    if (prevColumns !== columns || prevRowHeight !== rowHeight) {
      resetRenderedCards();
    }

    const maxScroll = Math.max(0, totalRows * rowHeight - cachedViewportHeight);
    if (scrollContainer.scrollTop > maxScroll) {
      scrollContainer.scrollTop = maxScroll;
    }

    Logger.debug('VirtualGrid', `recalculate: clientWidth=${scrollContainer.clientWidth}, containerWidth=${cachedContainerWidth}, columns=${columns}, totalRows=${totalRows}`);

    // Set grid layout on content area
    contentArea.style.display = 'grid';
    contentArea.style.gridTemplateColumns = `repeat(${columns}, 1fr)`;
    contentArea.style.gap = `${gap}px`;
    contentArea.style.padding = '4px';

    // Set total scrollable height
    container.style.height = `${totalRows * rowHeight}px`;

    updateSpacers();
  }

  function onScroll() {
    if (!ticking && isActive) {
      requestAnimationFrame(() => {
        renderVisible();
        ticking = false;
      });
      ticking = true;
    }
  }

  function renderVisible() {
    if (!isActive || rowHeight <= 0 || columns <= 0) return;

    if (items.length === 0) {
      resetRenderedCards();
      updateSpacers();
      return;
    }

    const scrollTop = scrollContainer.scrollTop;
    const viewportHeight = cachedViewportHeight || scrollContainer.clientHeight;

    const newStartRow = Math.max(0, Math.floor(scrollTop / rowHeight) - bufferRows);
    const newEndRow = Math.min(
      totalRows - 1,
      Math.ceil((scrollTop + viewportHeight) / rowHeight) + bufferRows
    );

    // Early exit if nothing changed
    if (newStartRow === visibleStartRow && newEndRow === visibleEndRow) {
      return;
    }

    visibleStartRow = newStartRow;
    visibleEndRow = newEndRow;

    const startIdx = visibleStartRow * columns;
    const endIdx = Math.min((visibleEndRow + 1) * columns, items.length);

    // 1. Recycle elements that scrolled out of the visible window
    for (const [idx, card] of activeCardMap.entries()) {
      if (idx < startIdx || idx >= endIdx) {
        if (card.parentNode) {
          card.parentNode.removeChild(card);
        }
        activeCardMap.delete(idx);
        pushToPool(card);
      }
    }

    // 2. Render or recycle elements for new visible indices using DocumentFragment batching
    const useFragment = typeof document !== 'undefined' && typeof document.createDocumentFragment === 'function';
    const fragment = useFragment ? document.createDocumentFragment() : null;
    let firstExistingCard = null;

    for (let i = startIdx; i < endIdx; i++) {
      if (activeCardMap.has(i)) {
        if (!firstExistingCard && useFragment) {
          firstExistingCard = activeCardMap.get(i);
        }
        continue;
      }

      const recycledCard = cardPool.length > 0 ? cardPool.pop() : null;
      const card = cardRenderer ? cardRenderer(items[i], i, recycledCard) : null;
      if (!card) continue;

      activeCardMap.set(i, card);

      if (fragment) {
        fragment.appendChild(card);
      } else {
        if (firstExistingCard && firstExistingCard.parentNode === contentArea) {
          contentArea.insertBefore(card, firstExistingCard);
        } else {
          contentArea.appendChild(card);
        }
      }
    }

    if (fragment && fragment.hasChildNodes && fragment.hasChildNodes()) {
      if (firstExistingCard && firstExistingCard.parentNode === contentArea) {
        contentArea.insertBefore(fragment, firstExistingCard);
      } else {
        contentArea.appendChild(fragment);
      }
    }

    updateSpacers();
  }

  function updateSpacers() {
    const topHeight = visibleStartRow > 0 ? visibleStartRow * rowHeight : 0;
    contentArea.style.transform = `translateY(${topHeight}px)`;
  }

  async function sort(sortBy, sortDir) {
    const token = ++sortToken;
    let sortedItems = null;
    try {
      const res = await postToWorker('sort', { items, sortBy, sortDir });
      if (token !== sortToken) return;
      sortedItems = res?.items;
    } catch (_err) {
      if (token !== sortToken) return;
    }
    if (!Array.isArray(sortedItems) && typeof GridLogic !== 'undefined') {
      sortedItems = GridLogic.sortItems({ items, sortBy, sortDir });
    }
    if (!Array.isArray(sortedItems) || token !== sortToken) return;
    items = sortedItems;
    resetRenderedCards();
    recalculate();
    renderVisible();
  }

  async function filterAndSortInWorker(payload) {
    const token = ++sortToken;
    let resultItems = null;
    try {
      const res = await postToWorker('filterAndSort', payload);
      if (token !== sortToken) return { cancelled: true, items: null };
      resultItems = res?.items;
    } catch (_err) {
      if (token !== sortToken) return { cancelled: true, items: null };
    }
    if (!Array.isArray(resultItems) && typeof GridLogic !== 'undefined' && typeof GridLogic.filterAndSortItems === 'function') {
      resultItems = GridLogic.filterAndSortItems(payload);
    }
    if (token !== sortToken) return { cancelled: true, items: null };
    return { cancelled: false, items: Array.isArray(resultItems) ? resultItems : [] };
  }

  function getItemAtIndex(index) {
    return items[index] || null;
  }

  function scrollToIndex(index) {
    const row = Math.floor(index / columns);
    scrollContainer.scrollTop = row * rowHeight;
  }

  function ensureIndexVisible(index, options = {}) {
    if (!scrollContainer || index < 0 || index >= items.length) return;
    const row = Math.floor(index / columns);
    const rowTop = row * rowHeight;
    const rowBottom = rowTop + rowHeight;
    const scrollTop = scrollContainer.scrollTop;
    const viewportHeight = scrollContainer.clientHeight;
    const behavior = options && options.smooth ? 'smooth' : 'auto';

    if (rowTop < scrollTop) {
      scrollContainer.scrollTo({ top: rowTop, behavior });
    } else if (rowBottom > scrollTop + viewportHeight) {
      scrollContainer.scrollTo({ top: rowBottom - viewportHeight, behavior });
    }
  }

  function getColumns() {
    return columns;
  }

  function getVisibleRange() {
    return {
      start: Math.max(0, visibleStartRow) * columns,
      end: Math.min((visibleEndRow + 1) * columns, items.length),
    };
  }

  function getRenderedCard(index) {
    return activeCardMap.get(index) || null;
  }

  function destroy() {
    isActive = false;
    ++sortToken;
    if (scrollContainer && typeof scrollContainer.removeEventListener === 'function') {
      scrollContainer.removeEventListener('scroll', onScroll);
    }
    for (const card of activeCardMap.values()) {
      if (card.parentNode) card.parentNode.removeChild(card);
      clearRecycledCard(card);
    }
    activeCardMap.clear();
    cardPool = [];
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    rejectPendingWorker(new Error('VirtualGrid destroyed'));
    if (worker) {
      try {
        worker.terminate();
      } catch (_e) {
        // ignore
      }
      worker = null;
    }
  }

  return {
    init,
    setItems,
    updateItems,
    updateThumbSize,
    recalculate,
    renderVisible,
    getItemAtIndex,
    scrollToIndex,
    ensureIndexVisible,
    getColumns,
    getVisibleRange,
    getRenderedCard,
    getActiveCards: () => activeCardMap,
    sort,
    filterAndSortInWorker,
    destroy,
  };
})();

window.VirtualGrid = VirtualGrid;

