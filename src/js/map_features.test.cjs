// ═══ WiPhoto Geo-Map Features, Contracts & Performance Test Suite ═══
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const superclusterPath = path.join(__dirname, '../lib/supercluster.min.js');
const superclusterCode = fs.readFileSync(superclusterPath, 'utf8');

function loadSupercluster() {
  const mod = { exports: {} };
  vm.runInNewContext(superclusterCode, { module: mod, exports: mod.exports });
  return mod.exports;
}

function loadMapSource() {
  const ref = process.env.WIPHOTO_MAP_GIT_REF;
  if (ref) {
    return execFileSync('git', ['show', `${ref}:src/js/map.js`], {
      cwd: path.resolve(__dirname, '../..'),
      encoding: 'utf8'
    });
  }
  return fs.readFileSync(path.join(__dirname, 'map.js'), 'utf8');
}

function createClassList(el) {
  const set = new Set();
  const syncAttr = () => {
    el._className = Array.from(set).join(' ');
  };
  return {
    add(...names) {
      for (const n of names) {
        if (n) set.add(n);
      }
      syncAttr();
    },
    remove(...names) {
      for (const n of names) {
        set.delete(n);
      }
      syncAttr();
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          syncAttr();
          return false;
        }
        set.add(name);
        syncAttr();
        return true;
      }
      if (force) {
        set.add(name);
        syncAttr();
        return true;
      }
      set.delete(name);
      syncAttr();
      return false;
    },
    contains(name) {
      return set.has(name);
    },
    _replaceFromString(str) {
      set.clear();
      String(str || '')
        .split(/\s+/)
        .filter(Boolean)
        .forEach(c => set.add(c));
      el._className = Array.from(set).join(' ');
    }
  };
}

function matchesSimpleSelector(el, selector) {
  if (!el || !selector) return false;
  const parts = selector.trim().split(/(?=[.#\[])/);
  for (const part of parts) {
    if (part.startsWith('#')) {
      if (el.id !== part.slice(1)) return false;
    } else if (part.startsWith('.')) {
      if (!el.classList.contains(part.slice(1))) return false;
    } else if (part.startsWith('[')) {
      const m = part.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (!m) return false;
      const attrVal = el.getAttribute(m[1]);
      if (m[2] !== undefined) {
        if (attrVal !== m[2]) return false;
      } else if (attrVal === null) {
        return false;
      }
    } else if (part) {
      if (el.tagName.toLowerCase() !== part.toLowerCase()) return false;
    }
  }
  return true;
}

function createMockElement(tagName, ownerDocument, id = '') {
  const attrs = new Map();
  const listeners = new Map();
  const createdChildren = [];

  const el = {
    tagName: String(tagName || 'DIV').toUpperCase(),
    _className: '',
    _textContent: '',
    _innerHTML: '',
    _innerHtmlAssignCount: 0,
    style: {
      setProperty(k, v) { this[k] = v; }
    },
    children: createdChildren,
    childNodes: createdChildren,
    parentNode: null,
    clientWidth: 1200,
    clientHeight: 800,
    type: '',
    src: '',
    alt: '',
    title: '',
    loading: '',
    decoding: '',
    get id() {
      return attrs.get('id') || '';
    },
    set id(v) {
      attrs.set('id', String(v));
      if (ownerDocument && v) ownerDocument._registerId(String(v), el);
    },
    get className() {
      return el._className;
    },
    set className(v) {
      el.classList._replaceFromString(v);
    },
    get textContent() {
      if (createdChildren.length > 0 && !el._textContent) {
        return createdChildren.map(c => c.textContent).join('');
      }
      return el._textContent;
    },
    set textContent(v) {
      el._textContent = v === null || v === undefined ? '' : String(v);
      createdChildren.length = 0;
    },
    get innerHTML() {
      return el._innerHTML;
    },
    set innerHTML(v) {
      el._innerHtmlAssignCount++;
      el._innerHTML = String(v);
      ownerDocument._innerHtmlWrites.push({ element: el, value: el._innerHTML });
    },
    setAttribute(name, val) {
      attrs.set(name, String(val));
      if (name === 'class') el.classList._replaceFromString(val);
      if (name === 'id' && ownerDocument) ownerDocument._registerId(String(val), el);
    },
    getAttribute(name) {
      if (name === 'class') return el._className;
      return attrs.has(name) ? attrs.get(name) : null;
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
    removeAttribute(name) {
      attrs.delete(name);
    },
    appendChild(child) {
      if (!child) return child;
      if (child._isFragment) {
        for (const item of child.children) {
          item.parentNode = el;
          createdChildren.push(item);
        }
        child.children.length = 0;
        return child;
      }
      child.parentNode = el;
      createdChildren.push(child);
      return child;
    },
    removeChild(child) {
      const idx = createdChildren.indexOf(child);
      if (idx !== -1) {
        createdChildren.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(event) {
      const ev = event || { type: '' };
      ev.target = ev.target || el;
      if (!ev.stopPropagation) {
        ev.stopPropagation = () => { ev._stopped = true; };
      }
      ev.preventDefault = ev.preventDefault || (() => {});
      let cur = el;
      while (cur && !ev._stopped) {
        const arr = cur._listeners ? cur._listeners.get(ev.type) : null;
        if (arr) {
          for (const fn of [...arr]) {
            fn(ev);
          }
        }
        cur = cur.parentNode;
      }
    },
    _listeners: listeners,
    click() {
      el.dispatchEvent({ type: 'click', target: el });
    },
    closest(selector) {
      let cur = el;
      while (cur) {
        if (matchesSimpleSelector(cur, selector)) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelectorAll(selector) {
      const matches = [];
      const walk = (node) => {
        for (const child of node.children || []) {
          if (matchesSimpleSelector(child, selector)) {
            matches.push(child);
          }
          walk(child);
        }
      };
      walk(el);
      return matches;
    },
    querySelector(selector) {
      return el.querySelectorAll(selector)[0] || null;
    }
  };

  el.classList = createClassList(el);
  el.dataset = new Proxy({}, {
    get(_t, prop) {
      const attrName = `data-${String(prop).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`;
      return attrs.get(attrName);
    },
    set(_t, prop, val) {
      const attrName = `data-${String(prop).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}`;
      attrs.set(attrName, String(val));
      return true;
    }
  });

  if (id) {
    el.id = id;
  }

  return el;
}

function createMockDocument({ withMapDom = true } = {}) {
  const byId = new Map();
  const createdByTag = new Map();
  const innerHtmlWrites = [];
  const docListeners = new Map();

  const doc = {
    _innerHtmlWrites: innerHtmlWrites,
    _registerId(id, el) {
      byId.set(id, el);
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
    createElement(tag) {
      const t = String(tag).toLowerCase();
      createdByTag.set(t, (createdByTag.get(t) || 0) + 1);
      return createMockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      const t = String(tag).toLowerCase();
      createdByTag.set(t, (createdByTag.get(t) || 0) + 1);
      return createMockElement(tag, doc);
    },
    createDocumentFragment() {
      return {
        _isFragment: true,
        children: [],
        appendChild(child) {
          this.children.push(child);
          return child;
        }
      };
    },
    querySelectorAll(selector) {
      const tokens = String(selector || '').trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) return [];
      const firstMatches = [];
      for (const el of byId.values()) {
        if (matchesSimpleSelector(el, tokens[0])) firstMatches.push(el);
      }
      if (tokens.length === 1) return firstMatches;
      let current = firstMatches;
      for (let i = 1; i < tokens.length; i++) {
        const next = [];
        for (const node of current) {
          next.push(...node.querySelectorAll(tokens[i]));
        }
        current = next;
      }
      return current;
    },
    querySelector(selector) {
      return doc.querySelectorAll(selector)[0] || null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    getCreatedCount(tag) {
      return createdByTag.get(String(tag).toLowerCase()) || 0;
    },
    resetCreatedCounts() {
      createdByTag.clear();
    }
  };

  doc.body = createMockElement('body', doc);

  if (withMapDom) {
    const ids = [
      'map-container',
      'map-hud',
      'map-stat-total',
      'map-stat-visible',
      'map-stat-clusters',
      'map-stat-dates',
      'map-btn-fit',
      'map-btn-route',
      'map-btn-tour',
      'map-btn-theme',
      'map-btn-strip-toggle',
      'map-cluster-drawer-title',
      'map-cluster-drawer-close',
      'map-cluster-drawer-grid',
      'map-filmstrip',
      'map-filmstrip-header',
      'map-filmstrip-count',
      'map-filmstrip-list',
      'map-empty-subtitle',
      'map-empty-back-btn'
    ];
    for (const id of ids) {
      createMockElement('div', doc, id);
    }

    const offline = createMockElement('span', doc, 'map-stat-offline');
    offline.classList.add('hidden');

    const drawer = createMockElement('div', doc, 'map-cluster-drawer');
    drawer.classList.add('hidden');

    const emptyState = createMockElement('div', doc, 'map-empty-state');
    emptyState.classList.add('hidden');

    const filtersWrap = createMockElement('div', doc, 'map-filters');
    ['all', 'rated', 'picked', 'people'].forEach((filterName, idx) => {
      const btn = createMockElement('button', doc);
      btn.className = idx === 0 ? 'map-filter-btn active' : 'map-filter-btn';
      btn.dataset.mapFilter = filterName;
      filtersWrap.appendChild(btn);
      byId.set(`__filter_${filterName}`, btn);
    });
  }

  return doc;
}

function createMockLeaflet(doc) {
  const stats = {
    maps: [],
    tileLayers: [],
    layerGroups: [],
    markers: [],
    polylines: [],
    clearLayersCount: 0,
    addLayerCount: 0,
    removeLayerCount: 0
  };

  function makeEmitter() {
    const handlers = new Map();
    return {
      on(events, fn) {
        String(events).split(/\s+/).filter(Boolean).forEach(ev => {
          if (!handlers.has(ev)) handlers.set(ev, []);
          handlers.get(ev).push(fn);
        });
        return this;
      },
      off(events, fn) {
        if (!events) {
          handlers.clear();
          return this;
        }
        String(events).split(/\s+/).filter(Boolean).forEach(ev => {
          if (!fn) {
            handlers.delete(ev);
          } else {
            const arr = handlers.get(ev);
            if (arr) {
              const i = arr.indexOf(fn);
              if (i !== -1) arr.splice(i, 1);
            }
          }
        });
        return this;
      },
      fire(ev, payload) {
        const arr = handlers.get(ev) || [];
        for (const fn of [...arr]) {
          fn(payload || { type: ev });
        }
        return this;
      }
    };
  }

  const L = {
    _stats: stats,
    map(_id, opts = {}) {
      let currentZoom = opts.zoom ?? 4;
      let currentCenter = opts.center || [55.7558, 37.6173];
      let currentBounds = {
        sw: { lat: -85, lng: -179 },
        ne: { lat: 85, lng: 179 }
      };

      const emitter = makeEmitter();
      const tilePane = createMockElement('div', doc);
      const overlayPane = createMockElement('div', doc);

      const mapObj = {
        ...emitter,
        _panes: { tilePane, overlayPane },
        _setViewport(swLat, swLng, neLat, neLng, zoom) {
          currentBounds = {
            sw: { lat: swLat, lng: swLng },
            ne: { lat: neLat, lng: neLng }
          };
          if (typeof zoom === 'number') currentZoom = zoom;
        },
        setView(center, zoom) {
          currentCenter = center;
          if (typeof zoom === 'number') currentZoom = zoom;
          mapObj.fire('moveend');
          mapObj.fire('zoomend');
          return mapObj;
        },
        flyTo(center, zoom) {
          return mapObj.setView(center, zoom);
        },
        fitBounds(boundsArr) {
          if (Array.isArray(boundsArr) && boundsArr.length > 0) {
            let minLat = Infinity;
            let maxLat = -Infinity;
            let minLng = Infinity;
            let maxLng = -Infinity;
            for (const [lat, lon] of boundsArr) {
              if (lat < minLat) minLat = lat;
              if (lat > maxLat) maxLat = lat;
              if (lon < minLng) minLng = lon;
              if (lon > maxLng) maxLng = lon;
            }
            const padLat = Math.max(0.5, (maxLat - minLat) * 0.1);
            const padLng = Math.max(0.5, (maxLng - minLng) * 0.1);
            currentBounds = {
              sw: { lat: Math.max(-90, minLat - padLat), lng: Math.max(-180, minLng - padLng) },
              ne: { lat: Math.min(90, maxLat + padLat), lng: Math.min(180, maxLng + padLng) }
            };
          }
          mapObj.fire('moveend');
          return mapObj;
        },
        getBounds() {
          return {
            getSouthWest: () => ({ ...currentBounds.sw }),
            getNorthEast: () => ({ ...currentBounds.ne })
          };
        },
        getZoom: () => currentZoom,
        getCenter: () => ({ lat: currentCenter[0], lng: currentCenter[1] }),
        invalidateSize() { return mapObj; },
        latLngToContainerPoint(latLng) {
          return { x: latLng[1] * 10, y: latLng[0] * 10 };
        },
        addLayer(layer) {
          if (layer && typeof layer.onAdd === 'function') layer.onAdd(mapObj);
          return mapObj;
        },
        removeLayer(layer) {
          if (layer && typeof layer.onRemove === 'function') layer.onRemove(mapObj);
          return mapObj;
        },
        remove() {
          mapObj._removed = true;
        }
      };

      stats.maps.push(mapObj);
      return mapObj;
    },

    tileLayer(url, options = {}) {
      const emitter = makeEmitter();
      const layer = {
        ...emitter,
        url,
        options,
        _container: createMockElement('div', doc),
        addTo() { return layer; },
        setUrl(nextUrl) {
          layer.url = nextUrl;
          return layer;
        },
        remove() { return layer; }
      };
      stats.tileLayers.push(layer);
      return layer;
    },

    layerGroup() {
      const layers = new Set();
      const group = {
        _layers: layers,
        addTo() { return group; },
        addLayer(layer) {
          stats.addLayerCount++;
          layers.add(layer);
          return group;
        },
        removeLayer(layer) {
          stats.removeLayerCount++;
          layers.delete(layer);
          return group;
        },
        clearLayers() {
          stats.clearLayersCount++;
          layers.clear();
          return group;
        },
        getLayers() {
          return Array.from(layers);
        }
      };
      stats.layerGroups.push(group);
      return group;
    },

    divIcon(options) {
      return { options };
    },

    marker(latlng, options = {}) {
      const emitter = makeEmitter();
      const marker = {
        ...emitter,
        latlng,
        options,
        _bindPopupCalls: 0,
        _popupContent: null,
        _popupOpened: false,
        _tooltip: null,
        bindTooltip(text) {
          marker._tooltip = text;
          return marker;
        },
        bindPopup(content) {
          marker._bindPopupCalls++;
          marker._popupContent = content;
          return marker;
        },
        openPopup() {
          marker._popupOpened = true;
          return marker;
        },
        getElement() {
          return options && options.icon && options.icon.options ? options.icon.options.html : null;
        }
      };
      stats.markers.push(marker);
      return marker;
    },

    polyline(latlngs, options = {}) {
      const poly = {
        latlngs,
        options,
        _removed: false,
        addTo() { return poly; },
        remove() { poly._removed = true; }
      };
      stats.polylines.push(poly);
      return poly;
    }
  };

  return L;
}

function createMapHarness({ withMapDom = true, withLeaflet = true } = {}) {
  const RealSupercluster = loadSupercluster();
  let lastSuperclusterOpts = null;
  let lastSuperclusterInstance = null;

  function TrackedSupercluster(opts) {
    lastSuperclusterOpts = opts;
    lastSuperclusterInstance = new RealSupercluster(opts);
    return lastSuperclusterInstance;
  }

  const doc = createMockDocument({ withMapDom });
  const L = withLeaflet ? createMockLeaflet(doc) : undefined;
  const storage = new Map();
  const toasts = [];
  const viewerOpened = [];
  const sidebarPreviews = [];
  const switchedViews = [];
  const clipboardCopies = [];

  const context = {
    module: { exports: {} },
    exports: {},
    console,
    Math,
    Date,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    document: doc,
    window: {
      location: { protocol: 'http:' }
    },
    navigator: {
      clipboard: {
        writeText: async (text) => { clipboardCopies.push(text); }
      }
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); }
    },
    requestAnimationFrame: (fn) => {
      return setTimeout(fn, 0);
    },
    cancelAnimationFrame: (id) => {
      clearTimeout(id);
    },
    setTimeout,
    clearTimeout,
    Supercluster: TrackedSupercluster,
    L,
    Utils: {
      assetUrl: (p) => (p ? `asset://localhost/${encodeURIComponent(p)}` : ''),
      toast: (msg, type) => toasts.push({ msg, type }),
      parseExifDate: (str) => {
        if (!str || typeof str !== 'string') return null;
        if (str.startsWith('0000:00:00')) return null;
        const cleaned = str.replace(/^"(.*)"$/, '$1').replace(/(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
        const d = new Date(cleaned);
        return Number.isNaN(d.getTime()) ? null : d;
      }
    },
    Gallery: {
      getAllImages: () => [],
      getFilteredImages: () => []
    },
    Viewer: {
      open: (img) => viewerOpened.push(img)
    },
    Sidebar: {
      showPreview: (img) => sidebarPreviews.push(img)
    },
    App: {
      switchView: (view) => switchedViews.push(view)
    }
  };
  context.exports = context.module.exports;

  const mapCode = loadMapSource();
  vm.runInNewContext(mapCode, context);

  return {
    WiPhotoMap: context.module.exports,
    doc,
    L,
    storage,
    toasts,
    viewerOpened,
    sidebarPreviews,
    switchedViews,
    clipboardCopies,
    getSuperclusterOpts: () => lastSuperclusterOpts,
    getSuperclusterInstance: () => lastSuperclusterInstance
  };
}

describe('WiPhotoMap Features & Contracts', () => {
  it('1. Supercluster map/reduce aggregates cluster metadata & expands valid clusters', () => {
    const h = createMapHarness();
    const { WiPhotoMap, L, doc } = h;

    const photos = [
      {
        path: '/photos/a.jpg',
        filename: 'a.jpg',
        thumbnail: '/thumbs/a.jpg',
        gps_location: [55.7558, 37.6173],
        rating: 2,
        flag_status: '',
        date_taken: '2024:05:01 10:00:00'
      },
      {
        path: '/photos/b.jpg',
        filename: 'b.jpg',
        thumbnail: '/thumbs/b.jpg',
        gps_location: [55.7568, 37.6183],
        rating: 5,
        flag_status: 'picked',
        date_taken: '2024:05:10 18:30:00'
      },
      {
        path: '/photos/c.jpg',
        filename: 'c.jpg',
        thumbnail: '/thumbs/c.jpg',
        gps_location: [55.7578, 37.6193],
        rating: 3,
        flag_status: 'picked',
        date_taken: '2024:05:05 12:00:00'
      },
      // Distant point to keep cluster expansion unambiguous
      {
        path: '/photos/d.jpg',
        filename: 'd.jpg',
        thumbnail: '/thumbs/d.jpg',
        gps_location: [48.8566, 2.3522],
        rating: 1,
        date_taken: '2024:01:01 09:00:00'
      }
    ];

    // Direct unit check on clusterMap & clusterReduce
    const mapped = photos.slice(0, 3).map(p => WiPhotoMap.clusterMap(WiPhotoMap.photoToGeoJsonPoint(p).properties));
    const acc = { ...mapped[0] };
    WiPhotoMap.clusterReduce(acc, mapped[1]);
    WiPhotoMap.clusterReduce(acc, mapped[2]);

    assert.equal(acc.previewPath, '/photos/b.jpg', 'Highest rated + picked photo becomes previewPath');
    assert.equal(acc.previewThumb, '/thumbs/b.jpg');
    assert.equal(acc.maxRating, 5);
    assert.equal(acc.pickedCount, 2);
    assert.equal(acc.minDate, new Date('2024-05-01 10:00:00').getTime());
    assert.equal(acc.maxDate, new Date('2024-05-10 18:30:00').getTime());

    // Integration via WiPhotoMap.render + zoom 4 cluster expansion
    WiPhotoMap.render(photos);
    const mapObj = L._stats.maps[0];
    mapObj._setViewport(45, 0, 60, 45, 4);
    WiPhotoMap.updateClusters();

    const opts = h.getSuperclusterOpts();
    assert.equal(typeof opts.map, 'function');
    assert.equal(typeof opts.reduce, 'function');

    const clusterMarkers = L._stats.layerGroups[0].getLayers().filter(m => m._tooltip);
    assert.equal(clusterMarkers.length, 1, '3 Moscow photos should cluster at zoom 4');
    const clusterBadge = clusterMarkers[0].getElement();
    const countEl = clusterBadge.querySelector('.wiphoto-cluster-count');
    assert.equal(countEl.textContent, '3');

    // Click expands cluster zoom instead of opening drawer
    clusterMarkers[0].fire('click');
    assert.ok(mapObj.getZoom() > 4, 'Clicking spread-out cluster must zoom in');
    assert.equal(doc.getElementById('map-cluster-drawer').classList.contains('hidden'), true);

    WiPhotoMap.destroy();
  });

  it('2. Quick filters (all, rated, picked, people) filter photos & sync HUD', () => {
    const h = createMapHarness();
    const { WiPhotoMap, doc } = h;

    const dataset = [
      { path: '/1.jpg', gps_location: [10, 10], rating: 5, flag_status: 'picked', faces_count: 2 },
      { path: '/2.jpg', gps_location: [11, 11], rating: 4, flag_status: '', animals_count: 1 },
      { path: '/3.jpg', gps_location: [12, 12], rating: 2, flag_status: 'picked', faces_count: 0 },
      { path: '/4.jpg', gps_location: [13, 13], rating: 3, flag_status: '', faces_count: 0, animals_count: 0 },
      { path: '/no_gps.jpg', gps_location: null, rating: 5, flag_status: 'picked', faces_count: 3 }
    ];

    assert.equal(WiPhotoMap.filterPhotos(dataset, 'all').length, 4);
    assert.deepEqual(Array.from(WiPhotoMap.filterPhotos(dataset, 'rated').map(p => p.path)), ['/1.jpg', '/2.jpg']);
    assert.deepEqual(Array.from(WiPhotoMap.filterPhotos(dataset, 'picked').map(p => p.path)), ['/1.jpg', '/3.jpg']);
    assert.deepEqual(Array.from(WiPhotoMap.filterPhotos(dataset, 'people').map(p => p.path)), ['/1.jpg', '/2.jpg']);
    assert.equal(WiPhotoMap.filterPhotos(dataset, 'unknown_filter').length, 4);

    WiPhotoMap.render(dataset);
    WiPhotoMap.updateClusters();
    assert.equal(doc.getElementById('map-stat-total').textContent, 'Всего: 4');

    // Click "picked" filter button in HUD (bubbles to #map-filters, triggers setFilter)
    doc.getElementById('__filter_picked').click();
    WiPhotoMap.updateClusters();
    assert.equal(WiPhotoMap.getFilter(), 'picked');
    assert.equal(doc.getElementById('map-stat-total').textContent, 'Всего: 2');
    assert.equal(doc.getElementById('__filter_picked').classList.contains('active'), true);
    assert.equal(doc.getElementById('__filter_all').classList.contains('active'), false);

    WiPhotoMap.setFilter('rated');
    WiPhotoMap.updateClusters();
    assert.equal(doc.getElementById('map-stat-total').textContent, 'Всего: 2');

    WiPhotoMap.setFilter('people');
    WiPhotoMap.updateClusters();
    assert.equal(doc.getElementById('map-stat-total').textContent, 'Всего: 2');

    WiPhotoMap.setFilter('all');
    WiPhotoMap.updateClusters();
    assert.equal(doc.getElementById('map-stat-total').textContent, 'Всего: 4');

    WiPhotoMap.destroy();
  });

  it('3. Chronological route sorting & invalid-date handling', () => {
    const h = createMapHarness();
    const { WiPhotoMap, L, toasts } = h;

    const mixedPhotos = [
      { path: '/late.jpg', filename: 'late.jpg', gps_location: [50, 20], date_taken: '2024:08:20 15:00:00' },
      { path: '/bad1.jpg', filename: 'bad1.jpg', gps_location: [51, 21], date_taken: 'not-a-date' },
      { path: '/bad2.jpg', filename: 'bad2.jpg', gps_location: [52, 22], date_taken: '' },
      { path: '/bad3.jpg', filename: 'bad3.jpg', gps_location: [53, 23], date_taken: '0000:00:00 00:00:00' },
      { path: '/early.jpg', filename: 'early.jpg', gps_location: [40, 10], date_taken: '2024:01:05 08:15:00' },
      { path: '/mid.jpg', filename: 'mid.jpg', gps_location: [45, 15], date_taken: '2024-04-12T12:00:00Z' },
      { path: '/nogps.jpg', filename: 'nogps.jpg', gps_location: [999, 15], date_taken: '2024:02:01 10:00:00' }
    ];

    const sorted = WiPhotoMap.getChronologicalRoutePhotos(mixedPhotos);
    assert.deepEqual(Array.from(sorted.map(s => s.photo.path)), ['/early.jpg', '/mid.jpg', '/late.jpg']);

    WiPhotoMap.render(mixedPhotos);
    const active = WiPhotoMap.toggleRoute();
    assert.equal(active, true);
    assert.equal(L._stats.polylines.length, 1);
    assert.deepEqual(Array.from(L._stats.polylines[0].latlngs, pt => Array.from(pt)), [
      [40, 10],
      [45, 15],
      [50, 20]
    ]);
    assert.equal(L._stats.polylines[0].options.className, 'wiphoto-route-line');

    // Toggle off clears route
    assert.equal(WiPhotoMap.toggleRoute(), false);
    assert.equal(L._stats.layerGroups[1].getLayers().length, 0);

    // Fewer than 2 dated GPS photos should notify and refuse route
    WiPhotoMap.render([mixedPhotos[0], mixedPhotos[1]]);
    assert.equal(WiPhotoMap.toggleRoute(), false);
    assert.ok(toasts.length > 0);

    WiPhotoMap.destroy();
  });

  it('4. Viewport filmstrip capping (48) & bounds filtering', () => {
    const h = createMapHarness();
    const { WiPhotoMap, L, doc } = h;

    const photos = [];
    // 80 photos inside [50..55, 30..35]
    for (let i = 0; i < 80; i++) {
      photos.push({
        path: `/in_${i}.jpg`,
        filename: `in_${i}.jpg`,
        thumbnail: `/t/in_${i}.jpg`,
        gps_location: [51 + (i % 8) * 0.2, 31 + Math.floor(i / 8) * 0.2]
      });
    }
    // 20 photos outside viewport
    for (let i = 0; i < 20; i++) {
      photos.push({
        path: `/out_${i}.jpg`,
        filename: `out_${i}.jpg`,
        gps_location: [-20 - i * 0.1, -60 - i * 0.1]
      });
    }

    const bounds = {
      getSouthWest: () => ({ lat: 50, lng: 30 }),
      getNorthEast: () => ({ lat: 55, lng: 35 })
    };

    const viewportRes = WiPhotoMap.getViewportPhotos(photos, bounds, 48);
    assert.equal(viewportRes.totalInBounds, 80);
    assert.equal(viewportRes.items.length, 48);
    assert.ok(viewportRes.items.every(p => p.path.startsWith('/in_')));

    // Antimeridian wrap bounds check
    const wrapBounds = {
      getSouthWest: () => ({ lat: -10, lng: 170 }),
      getNorthEast: () => ({ lat: 10, lng: -170 })
    };
    const wrapPhotos = [
      { path: '/east.jpg', gps_location: [0, 175] },
      { path: '/west.jpg', gps_location: [0, -175] },
      { path: '/mid.jpg', gps_location: [0, 0] }
    ];
    const wrapRes = WiPhotoMap.getViewportPhotos(wrapPhotos, wrapBounds, 48);
    assert.deepEqual(Array.from(wrapRes.items.map(p => p.path)), ['/east.jpg', '/west.jpg']);

    // Full DOM render syncs filmstrip cap & count label
    WiPhotoMap.render(photos);
    const mapObj = L._stats.maps[0];
    mapObj._setViewport(50, 30, 55, 35, 10);
    WiPhotoMap.updateClusters();

    assert.equal(doc.getElementById('map-filmstrip-count').textContent, '48 из 80');
    assert.equal(doc.getElementById('map-filmstrip-list').children.length, 48);

    WiPhotoMap.destroy();
  });

  it('5. Marker diffing & caching avoids clearLayers() rebuild when markers are unchanged', () => {
    const h = createMapHarness();
    const { WiPhotoMap, L } = h;

    const photos = [
      { path: '/a.jpg', filename: 'a.jpg', gps_location: [55.75, 37.61], rating: 4 },
      { path: '/b.jpg', filename: 'b.jpg', gps_location: [48.85, 2.35], rating: 5 },
      { path: '/c.jpg', filename: 'c.jpg', gps_location: [35.67, 139.65], rating: 3 }
    ];

    WiPhotoMap.render(photos);
    const mapObj = L._stats.maps[0];
    mapObj._setViewport(-85, -179, 85, 179, 10);

    // Baseline pass
    WiPhotoMap.updateClusters();
    const clearAfterFirst = L._stats.clearLayersCount;
    const addAfterFirst = L._stats.addLayerCount;
    const removeAfterFirst = L._stats.removeLayerCount;
    assert.equal(clearAfterFirst, 0, 'updateClusters must never call clearLayers()');
    assert.equal(L._stats.layerGroups[0].getLayers().length, 3);

    // Repeat identical viewport update -> zero add/remove/clear churn
    WiPhotoMap.updateClusters();
    assert.equal(L._stats.clearLayersCount, 0);
    assert.equal(L._stats.addLayerCount, addAfterFirst, 'Unchanged markers must be reused from markerCache');
    assert.equal(L._stats.removeLayerCount, removeAfterFirst, 'Unchanged markers must not be removed');

    // Pan viewport to exclude Tokyo (/c.jpg) -> removes only 1 marker, adds 0
    mapObj._setViewport(40, -5, 60, 45, 10);
    WiPhotoMap.updateClusters();
    assert.equal(L._stats.clearLayersCount, 0);
    assert.equal(L._stats.addLayerCount, addAfterFirst);
    assert.equal(L._stats.removeLayerCount, removeAfterFirst + 1);
    assert.equal(L._stats.layerGroups[0].getLayers().length, 2);

    WiPhotoMap.destroy();
  });

  it('6. Lazy popup creation defers DOM/<img> creation until open & prevents XSS', () => {
    const h = createMapHarness();
    const { WiPhotoMap, L, doc, viewerOpened, clipboardCopies } = h;

    const xssFilename = '<img src=x onerror="window.__xss=1">';
    const photos = [
      {
        path: '/p1.jpg',
        filename: xssFilename,
        thumbnail: '/t/p1.jpg',
        gps_location: [55.75, 37.61],
        rating: 5,
        flag_status: 'picked',
        color_label: 'red',
        camera_model: '<script>alert(1)</script>',
        date_taken: '2024:07:01 12:00:00',
        width: 4000,
        height: 3000,
        sharpness: 9.4,
        tags: ['<b>tag1</b>', 'tag2', 'tag3', 'tag4']
      }
    ];

    WiPhotoMap.render(photos);
    const mapObj = L._stats.maps[0];
    // Reset counters and render marker without filmstrip interference
    doc.getElementById('map-filmstrip-list').textContent = '';
    const markersBefore = L._stats.markers.length;

    // Move viewport to zoom 12 where single photo marker is created
    mapObj._setViewport(55, 37, 56, 38, 12);
    doc.resetCreatedCounts();
    WiPhotoMap.updateClusters();

    const newMarkers = L._stats.markers.slice(markersBefore);
    assert.equal(newMarkers.length, 1);
    const photoMarker = newMarkers[0];

    // Before click/openPopup: popup DOM must NOT be bound or built
    assert.equal(photoMarker._bindPopupCalls, 0, 'bindPopup must not run eagerly during updateClusters');
    assert.equal(photoMarker._popupContent, null);

    // Now open popup via click -> builds popup DOM lazily once
    photoMarker.fire('click');
    assert.equal(photoMarker._bindPopupCalls, 1, 'Popup must bind lazily on first open');
    assert.equal(photoMarker._popupOpened, true);
    assert.ok(photoMarker._popupContent);

    const card = photoMarker._popupContent;
    assert.equal(card.className, 'map-popup-card');
    const popupImg = card.querySelector('.map-popup-thumb');
    assert.ok(popupImg);
    assert.equal(popupImg.loading, 'lazy');
    assert.equal(popupImg.decoding, 'async');
    assert.equal(card.querySelector('.map-popup-title').textContent, xssFilename);
    assert.equal(card.querySelectorAll('.map-popup-tag').length, 3, 'Tags should be capped at 3');
    assert.equal(doc._innerHtmlWrites.length, 0, 'Popup & map DOM must never assign innerHTML');

    // Second click must reuse bound popup without rebuilding
    photoMarker.fire('click');
    assert.equal(photoMarker._bindPopupCalls, 1, 'Second click must not rebuild popup');

    // Popup action buttons: Open in Viewer, Copy GPS, Zoom to photo
    const actionBtns = card.querySelectorAll('.map-popup-btn');
    assert.equal(actionBtns.length, 3);
    actionBtns[0].click();
    assert.equal(viewerOpened.length, 1);
    assert.equal(viewerOpened[0].path, '/p1.jpg');
    actionBtns[1].click();
    assert.deepEqual(clipboardCopies, ['55.750000, 37.610000']);
    actionBtns[2].click();
    assert.equal(mapObj.getZoom(), 17);

    WiPhotoMap.destroy();
  });

  it('7. Empty state, co-located cluster drawer, theme persistence & null-safe DOM', () => {
    const h = createMapHarness();
    const { WiPhotoMap, L, doc, storage, switchedViews } = h;

    // Empty photo list -> shows empty state and back button switches to gallery
    WiPhotoMap.render([]);
    const emptyEl = doc.getElementById('map-empty-state');
    assert.equal(emptyEl.classList.contains('hidden'), false);
    assert.ok(doc.getElementById('map-empty-subtitle').textContent.length > 0);
    doc.getElementById('map-empty-back-btn').click();
    assert.deepEqual(switchedViews, ['gallery']);

    // Co-located photos -> clicking cluster at zoom >= 15 opens drawer instead of zooming
    const colocated = [
      { path: '/co1.jpg', filename: 'co1.jpg', gps_location: [55.75580, 37.61730], rating: 4 },
      { path: '/co2.jpg', filename: 'co2.jpg', gps_location: [55.75581, 37.61731], rating: 5 },
      { path: '/co3.jpg', filename: 'co3.jpg', gps_location: [55.75582, 37.61732], rating: 3 }
    ];
    WiPhotoMap.render(colocated);
    assert.equal(emptyEl.classList.contains('hidden'), true);

    const mapObj = L._stats.maps[0];
    mapObj._setViewport(55.7, 37.5, 55.8, 37.7, 15);
    WiPhotoMap.updateClusters();

    const clusterMarkers = L._stats.layerGroups[0].getLayers().filter(m => m._tooltip);
    assert.equal(clusterMarkers.length, 1);
    clusterMarkers[0].fire('click');

    const drawer = doc.getElementById('map-cluster-drawer');
    const drawerGrid = doc.getElementById('map-cluster-drawer-grid');
    assert.equal(drawer.classList.contains('hidden'), false, 'Co-located cluster click must open drawer');
    assert.equal(drawerGrid.children.length, 3);
    assert.ok(doc.getElementById('map-cluster-drawer-title').textContent.includes('3'));

    doc.getElementById('map-cluster-drawer-close').click();
    assert.equal(drawer.classList.contains('hidden'), true);

    // Theme cycling persists to localStorage and toggles .map-tiles-dark
    assert.equal(WiPhotoMap.getTheme(), 'dark');
    assert.equal(doc.getElementById('map-container').classList.contains('map-tiles-dark'), true);
    assert.equal(WiPhotoMap.cycleTheme(), 'light');
    assert.equal(storage.get('wiphoto_map_theme'), 'light');
    assert.equal(doc.getElementById('map-container').classList.contains('map-tiles-dark'), false);
    assert.equal(WiPhotoMap.cycleTheme(), 'topo');
    assert.equal(WiPhotoMap.cycleTheme(), 'dark');

    // Tile error toggles offline badge
    const tileLayer = L._stats.tileLayers[0];
    tileLayer.fire('tileerror');
    assert.equal(doc.getElementById('map-stat-offline').classList.contains('hidden'), false);
    tileLayer.fire('tileload');
    assert.equal(doc.getElementById('map-stat-offline').classList.contains('hidden'), true);

    WiPhotoMap.destroy();
    assert.equal(WiPhotoMap.isInitialized, false);

    // Null-safe DOM test (no map DOM elements in document)
    const bare = createMapHarness({ withMapDom: false, withLeaflet: false });
    assert.doesNotThrow(() => {
      bare.WiPhotoMap.init();
      bare.WiPhotoMap.render(colocated);
      bare.WiPhotoMap.updateClusters();
      bare.WiPhotoMap.setFilter('rated');
      bare.WiPhotoMap.setTheme('topo');
      bare.WiPhotoMap.toggleFilmstrip();
      bare.WiPhotoMap.destroy();
    });
  });

  it('8. Performance stress test with 5,500 geotagged photos under strict ms budgets', () => {
    const h = createMapHarness();
    const { WiPhotoMap, L } = h;

    const count = 5500;
    const photos = new Array(count);
    for (let i = 0; i < count; i++) {
      const lat = -70 + ((i * 140) / count);
      const lon = -165 + ((i * 330) / count);
      photos[i] = {
        id: `p_${i}`,
        path: `/stress/photo_${i}.jpg`,
        filename: `photo_${i}.jpg`,
        thumbnail: `/stress/thumb_${i}.jpg`,
        gps_location: [lat, lon],
        rating: (i % 5) + 1,
        flag_status: i % 4 === 0 ? 'picked' : '',
        faces_count: i % 7 === 0 ? 1 : 0,
        date_taken: `2024:06:${String((i % 28) + 1).padStart(2, '0')} 12:00:00`
      };
    }

    const tFilterStart = performance.now();
    const picked = WiPhotoMap.filterPhotos(photos, 'picked');
    const filterMs = performance.now() - tFilterStart;
    assert.equal(picked.length, Math.ceil(count / 4));
    assert.ok(filterMs < 50, `filterPhotos(5500) took ${filterMs.toFixed(2)}ms (<50ms budget)`);

    const tRouteStart = performance.now();
    const routeStops = WiPhotoMap.getChronologicalRoutePhotos(photos);
    const routeMs = performance.now() - tRouteStart;
    assert.equal(routeStops.length, count);
    assert.ok(routeMs < 150, `getChronologicalRoutePhotos(5500) took ${routeMs.toFixed(2)}ms (<150ms budget)`);

    const tRenderStart = performance.now();
    WiPhotoMap.render(photos);
    const renderMs = performance.now() - tRenderStart;
    assert.ok(renderMs < 3500, `WiPhotoMap.render(5500) with map/reduce took ${renderMs.toFixed(2)}ms (<3500ms budget)`);

    const sc = h.getSuperclusterInstance();
    assert.ok(sc, 'Supercluster instance must be created');

    const tQueryStart = performance.now();
    const clusters = sc.getClusters([-180, -85, 180, 85], 5);
    const queryMs = performance.now() - tQueryStart;
    assert.ok(clusters.length > 0);
    assert.ok(queryMs < 35, `Supercluster.getClusters(5500, z=5) took ${queryMs.toFixed(2)}ms (<35ms budget)`);

    const mapObj = L._stats.maps[0];
    mapObj._setViewport(-85, -179, 85, 179, 5);
    const tUpdateStart = performance.now();
    WiPhotoMap.updateClusters();
    const updateMs = performance.now() - tUpdateStart;
    assert.ok(updateMs < 600, `Initial WiPhotoMap.updateClusters(5500) took ${updateMs.toFixed(2)}ms (<600ms budget)`);

    const tCachedUpdateStart = performance.now();
    WiPhotoMap.updateClusters();
    const cachedUpdateMs = performance.now() - tCachedUpdateStart;
    assert.ok(cachedUpdateMs < 50, `Cached WiPhotoMap.updateClusters(5500) took ${cachedUpdateMs.toFixed(2)}ms (<50ms budget)`);

    console.log(
      `  ✓ 5,500 Photos Stress: filter ${filterMs.toFixed(2)}ms | route ${routeMs.toFixed(2)}ms | render+index ${renderMs.toFixed(2)}ms | query ${queryMs.toFixed(2)}ms | update ${updateMs.toFixed(2)}ms | cached ${cachedUpdateMs.toFixed(2)}ms`
    );

    WiPhotoMap.destroy();
  });

  it('9. Regression: transitioning from empty [] scan reset to GPS photos updates stats and markers', () => {
    const h = createMapHarness();
    const { WiPhotoMap, doc, L } = h;
    WiPhotoMap.init();
    const mapObj = L._stats.maps[0];
    mapObj._setViewport(53.30, 58.90, 53.50, 59.10, 12);

    // 1. Simulate welcome.js resetting gallery to [] at scan start
    WiPhotoMap.render([]);
    assert.equal(doc.getElementById('map-empty-state').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('map-stat-total').textContent, 'Всего: 0');

    // 2. Simulate scanned Magnitogorsk photos arriving (3 with GPS, 1 without)
    const batch = [
      { path: 'C:\\demo\\mgn_01.jpg', filename: 'mgn_01.jpg', gps_location: [53.378783, 58.994806], date_taken: '2021-08-27 14:48:43', rating: 0 },
      { path: 'C:\\demo\\mgn_02.jpg', filename: 'mgn_02.jpg', gps_location: [53.385456, 58.998131], date_taken: '2021-08-27 15:04:43', rating: 0 },
      { path: 'C:\\demo\\mgn_04.jpg', filename: 'mgn_04.jpg', gps_location: null, date_taken: '', rating: 0 },
      { path: 'C:\\demo\\mgn_05.jpg', filename: 'mgn_05.jpg', gps_location: [53.407200, 58.990811], date_taken: '2021-08-27 15:28:16', rating: 0 },
    ];
    WiPhotoMap.render(batch);
    WiPhotoMap.updateClusters();

    assert.equal(doc.getElementById('map-empty-state').classList.contains('hidden'), true);
    assert.equal(doc.getElementById('map-stat-total').textContent, 'Всего: 3');
    assert.equal(doc.getElementById('map-stat-visible').textContent, 'В кадре: 3');
    assert.equal(WiPhotoMap.getStats().total, 3);
    assert.equal(WiPhotoMap.getStats().geotaggedTotal, 3);
    WiPhotoMap.destroy();
  });
});
