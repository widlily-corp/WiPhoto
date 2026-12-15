const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createHarness() {
  const elements = new Map();
  const listeners = new Map();
  const storageMap = new Map();

  class MockClassList {
    constructor(el) {
      this.el = el;
      this.set = new Set();
    }
    add(...cls) { cls.forEach(c => c && this.set.add(c)); }
    remove(...cls) { cls.forEach(c => this.set.delete(c)); }
    toggle(c, force) {
      if (force === undefined) {
        if (this.set.has(c)) { this.set.delete(c); return false; }
        this.set.add(c); return true;
      }
      if (force) this.set.add(c); else this.set.delete(c);
      return Boolean(force);
    }
    contains(c) { return this.set.has(c); }
  }

  class MockElement {
    constructor(tagName = 'DIV', id = '') {
      this.tagName = tagName.toUpperCase();
      this.id = id;
      this._className = '';
      this.classList = new MockClassList(this);
      this.dataset = {};
      this.style = {
        setProperty: (k, v) => { this.style[k] = v; },
        removeProperty: (k) => { delete this.style[k]; }
      };
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.textContent = '';
      this.value = '';
      this.scrollTop = 0;
      this.clientWidth = 1000;
      this.clientHeight = 700;
      this._listeners = {};
      if (id) elements.set(id, this);
    }
    set className(val) {
      this._className = String(val || '');
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get className() {
      return Array.from(this.classList.set).join(' ');
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'id') { this.id = String(v); elements.set(this.id, this); }
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
    hasAttribute(k) { return this.attributes.has(k); }
    removeAttribute(k) { this.attributes.delete(k); }
    appendChild(child) {
      if (!child) return child;
      if (child.tagName === 'FRAGMENT') {
        const kids = [...child.children];
        kids.forEach(k => this.appendChild(k));
        child.children = [];
        return child;
      }
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(newChild, refChild) {
      if (newChild.tagName === 'FRAGMENT') {
        const kids = [...newChild.children];
        kids.forEach(k => this.insertBefore(k, refChild));
        newChild.children = [];
        return newChild;
      }
      if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
      newChild.parentNode = this;
      const idx = this.children.indexOf(refChild);
      if (idx >= 0) this.children.splice(idx, 0, newChild);
      else this.children.push(newChild);
      return newChild;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    set innerHTML(val) {
      if (val === '') {
        this.children.forEach(c => { c.parentNode = null; });
        this.children = [];
      }
    }
    get innerHTML() { return ''; }
    addEventListener(ev, fn) {
      this._listeners[ev] = this._listeners[ev] || [];
      this._listeners[ev].push(fn);
    }
    removeEventListener(ev, fn) {
      if (!this._listeners[ev]) return;
      this._listeners[ev] = this._listeners[ev].filter(f => f !== fn);
    }
    dispatchEvent(ev) {
      const list = this._listeners[ev.type] || [];
      list.forEach(fn => fn({ ...ev, target: this, preventDefault: () => {}, stopPropagation: () => {} }));
    }
    click() {
      this.dispatchEvent({ type: 'click' });
    }
    closest() { return null; }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    querySelectorAll(sel) {
      const clsMatch = sel.startsWith('.') ? sel.slice(1) : null;
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (clsMatch && ch.classList.contains(clsMatch)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    scrollTo(opts) {
      this.lastScrollTo = opts;
      if (opts && typeof opts.top === 'number') this.scrollTop = opts.top;
    }
  }

  const body = new MockElement('BODY');
  [
    'gallery-scroll-container', 'gallery-grid', 'gallery-empty', 'status-text',
    'contextual-bar', 'contextual-count', 'search-input', 'btn-ai-search-mode',
    'sort-select', 'btn-sort-dir', 'zoom-slider', 'btn-auto-advance',
    'btn-reset-filters', 'btn-delete-rejected', 'library-breadcrumb-bar',
    'library-breadcrumb-path', 'library-active-chips', 'filter-camera-select',
    'filter-lens-select', 'filter-iso-select', 'badge-all', 'badge-quick',
    'badge-faces', 'badge-videos', 'badge-raw', 'badge-gps', 'badge-rated',
    'survey-viewer', 'survey-grid', 'survey-count', 'survey-close',
    'rename-pattern', 'rename-start-num', 'rename-custom-prefix', 'btn-confirm-rename',
    'modal-batch-rename', 'modal-single-rename', 'single-rename-input', 'single-rename-ext'
  ].forEach(id => new MockElement('DIV', id));

  elements.get('gallery-empty').classList.add('hidden');
  elements.get('survey-viewer').classList.add('hidden');
  elements.get('modal-batch-rename').classList.add('hidden');
  elements.get('rename-pattern').value = 'custom';
  elements.get('rename-custom-prefix').value = 'Trip';
  elements.get('rename-start-num').value = '10';

  const sqliteCalls = [];
  const xmpCalls = [];
  const deletedBatches = [];
  const developApplies = [];
  const toastCalls = [];

  const mockAPI = {
    updatePhotoMetadata: (p, r, c, f, t) => { sqliteCalls.push({ p, r, c, f, t }); return Promise.resolve(true); },
    writeXmpSidecar: (p, r, c, f, t) => { xmpCalls.push({ p, r, c, f, t }); return Promise.resolve(true); },
    getThumbnail: (p) => Promise.resolve(`thumb:${p}`),
    loadFullImage: (p) => Promise.resolve(p),
    getMetadataFacets: () => Promise.resolve({ cameras: ['Sony A7 IV'], lenses: ['FE 35mm'], isos: [100, 1600] }),
    searchClipSemantic: async (query) => [{ path: '/photos/clip_match.jpg', score: 0.91 }],
    batchRename: async (map) => map.length,
    deleteFiles: async (paths) => { deletedBatches.push(paths); return paths; },
    askConfirm: async () => true,
    getDevelopSettings: async () => '{"exposure":35}',
    batchApplyDevelopSettings: async (paths, json) => { developApplies.push({ paths, json }); return paths.length; },
  };

  const doc = {
    body,
    getElementById: (id) => elements.get(id) || null,
    querySelector: (sel) => {
      if (sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
      return null;
    },
    querySelectorAll: () => [],
    createElement: (tag) => new MockElement(tag),
    createDocumentFragment: () => {
      const frag = new MockElement('FRAGMENT');
      frag.hasChildNodes = () => frag.children.length > 0;
      return frag;
    },
    createTextNode: (t) => ({ nodeType: 3, textContent: t, parentNode: null }),
    addEventListener: (ev, fn) => {
      listeners.set(ev, listeners.get(ev) || []);
      listeners.get(ev).push(fn);
    }
  };

  const context = {
    window: {},
    document: doc,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => fn(),
    cancelAnimationFrame: () => {},
    performance,
    ResizeObserver: class { observe() {} disconnect() {} },
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k)
    },
    Logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    API: mockAPI,
    Sidebar: {
      schedulePreview: () => {},
      showPreview: () => {},
      clearPreview: () => {},
      clearLeftNavActive: () => {},
      loadFolderTree: () => {},
      updateLibraryStats: () => {},
    },
    Tags: { renderGlobalTags: () => {}, clearFilterState: () => {} },
    Viewer: { open: () => {} },
    App: { currentFolder: '/photos', openEditor: () => {} },
  };
  context.self = context.window;
  context.window.localStorage = context.localStorage;
  context.window.API = mockAPI;

  for (const file of ['utils.js', 'grid-worker-logic.js', 'virtualgrid.js', 'search.js', 'gallery.js', 'batch.js']) {
    const code = fs.readFileSync(path.join(__dirname, file), 'utf8');
    vm.runInNewContext(code, context);
    Object.assign(context, context.window);
  }

  const origToast = context.Utils.toast;
  context.Utils.toast = (msg, type) => {
    toastCalls.push({ msg, type });
    return origToast.call(context.Utils, msg, type);
  };

  context.Gallery.init();
  context.Search.init();
  context.BatchOps.init();

  return {
    context,
    elements,
    storageMap,
    sqliteCalls,
    xmpCalls,
    deletedBatches,
    developApplies,
    toastCalls,
  };
}

describe('Lightroom Library Pro Workflow Suite', () => {
  const sampleImages = [
    {
      path: '/photos/a_sony_raw.arw',
      filename: 'a_sony_raw.arw',
      rating: 5,
      flag_status: 'picked',
      color_label: 'red',
      is_raw: true,
      is_video: false,
      camera_model: 'Sony A7 IV',
      lens_model: 'FE 35mm f/1.4',
      iso: 100,
      file_size: 4000,
      tags: ['portrait', 'studio'],
      develop_settings: '{"exposure":20}'
    },
    {
      path: '/photos/b_fuji_jpg.jpg',
      filename: 'b_fuji_jpg.jpg',
      rating: 3,
      flag_status: 'picked',
      color_label: 'blue',
      is_raw: false,
      is_video: false,
      camera_model: 'Fujifilm X-T5',
      lens_model: 'XF 23mm f/1.4',
      iso: 1600,
      file_size: 2000,
      tags: ['street'],
      develop_settings: ''
    },
    {
      path: '/photos/c_rejected.jpg',
      filename: 'c_rejected.jpg',
      rating: 1,
      flag_status: 'rejected',
      color_label: '',
      is_raw: false,
      is_video: false,
      camera_model: 'Sony A7 IV',
      lens_model: 'FE 35mm f/1.4',
      iso: 6400,
      file_size: 1500,
      tags: [],
      develop_settings: ''
    },
    {
      path: '/photos/clip_match.jpg',
      filename: 'DSC_0042.jpg',
      rating: 4,
      flag_status: '',
      color_label: 'green',
      is_raw: false,
      is_video: false,
      camera_model: 'Nikon Z8',
      lens_model: 'NIKKOR Z 50mm',
      iso: 400,
      file_size: 3200,
      tags: ['nature'],
      develop_settings: ''
    }
  ];

  it('1. Composable attribute & metadata filters combine Flag + MinRating + Color + Media + Camera + Lens + ISO + SortDir', () => {
    const { context } = createHarness();
    const { Gallery, GridLogic } = context;
    Gallery.setImages(sampleImages);

    Gallery.setComposableFilter({
      flag: 'picked',
      minRating: 4,
      colorLabels: ['red'],
      mediaType: 'raw',
      camera: 'Sony A7 IV',
      lens: 'FE 35mm f/1.4',
      iso: 'low',
    });

    const filtered = Gallery.getFilteredImages();
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].path, '/photos/a_sony_raw.arw');

    // Pure GridLogic worker function matches identical composition & descending sort
    const sortedDesc = GridLogic.filterAndSortItems({
      items: sampleImages,
      filters: { flag: 'picked', minRating: 3 },
      sortBy: 'rating',
      sortDir: -1
    });
    assert.deepEqual(Array.from(sortedDesc, i => i.path), ['/photos/a_sony_raw.arw', '/photos/b_fuji_jpg.jpg']);

    Gallery.resetAllFilters();
    assert.equal(Gallery.getFilteredImages().length, 4);
  });

  it('2. CLIP semantic search allows single words and bypasses substring filename filter', async () => {
    const { context, elements } = createHarness();
    const { Gallery, Search } = context;
    Gallery.setImages(sampleImages);

    // Single-word whitelist removed: any non-empty word works
    assert.equal(Search.isSemanticQuery('водопад'), true);
    assert.equal(Search.isSemanticQuery('   '), false);

    // Simulate user typing a semantic query whose literal string is NOT in DSC_0042.jpg
    const searchInput = elements.get('search-input');
    searchInput.value = 'водопад';
    searchInput.dispatchEvent({ type: 'input' });
    await Search.runSemanticSearch('водопад');

    const results = Gallery.getFilteredImages();
    assert.equal(results.length, 1);
    assert.equal(results[0].path, '/photos/clip_match.jpg');
  });

  it('3. Metadata persistence updates BOTH SQLite and XMP sidecar (fixes split-brain)', () => {
    const { context, sqliteCalls, xmpCalls } = createHarness();
    const { Gallery } = context;
    Gallery.setImages(sampleImages);

    Gallery.navigateSelection('home', false);
    Gallery.setRating(4);
    Gallery.setColorLabel('purple');
    Gallery.setFlagStatus('picked');
    Gallery.addTagToSelected('favorite');

    assert.equal(sqliteCalls.length, 4);
    assert.equal(xmpCalls.length, 4);
    assert.equal(sqliteCalls[3].r, 4);
    assert.equal(sqliteCalls[3].c, 'purple');
    assert.equal(sqliteCalls[3].f, 'picked');
    assert.ok(sqliteCalls[3].t.includes('favorite'));
    assert.deepEqual(xmpCalls[3], sqliteCalls[3]);
  });

  it('4. Auto-Advance advances selection on P/X/0-5/6-9 and reuses a single HUD pill', () => {
    const { context, elements } = createHarness();
    const { Gallery } = context;
    Gallery.setImages(sampleImages);

    Gallery.navigateSelection('home', false);
    assert.equal(Gallery.getSelectedImages()[0].path, '/photos/a_sony_raw.arw');

    Gallery.setAutoAdvance(true);
    Gallery.setFlagStatus('picked');
    assert.equal(Gallery.getSelectedImages()[0].path, '/photos/b_fuji_jpg.jpg');

    Gallery.setRating(5);
    assert.equal(Gallery.getSelectedImages()[0].path, '/photos/c_rejected.jpg');

    // Single HUD pill exists without stacking
    const pill = elements.get('cull-hud-pill');
    assert.ok(pill);
    assert.ok(pill.textContent.includes('5'));
  });

  it('5. Quick Collection (B) persists in localStorage and filters cleanly', () => {
    const { context, storageMap, elements } = createHarness();
    const { Gallery } = context;
    Gallery.setImages(sampleImages);

    Gallery.navigateSelection('home', false);
    const added = Gallery.toggleQuickCollection();
    assert.equal(added, true);
    assert.equal(elements.get('badge-quick').textContent, 1);
    assert.ok(storageMap.get('wiphoto_quick_collection').includes('/photos/a_sony_raw.arw'));

    Gallery.setComposableFilter({ collection: 'quick' });
    assert.equal(Gallery.getFilteredImages().length, 1);
    assert.equal(Gallery.getFilteredImages()[0].path, '/photos/a_sony_raw.arw');
  });

  it('6. Survey Mode (N) displays 2-6 selected photos, supports rating/flagging, and dismiss deselects', () => {
    const { context, sqliteCalls, xmpCalls } = createHarness();
    const { Gallery, SurveyMode } = context;
    Gallery.setImages(sampleImages);

    // Requires >= 2
    assert.equal(SurveyMode.open([sampleImages[0]]), false);

    Gallery.selectAll();
    const opened = SurveyMode.open(Gallery.getSelectedImages());
    assert.equal(opened, true);
    assert.equal(SurveyMode.getItems().length, 4);

    // Mutate focused item in Survey Mode -> persists both SQLite and XMP
    SurveyMode.moveFocus(1);
    assert.equal(SurveyMode.getFocusedIndex(), 1);
    SurveyMode.updateFocusedImage(img => { img.rating = 5; img.flag_status = 'picked'; });
    assert.equal(sampleImages[1].rating, 5);
    assert.ok(sqliteCalls.length >= 1 && xmpCalls.length >= 1);

    // Dismissing removes from Survey AND deselects in Gallery
    const dismissedPath = SurveyMode.getItems()[0].path;
    SurveyMode.dismissAt(0);
    assert.equal(SurveyMode.getItems().length, 3);
    assert.equal(Gallery.getSelectedImages().some(i => i.path === dismissedPath), false);

    SurveyMode.close();
    assert.equal(SurveyMode.isOpen(), false);
  });

  it('7. Batch rename preserves selected paths via Gallery.renameSelectedPath', async () => {
    const { context } = createHarness();
    const { Gallery, BatchOps } = context;
    Gallery.setImages([
      { path: '/photos/one.jpg', filename: 'one.jpg', rating: 0, tags: [] },
      { path: '/photos/two.jpg', filename: 'two.jpg', rating: 0, tags: [] },
    ]);

    Gallery.selectAll();
    assert.equal(Gallery.getSelectedImages().length, 2);

    const confirmBtn = context.document.getElementById('btn-confirm-rename');
    const clickHandlers = confirmBtn._listeners?.click || [];
    assert.ok(clickHandlers.length > 0, 'BatchOps.init should bind btn-confirm-rename');
    await clickHandlers[0]();

    const sel = Gallery.getSelectedImages();
    assert.equal(sel.length, 2);
    assert.deepEqual(Array.from(sel, i => i.path), ['/photos/Trip_10.jpg', '/photos/Trip_11.jpg']);
  });

  it('8. Copy/Paste Develop Settings and Delete Rejected work cleanly', async () => {
    const { context, developApplies, deletedBatches } = createHarness();
    const { Gallery } = context;
    Gallery.setImages(sampleImages.map(i => ({ ...i })));

    Gallery.navigateSelection('home', false);
    const copied = await Gallery.copyDevelopSettings();
    assert.equal(copied, '{"exposure":35}');

    Gallery.selectAll();
    const appliedCount = await Gallery.pasteDevelopSettings();
    assert.equal(appliedCount, 4);
    assert.equal(developApplies.length, 1);

    const deletedCount = await Gallery.deleteRejected();
    assert.equal(deletedCount, 1);
    assert.deepEqual(deletedBatches[0], ['/photos/c_rejected.jpg']);
    assert.equal(Gallery.getAllImages().length, 3);
  });

  it('9. VirtualGrid incremental updateItems & auto scroll behavior', () => {
    const { context, elements } = createHarness();
    const { VirtualGrid } = context;
    const scrollEl = elements.get('gallery-scroll-container');
    const items = Array.from({ length: 50 }, (_, i) => ({
      path: `/p/${i}.jpg`,
      filename: `${i}.jpg`,
      rating: 0,
      tags: []
    }));

    VirtualGrid.setItems(items.slice(0, 20), 180);
    const firstCard = VirtualGrid.getRenderedCard(0);
    assert.ok(firstCard);

    // Incremental append should reuse existing card 0 without wiping DOM
    VirtualGrid.updateItems(items, 180);
    assert.strictEqual(VirtualGrid.getRenderedCard(0), firstCard);

    scrollEl.scrollTop = 500;
    VirtualGrid.ensureIndexVisible(0);
    assert.equal(scrollEl.lastScrollTo.behavior, 'auto');
  });

  it('10. Map cluster drawer paginates >100 items and omits duplicate badge.title', () => {
    const mapCode = fs.readFileSync(path.join(__dirname, 'map.js'), 'utf8');
    assert.ok(!mapCode.includes('badge.title = tooltipText'), 'Cluster marker should not set duplicate native badge.title');
    assert.ok(mapCode.includes('DRAWER_PAGE_SIZE') && mapCode.includes('map-drawer-load-more'), 'Cluster drawer should paginate beyond 100 items');
    assert.ok(mapCode.includes('createOfflineGraticuleLayer'), 'Map should provide offline canvas graticule fallback');
  });
});
