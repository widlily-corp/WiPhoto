// ═══ WiPhoto Geo-Map Module (Offline Leaflet + Supercluster) ═══

const WiPhotoMap = (() => {
  const THEME_STORAGE_KEY = 'wiphoto_map_theme';
  const THEME_ORDER = ['dark', 'light', 'topo'];
  const THEMES = {
    dark: {
      id: 'dark',
      label: 'Тёмная',
      url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '&copy; OpenStreetMap contributors',
      darkFilter: true,
      maxZoom: 19
    },
    light: {
      id: 'light',
      label: 'Светлая',
      url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '&copy; OpenStreetMap contributors',
      darkFilter: false,
      maxZoom: 19
    },
    topo: {
      id: 'topo',
      label: 'Топо',
      url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
      attribution: '&copy; OpenTopoMap (CC-BY-SA)',
      darkFilter: false,
      maxZoom: 17
    }
  };

  const VALID_FILTERS = new Set(['all', 'rated', 'picked', 'people']);
  const FILMSTRIP_LIMIT = 48;
  const TOUR_STEP_MS = 2200;
  const COLOCATED_EPSILON = 1e-4;
  const MAX_CONCURRENT_THUMBS = 4;
  const DRAWER_PAGE_SIZE = 60;

  let mapInstance = null;
  let tileLayer = null;
  let graticuleLayer = null;
  let markerLayerGroup = null;
  let routeLayerGroup = null;
  let superclusterInstance = null;
  let resizeObserver = null;
  let isInitialized = false;

  // Bounded-concurrency thumbnail fetch queue
  const thumbQueue = [];
  const inFlightThumbs = new Map();
  let activeThumbFetches = 0;

  // Data & O(1) indexes
  let geotaggedPhotos = [];
  let filteredPhotos = [];
  let currentGeoPoints = [];
  let currentBounds = [];
  let photoByPath = new Map();
  let markerCache = new Map();
  let clusterMetaCache = new Map();
  let lastPhotosSignature = null;
  let lastFilmstripSignature = '';

  // Interactive UI state
  let activeFilter = 'all';
  let currentTheme = loadSavedTheme();
  let isRouteVisible = false;
  let isTourPlaying = false;
  let tourIndex = 0;
  let tourStops = [];
  let tourTimer = null;
  let highlightedPath = null;
  let tileErrorCount = 0;
  let isOfflineTiles = false;
  let hasFittedInitialBounds = false;

  // Async scheduling & listener cleanup handles
  let viewportRafId = null;
  let initFitRafId = null;
  let resizeDebounceTimer = null;
  let focusPopupTimer = null;
  let domListeners = [];
  let tileContainerCleanup = null;
  let fallbackRouteLayer = null;

  function loadSavedTheme() {
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = localStorage.getItem(THEME_STORAGE_KEY);
        if (saved && THEMES[saved]) return saved;
      }
    } catch (_err) {
      // Ignore storage errors in restricted environments
    }
    return 'dark';
  }

  function saveTheme(themeId) {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(THEME_STORAGE_KEY, themeId);
      }
    } catch (_err) {
      // Ignore storage errors
    }
  }

  function getEl(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function safeAssetUrl(filePath) {
    if (!filePath) return '';
    if (typeof Utils !== 'undefined' && typeof Utils.assetUrl === 'function') {
      return Utils.assetUrl(filePath);
    }
    return filePath;
  }

  function notifyToast(message, type = 'info') {
    if (typeof Utils !== 'undefined' && typeof Utils.toast === 'function') {
      Utils.toast(message, type);
    }
  }

  function addDomListener(target, eventName, handler, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(eventName, handler, options);
    domListeners.push({ target, eventName, handler, options });
  }

  function removeAllDomListeners() {
    for (let i = 0; i < domListeners.length; i++) {
      const { target, eventName, handler, options } = domListeners[i];
      if (target && typeof target.removeEventListener === 'function') {
        target.removeEventListener(eventName, handler, options);
      }
    }
    domListeners = [];
  }

  // Validate latitude and longitude bounds
  function isValidCoordinate(lat, lon) {
    if (typeof lat !== 'number' || typeof lon !== 'number') return false;
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  }

  function parsePhotoTimestamp(dateVal) {
    if (!dateVal) return null;
    if (dateVal instanceof Date) {
      const ts = dateVal.getTime();
      return Number.isFinite(ts) ? ts : null;
    }
    if (typeof dateVal === 'number') {
      return Number.isFinite(dateVal) ? dateVal : null;
    }
    if (typeof dateVal !== 'string') return null;
    if (typeof Utils !== 'undefined' && typeof Utils.parseExifDate === 'function') {
      const d = Utils.parseExifDate(dateVal);
      return d && Number.isFinite(d.getTime()) ? d.getTime() : null;
    }
    const cleaned = dateVal.trim().replace(/^"(.*)"$/, '$1').replace(/^(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
    const parsed = new Date(cleaned);
    const ts = parsed.getTime();
    return Number.isFinite(ts) ? ts : null;
  }

  function formatShortDate(tsOrStr) {
    const ts = typeof tsOrStr === 'number' ? tsOrStr : parsePhotoTimestamp(tsOrStr);
    if (ts === null) return '';
    try {
      return new Date(ts).toLocaleDateString('ru-RU', {
        day: 'numeric',
        month: 'short',
        year: 'numeric'
      });
    } catch (_err) {
      return new Date(ts).toISOString().slice(0, 10);
    }
  }

  function formatDateRange(minTs, maxTs) {
    if (minTs === null || minTs === undefined) return '—';
    const startStr = formatShortDate(minTs);
    if (maxTs === null || maxTs === undefined || minTs === maxTs) {
      return startStr || '—';
    }
    const endStr = formatShortDate(maxTs);
    if (!endStr || startStr === endStr) return startStr || '—';
    return `${startStr} — ${endStr}`;
  }

  // Convert photo object into GeoJSON Point Feature for Supercluster
  function photoToGeoJsonPoint(photo) {
    if (!photo || !photo.gps_location || !Array.isArray(photo.gps_location) || photo.gps_location.length < 2) {
      return null;
    }
    const [lat, lon] = photo.gps_location;
    if (!isValidCoordinate(lat, lon)) {
      return null;
    }

    const dateTs = parsePhotoTimestamp(photo.date_taken);

    return {
      type: 'Feature',
      properties: {
        id: photo.id || photo.path,
        path: photo.path,
        filename: photo.filename || 'Photo',
        thumbnail: photo.thumbnail || '',
        rating: Number(photo.rating) || 0,
        date_taken: photo.date_taken || '',
        date_ts: dateTs,
        camera_model: photo.camera_model || '',
        flag_status: photo.flag_status || '',
        color_label: photo.color_label || '',
        sharpness: typeof photo.sharpness === 'number' && Number.isFinite(photo.sharpness) ? photo.sharpness : 0,
        width: Number(photo.width) || 0,
        height: Number(photo.height) || 0,
        tags: Array.isArray(photo.tags) ? photo.tags : [],
        faces_count: Number(photo.faces_count) || 0,
        animals_count: Number(photo.animals_count) || 0,
        is_video: Boolean(photo.is_video),
        is_raw: Boolean(photo.is_raw),
        gps_location: [lat, lon]
      },
      geometry: {
        type: 'Point',
        coordinates: [lon, lat] // GeoJSON format: [longitude, latitude]
      }
    };
  }

  // Supercluster map/reduce callbacks for O(1) cluster metadata aggregation
  function clusterMap(props) {
    const rating = Number(props.rating) || 0;
    const picked = props.flag_status === 'picked' ? 1 : 0;
    const hasThumb = props.thumbnail ? 1 : 0;
    const dateTs = props.date_ts !== undefined ? props.date_ts : parsePhotoTimestamp(props.date_taken);

    return {
      previewThumb: props.thumbnail || '',
      previewPath: props.path || '',
      previewFilename: props.filename || '',
      minDate: dateTs,
      maxDate: dateTs,
      maxRating: rating,
      pickedCount: picked,
      _previewScore: rating * 10 + picked * 5 + hasThumb
    };
  }

  function clusterReduce(accumulated, props) {
    const accScore = accumulated._previewScore !== undefined ? accumulated._previewScore : -1;
    const incScore = props._previewScore !== undefined
      ? props._previewScore
      : ((Number(props.maxRating) || 0) * 10 + (props.pickedCount ? 5 : 0) + (props.previewThumb ? 1 : 0));

    if (props.previewPath && (incScore > accScore || (!accumulated.previewThumb && props.previewThumb) || !accumulated.previewPath)) {
      accumulated.previewThumb = props.previewThumb || '';
      accumulated.previewPath = props.previewPath || '';
      accumulated.previewFilename = props.previewFilename || '';
      accumulated._previewScore = incScore;
    }

    if (props.minDate !== null && props.minDate !== undefined) {
      if (accumulated.minDate === null || accumulated.minDate === undefined || props.minDate < accumulated.minDate) {
        accumulated.minDate = props.minDate;
      }
    }

    if (props.maxDate !== null && props.maxDate !== undefined) {
      if (accumulated.maxDate === null || accumulated.maxDate === undefined || props.maxDate > accumulated.maxDate) {
        accumulated.maxDate = props.maxDate;
      }
    }

    const incRating = Number(props.maxRating) || 0;
    if (incRating > (accumulated.maxRating || 0)) {
      accumulated.maxRating = incRating;
    }

    accumulated.pickedCount = (accumulated.pickedCount || 0) + (Number(props.pickedCount) || 0);
  }

  // Memoized cluster metadata lookup: O(1) when Supercluster ran map/reduce, memoized fallback for minimal build
  function getClusterMetadata(feature) {
    if (!feature || !feature.properties) {
      return {
        previewThumb: '',
        previewPath: '',
        previewFilename: '',
        minDate: null,
        maxDate: null,
        maxRating: 0,
        pickedCount: 0
      };
    }

    const props = feature.properties;
    if (props.previewPath !== undefined || props.maxRating !== undefined || props.pickedCount !== undefined) {
      return {
        previewThumb: props.previewThumb || '',
        previewPath: props.previewPath || '',
        previewFilename: props.previewFilename || '',
        minDate: props.minDate ?? null,
        maxDate: props.maxDate ?? null,
        maxRating: Number(props.maxRating) || 0,
        pickedCount: Number(props.pickedCount) || 0
      };
    }

    const clusterId = props.cluster_id;
    if (clusterMetaCache.has(clusterId)) {
      return clusterMetaCache.get(clusterId);
    }

    const acc = {
      previewThumb: '',
      previewPath: '',
      previewFilename: '',
      minDate: null,
      maxDate: null,
      maxRating: 0,
      pickedCount: 0,
      _previewScore: -1
    };

    if (superclusterInstance) {
      let children = typeof superclusterInstance.getChildren === 'function'
        ? superclusterInstance.getChildren(clusterId)
        : [];
      if ((!children || children.length === 0) && typeof superclusterInstance.getLeaves === 'function') {
        children = superclusterInstance.getLeaves(clusterId, 24, 0);
      }

      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const childProps = child && child.properties;
        if (!childProps) continue;

        if (childProps.cluster) {
          const childMeta = getClusterMetadata(child);
          clusterReduce(acc, childMeta);
        } else {
          clusterReduce(acc, clusterMap(childProps));
        }
      }
    }

    clusterMetaCache.set(clusterId, acc);
    return acc;
  }

  function filterPhotos(photos, filterName = 'all') {
    if (!Array.isArray(photos) || photos.length === 0) return [];
    const normalizedFilter = VALID_FILTERS.has(filterName) ? filterName : 'all';

    const result = [];
    for (let i = 0; i < photos.length; i++) {
      const photo = photos[i];
      if (!photo || !Array.isArray(photo.gps_location) || photo.gps_location.length < 2) continue;
      const [lat, lon] = photo.gps_location;
      if (!isValidCoordinate(lat, lon)) continue;

      if (normalizedFilter === 'rated' && (Number(photo.rating) || 0) < 4) continue;
      if (normalizedFilter === 'picked' && photo.flag_status !== 'picked') continue;
      if (normalizedFilter === 'people' && !((Number(photo.faces_count) || 0) > 0 || (Number(photo.animals_count) || 0) > 0)) continue;

      result.push(photo);
    }
    return result;
  }

  function getChronologicalRoutePhotos(photos) {
    if (!Array.isArray(photos) || photos.length === 0) return [];
    const dated = [];

    for (let i = 0; i < photos.length; i++) {
      const photo = photos[i];
      if (!photo || !Array.isArray(photo.gps_location) || photo.gps_location.length < 2) continue;
      const [lat, lon] = photo.gps_location;
      if (!isValidCoordinate(lat, lon)) continue;

      const ts = parsePhotoTimestamp(photo.date_taken);
      if (ts === null) continue;

      dated.push({ photo, lat, lon, timestamp: ts });
    }

    dated.sort((a, b) => {
      if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
      return String(a.photo.path || a.photo.filename || '').localeCompare(String(b.photo.path || b.photo.filename || ''));
    });

    return dated;
  }

  function getViewportPhotos(photos, bounds, limit = FILMSTRIP_LIMIT) {
    if (!Array.isArray(photos) || photos.length === 0 || !bounds) {
      return { totalInBounds: 0, items: [] };
    }

    const sw = typeof bounds.getSouthWest === 'function' ? bounds.getSouthWest() : bounds.sw;
    const ne = typeof bounds.getNorthEast === 'function' ? bounds.getNorthEast() : bounds.ne;
    if (!sw || !ne) {
      return { totalInBounds: 0, items: [] };
    }

    const minLat = Math.min(sw.lat, ne.lat);
    const maxLat = Math.max(sw.lat, ne.lat);
    const minLng = sw.lng;
    const maxLng = ne.lng;
    const wrapsDateLine = minLng > maxLng;

    let totalInBounds = 0;
    const items = [];

    for (let i = 0; i < photos.length; i++) {
      const photo = photos[i];
      if (!photo || !Array.isArray(photo.gps_location) || photo.gps_location.length < 2) continue;
      const [lat, lon] = photo.gps_location;
      if (!isValidCoordinate(lat, lon)) continue;

      if (lat < minLat || lat > maxLat) continue;
      const lonInBounds = wrapsDateLine
        ? (lon >= minLng || lon <= maxLng)
        : (lon >= minLng && lon <= maxLng);
      if (!lonInBounds) continue;

      totalInBounds++;
      if (items.length < limit) {
        items.push(photo);
      }
    }

    return { totalInBounds, items };
  }

  function computePhotosSignature(photoList) {
    if (!Array.isArray(photoList)) return 'empty';
    let hash = 2166136261;
    let gpsCount = 0;

    const mixStr = (str) => {
      const s = String(str || '');
      for (let k = 0; k < s.length; k++) {
        hash ^= s.charCodeAt(k);
        hash = Math.imul(hash, 16777619);
      }
    };

    for (let i = 0; i < photoList.length; i++) {
      const p = photoList[i];
      if (!p) continue;
      mixStr(p.path || p.id || i);
      hash ^= (Number(p.rating) || 0) & 0xff;
      hash = Math.imul(hash, 16777619);
      mixStr(p.flag_status);
      mixStr(p.thumbnail);
      mixStr(p.date_taken);
      hash ^= ((Number(p.faces_count) || 0) << 4) ^ (Number(p.animals_count) || 0);
      hash = Math.imul(hash, 16777619);

      if (Array.isArray(p.gps_location) && p.gps_location.length >= 2) {
        const [lat, lon] = p.gps_location;
        if (isValidCoordinate(lat, lon)) {
          gpsCount++;
          mixStr(`${lat.toFixed(6)},${lon.toFixed(6)}`);
        }
      }
    }

    return `${photoList.length}:${gpsCount}:${hash >>> 0}`;
  }

  function scheduleRaf(fn) {
    if (typeof requestAnimationFrame === 'function') {
      return { type: 'raf', id: requestAnimationFrame(fn) };
    }
    return { type: 'timeout', id: setTimeout(fn, 16) };
  }

  function cancelScheduledRaf(handle) {
    if (!handle) return;
    if (handle.type === 'raf' && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(handle.id);
    } else {
      clearTimeout(handle.id);
    }
  }

  function scheduleViewportUpdate() {
    if (viewportRafId) return;
    viewportRafId = scheduleRaf(() => {
      viewportRafId = null;
      updateClusters();
    });
  }

  function flyToOrSetView(lat, lon, zoom) {
    if (!mapInstance) return;
    const targetZoom = Math.max(1, Math.min(18, Math.round(zoom)));
    if (typeof mapInstance.flyTo === 'function') {
      mapInstance.flyTo([lat, lon], targetZoom, { duration: 0.65 });
    } else if (typeof mapInstance.setView === 'function') {
      mapInstance.setView([lat, lon], targetZoom);
    }
  }

  function setButtonLabel(btn, text) {
    if (!btn) return;
    const span = typeof btn.querySelector === 'function' ? btn.querySelector('span') : null;
    if (span) {
      span.textContent = text;
    } else {
      btn.textContent = text;
    }
  }

  function applyThemeToDom() {
    const theme = THEMES[currentTheme] || THEMES.dark;
    const container = getEl('map-container');
    if (container) {
      container.classList.toggle('map-tiles-dark', Boolean(theme.darkFilter));
    }
    if (tileLayer && tileLayer._container) {
      tileLayer._container.classList.toggle('map-tiles-dark', Boolean(theme.darkFilter));
    }
    if (mapInstance && mapInstance._panes && mapInstance._panes.tilePane) {
      mapInstance._panes.tilePane.classList.toggle('map-tiles-dark', Boolean(theme.darkFilter));
    }

    const themeBtn = getEl('map-btn-theme');
    if (themeBtn) {
      themeBtn.dataset.theme = theme.id;
      setButtonLabel(themeBtn, `Тема: ${theme.label}`);
    }
  }

  function updateOfflineBadge() {
    const offlineEl = getEl('map-stat-offline');
    if (offlineEl) {
      offlineEl.classList.toggle('hidden', !isOfflineTiles);
    }
    syncOfflineGraticule();
  }

  function createOfflineGraticuleLayer() {
    if (typeof L === 'undefined' || typeof L.GridLayer !== 'function') return null;
    const GraticuleGrid = L.GridLayer.extend({
      createTile(coords) {
        if (typeof document === 'undefined') return {};
        const tile = document.createElement('canvas');
        const size = this.getTileSize();
        tile.width = size.x;
        tile.height = size.y;
        const ctx = tile.getContext && tile.getContext('2d');
        if (!ctx) return tile;

        ctx.fillStyle = '#0c0e14';
        ctx.fillRect(0, 0, size.x, size.y);

        // Subtle graticule grid lines
        ctx.strokeStyle = 'rgba(113, 118, 224, 0.16)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(size.x, 0);
        ctx.moveTo(0, 0);
        ctx.lineTo(0, size.y);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(255, 255, 255, 0.04)';
        ctx.beginPath();
        ctx.moveTo(size.x / 2, 0);
        ctx.lineTo(size.x / 2, size.y);
        ctx.moveTo(0, size.y / 2);
        ctx.lineTo(size.x, size.y / 2);
        ctx.stroke();

        // Tile lat/lon label
        const n = Math.pow(2, coords.z);
        const lon = (coords.x / n) * 360 - 180;
        const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * coords.y) / n)));
        const lat = (latRad * 180) / Math.PI;
        ctx.fillStyle = 'rgba(142, 146, 155, 0.55)';
        ctx.font = '10px monospace';
        ctx.fillText(`${lat.toFixed(1)}°, ${lon.toFixed(1)}°`, 8, 16);

        return tile;
      }
    });
    return new GraticuleGrid({ zIndex: 1 });
  }

  function syncOfflineGraticule() {
    if (!mapInstance) return;
    if (isOfflineTiles) {
      if (!graticuleLayer) {
        graticuleLayer = createOfflineGraticuleLayer();
        if (graticuleLayer && typeof graticuleLayer.addTo === 'function') {
          graticuleLayer.addTo(mapInstance);
        } else if (graticuleLayer && typeof mapInstance.addLayer === 'function') {
          mapInstance.addLayer(graticuleLayer);
        }
      }
    } else if (graticuleLayer) {
      if (typeof mapInstance.removeLayer === 'function') {
        mapInstance.removeLayer(graticuleLayer);
      }
      graticuleLayer = null;
    }
  }

  function attachTileListeners(layer) {
    if (tileContainerCleanup) {
      tileContainerCleanup();
      tileContainerCleanup = null;
    }
    if (!layer) return;

    const onTileError = () => {
      tileErrorCount++;
      if (!isOfflineTiles) {
        isOfflineTiles = true;
        updateOfflineBadge();
      }
    };

    const onTileLoad = () => {
      tileErrorCount = 0;
      if (isOfflineTiles) {
        isOfflineTiles = false;
        updateOfflineBadge();
      }
    };

    if (typeof layer.on === 'function') {
      layer.on('tileerror', onTileError);
      layer.on('tileload', onTileLoad);
    }

    const tileContainer = layer._container;
    if (tileContainer && typeof tileContainer.addEventListener === 'function') {
      const captureError = (e) => {
        const target = e && e.target;
        if (!target || target.tagName !== 'IMG') return;
        const src = target.getAttribute('src') || target.src || '';
        if (src.startsWith('data:')) return;
        onTileError();
      };
      const captureLoad = (e) => {
        const target = e && e.target;
        if (!target || target.tagName !== 'IMG') return;
        const src = target.getAttribute('src') || target.src || '';
        if (src.startsWith('data:')) return;
        onTileLoad();
      };
      tileContainer.addEventListener('error', captureError, true);
      tileContainer.addEventListener('load', captureLoad, true);
      tileContainerCleanup = () => {
        tileContainer.removeEventListener('error', captureError, true);
        tileContainer.removeEventListener('load', captureLoad, true);
      };
    }
  }

  function mountTileLayer() {
    if (!mapInstance || typeof L === 'undefined' || typeof L.tileLayer !== 'function') return;
    const theme = THEMES[currentTheme] || THEMES.dark;

    tileErrorCount = 0;
    isOfflineTiles = false;
    updateOfflineBadge();

    if (typeof mapInstance.getZoom === 'function' && typeof mapInstance.setZoom === 'function' && mapInstance.getZoom() > theme.maxZoom) {
      mapInstance.setZoom(theme.maxZoom);
    }

    if (tileLayer && typeof tileLayer.setUrl === 'function') {
      if (tileLayer.options) {
        tileLayer.options.maxZoom = theme.maxZoom;
        tileLayer.options.attribution = theme.attribution;
      }
      tileLayer.setUrl(theme.url);
      applyThemeToDom();
      return;
    }

    if (tileLayer && typeof mapInstance.removeLayer === 'function') {
      mapInstance.removeLayer(tileLayer);
    }

    tileLayer = L.tileLayer(theme.url, {
      maxZoom: theme.maxZoom,
      attribution: theme.attribution,
      keepBuffer: 4,
      updateWhenIdle: true,
      updateWhenZooming: false
    });
    if (typeof tileLayer.addTo === 'function') {
      tileLayer.addTo(mapInstance);
    } else if (typeof mapInstance.addLayer === 'function') {
      mapInstance.addLayer(tileLayer);
    }

    attachTileListeners(tileLayer);
    applyThemeToDom();
  }

  function bindHudControls() {
    removeAllDomListeners();

    const filtersContainer = getEl('map-filters');
    if (filtersContainer) {
      addDomListener(filtersContainer, 'click', (e) => {
        const btn = e.target && typeof e.target.closest === 'function'
          ? e.target.closest('[data-map-filter]')
          : null;
        if (!btn) return;
        const filterName = btn.dataset.mapFilter;
        if (filterName) {
          setFilter(filterName);
        }
      });
    }

    addDomListener(getEl('map-btn-fit'), 'click', () => fitAll());
    addDomListener(getEl('map-btn-route'), 'click', () => toggleRoute());
    addDomListener(getEl('map-btn-tour'), 'click', () => toggleTour());
    addDomListener(getEl('map-btn-theme'), 'click', () => cycleTheme());
    addDomListener(getEl('map-btn-strip-toggle'), 'click', () => toggleFilmstrip());
    addDomListener(getEl('map-cluster-drawer-close'), 'click', () => closeClusterDrawer());
    addDomListener(getEl('map-empty-back-btn'), 'click', () => {
      if (typeof App !== 'undefined' && typeof App.switchView === 'function') {
        App.switchView('gallery');
      }
    });

    syncFilterButtons();
    applyThemeToDom();
    syncRouteAndTourButtons();
  }

  function syncFilterButtons() {
    if (typeof document === 'undefined') return;
    const buttons = document.querySelectorAll('#map-filters [data-map-filter]');
    buttons.forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mapFilter === activeFilter);
    });
  }

  function syncRouteAndTourButtons() {
    const routeBtn = getEl('map-btn-route');
    if (routeBtn) {
      routeBtn.classList.toggle('active', isRouteVisible);
    }
    const tourBtn = getEl('map-btn-tour');
    if (tourBtn) {
      tourBtn.classList.toggle('active', isTourPlaying);
      tourBtn.dataset.tourPlaying = isTourPlaying ? 'true' : 'false';
      setButtonLabel(tourBtn, isTourPlaying ? 'Пауза' : 'Тур');
    }
  }

  // Initialize Leaflet Map instance
  function initMapContainer() {
    const container = getEl('map-container');
    if (!container) return null;

    if (!mapInstance && typeof L !== 'undefined') {
      mapInstance = L.map('map-container', {
        center: [55.7558, 37.6173],
        zoom: 4,
        zoomControl: true,
        dragging: true,
        inertia: true,
        inertiaDeceleration: 2800,
        inertiaMaxSpeed: 1800,
        easeLinearity: 0.2,
        wheelDebounceTime: 40,
        wheelPxPerZoomLevel: 120,
        scrollWheelZoom: true,
        doubleClickZoom: true,
        boxZoom: false,
        tap: false,
        worldCopyJump: true,
        maxBounds: [[-85, -180], [85, 180]],
        maxBoundsViscosity: 0.75,
        preferCanvas: true
      });

      // Prevent native HTML5 image drag from hijacking map panning in WebView2
      addDomListener(container, 'dragstart', (e) => {
        if (e && typeof e.preventDefault === 'function') {
          e.preventDefault();
        }
      });

      mountTileLayer();

      markerLayerGroup = L.layerGroup().addTo(mapInstance);
      routeLayerGroup = L.layerGroup().addTo(mapInstance);

      mapInstance.on('dragstart', () => {
        if (isTourPlaying) {
          stopTour();
        }
        if (focusPopupTimer) {
          clearTimeout(focusPopupTimer);
          focusPopupTimer = null;
        }
      });

      mapInstance.on('moveend zoomend', () => {
        scheduleViewportUpdate();
      });

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          clearTimeout(resizeDebounceTimer);
          resizeDebounceTimer = setTimeout(() => {
            if (mapInstance && container.clientWidth > 0 && container.clientHeight > 0) {
              mapInstance.invalidateSize();
              if (fallbackRouteLayer) {
                fallbackRouteLayer.update();
              }
            }
          }, 80);
        });
        resizeObserver.observe(container);
      }

      bindHudControls();
      isInitialized = true;
    } else if (mapInstance && domListeners.length === 0) {
      bindHudControls();
    }

    return mapInstance;
  }

  // Initialize Supercluster spatial index
  function initSupercluster() {
    if (typeof Supercluster !== 'undefined') {
      superclusterInstance = new Supercluster({
        radius: 45,
        maxZoom: 16,
        minZoom: 0,
        extent: 512,
        nodeSize: 64,
        map: clusterMap,
        reduce: clusterReduce
      });
    }
  }

  function clearMarkerCache() {
    if (markerLayerGroup) {
      for (const entry of markerCache.values()) {
        if (typeof markerLayerGroup.removeLayer === 'function') {
          markerLayerGroup.removeLayer(entry.marker);
        }
      }
    }
    markerCache.clear();
  }

  function rebuildSpatialIndexFromFiltered() {
    filteredPhotos = filterPhotos(geotaggedPhotos, activeFilter);
    currentGeoPoints = [];
    currentBounds = [];

    for (let i = 0; i < filteredPhotos.length; i++) {
      const photo = filteredPhotos[i];
      const point = photoToGeoJsonPoint(photo);
      if (point) {
        currentGeoPoints.push(point);
        currentBounds.push([photo.gps_location[0], photo.gps_location[1]]);
      }
    }

    clusterMetaCache.clear();
    clearMarkerCache();

    if (superclusterInstance) {
      superclusterInstance.load(currentGeoPoints);
    }

    updateEmptyState();

    if (isRouteVisible) {
      renderRoute();
    }
  }

  function updateEmptyState() {
    const emptyEl = getEl('map-empty-state');
    const subtitleEl = getEl('map-empty-subtitle');
    if (!emptyEl) return;

    const isEmpty = filteredPhotos.length === 0;
    emptyEl.classList.toggle('hidden', !isEmpty);

    if (subtitleEl && isEmpty) {
      subtitleEl.textContent = geotaggedPhotos.length === 0
        ? 'В текущей папке нет фотографий с GPS-координатами'
        : 'Нет фотографий с GPS, подходящих под выбранный фильтр';
    }
  }

  function updateHudStats(visibleCount, clusterCount, dateRangeText) {
    const setText = (id, value) => {
      const el = getEl(id);
      if (el) el.textContent = String(value);
    };

    setText('map-stat-total', `Всего: ${filteredPhotos.length}`);
    setText('map-stat-visible', `В кадре: ${visibleCount}`);
    setText('map-stat-clusters', `Кластеры: ${clusterCount}`);
    setText('map-stat-dates', dateRangeText || '—');
    updateOfflineBadge();
  }

  function applyMapBoundsOnce() {
    if (!mapInstance) return;
    mapInstance.invalidateSize();
    if (currentBounds.length > 0) {
      mapInstance.fitBounds(currentBounds, { padding: [40, 40] });
      hasFittedInitialBounds = true;
    } else {
      hasFittedInitialBounds = false;
      updateClusters();
    }
  }

  // Load photos, process EXIF GPS coords, and render map
  function render(photos) {
    initMapContainer();
    if (!mapInstance) return;

    if (!superclusterInstance) {
      initSupercluster();
    }

    const photoList = Array.isArray(photos)
      ? photos
      : (typeof Gallery !== 'undefined' && typeof Gallery.getFilteredImages === 'function' ? Gallery.getFilteredImages() : []);

    const nextSig = computePhotosSignature(photoList);
    if (nextSig === lastPhotosSignature && superclusterInstance) {
      const container = getEl('map-container');
      if (container && container.clientWidth > 0 && container.clientHeight > 0) {
        mapInstance.invalidateSize();
      }
      if (!hasFittedInitialBounds && currentBounds.length > 0) {
        applyMapBoundsOnce();
      } else {
        scheduleViewportUpdate();
      }
      return;
    }

    lastPhotosSignature = nextSig;
    stopTour();

    photoByPath = new Map();
    geotaggedPhotos = [];

    for (let i = 0; i < photoList.length; i++) {
      const photo = photoList[i];
      if (!photo) continue;
      if (photo.path) {
        photoByPath.set(photo.path, photo);
      }
      if (Array.isArray(photo.gps_location) && photo.gps_location.length >= 2) {
        const [lat, lon] = photo.gps_location;
        if (isValidCoordinate(lat, lon)) {
          geotaggedPhotos.push(photo);
        }
      }
    }

    rebuildSpatialIndexFromFiltered();

    cancelScheduledRaf(initFitRafId);
    initFitRafId = null;

    const container = getEl('map-container');
    if (container && container.clientWidth > 0 && container.clientHeight > 0) {
      if (!hasFittedInitialBounds || currentBounds.length === 0) {
        applyMapBoundsOnce();
      } else {
        scheduleViewportUpdate();
      }
    } else if (!hasFittedInitialBounds || currentBounds.length === 0) {
      initFitRafId = scheduleRaf(() => {
        initFitRafId = null;
        applyMapBoundsOnce();
      });
    } else {
      scheduleViewportUpdate();
    }
  }

  function copyGpsToClipboard(lat, lon) {
    const text = `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text)
          .then(() => notifyToast(`Координаты скопированы: ${text}`, 'success'))
          .catch(() => fallbackCopyText(text));
        return;
      }
    } catch (_err) {
      // Fallback below
    }
    fallbackCopyText(text);
  }

  function fallbackCopyText(text) {
    try {
      if (typeof document !== 'undefined') {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
        notifyToast(`Координаты скопированы: ${text}`, 'success');
      }
    } catch (_err) {
      notifyToast('Не удалось скопировать координаты', 'warning');
    }
  }

  function resolvePhotoMediaUrls(photo) {
    const thumbUrl = photo && photo.thumbnail ? safeAssetUrl(photo.thumbnail) : '';
    const canZeroCopy = Boolean(photo && photo.path && !photo.is_raw && !photo.is_video);
    const zeroCopyUrl = canZeroCopy ? safeAssetUrl(photo.path) : '';
    return { thumbUrl, zeroCopyUrl };
  }

  function pumpMapThumbQueue() {
    while (activeThumbFetches < MAX_CONCURRENT_THUMBS && thumbQueue.length > 0) {
      const task = thumbQueue.shift();
      activeThumbFetches++;
      Promise.resolve(API.getThumbnail(task.photo.path))
        .then((res) => {
          if (res) {
            const resolvedUrl = safeAssetUrl(res);
            if (resolvedUrl) {
              task.photo.thumbnail = res;
              task.callbacks.forEach(cb => cb(resolvedUrl));
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          activeThumbFetches--;
          inFlightThumbs.delete(task.photo.path);
          pumpMapThumbQueue();
        });
    }
  }

  function requestAsyncThumbnail(photo, onResolved) {
    if (!photo || !photo.path || typeof API === 'undefined' || typeof API.getThumbnail !== 'function') return;
    if (inFlightThumbs.has(photo.path)) {
      const existing = inFlightThumbs.get(photo.path);
      if (onResolved) existing.callbacks.push(onResolved);
      return;
    }
    const entry = {
      photo,
      callbacks: onResolved ? [onResolved] : []
    };
    inFlightThumbs.set(photo.path, entry);
    thumbQueue.push(entry);
    pumpMapThumbQueue();
  }

  function applyImgWithResilientThumb(imgEl, photo, thumbUrlArg, zeroCopyUrlArg) {
    const urls = resolvePhotoMediaUrls(photo);
    const thumbUrl = thumbUrlArg !== undefined ? thumbUrlArg : urls.thumbUrl;
    const rawOrVideo = Boolean(photo && (photo.is_raw || photo.is_video));
    const zeroCopyUrl = rawOrVideo ? '' : (zeroCopyUrlArg !== undefined ? zeroCopyUrlArg : urls.zeroCopyUrl);

    imgEl.src = thumbUrl || zeroCopyUrl || '';
    attachFallbackImgHandler(imgEl, thumbUrl, zeroCopyUrl);

    if (!thumbUrl && !zeroCopyUrl && photo) {
      requestAsyncThumbnail(photo, (resolvedUrl) => {
        if (imgEl && !imgEl.getAttribute('src')) {
          imgEl.src = resolvedUrl;
        }
      });
    }
  }

  function attachFallbackImgHandler(imgEl, thumbUrl, zeroCopyUrl) {
    if (!thumbUrl || !zeroCopyUrl || thumbUrl === zeroCopyUrl) return;
    let didFallback = false;
    imgEl.addEventListener('error', () => {
      if (!didFallback) {
        didFallback = true;
        imgEl.src = zeroCopyUrl;
      }
    });
  }

  function createPopupElement(photo, thumbUrl, zeroCopyUrl, lat, lon) {
    const card = document.createElement('div');
    card.className = 'map-popup-card';

    const img = document.createElement('img');
    img.className = 'map-popup-thumb';
    img.alt = photo.filename || '';
    img.loading = 'lazy';
    img.decoding = 'async';
    applyImgWithResilientThumb(img, photo, thumbUrl, zeroCopyUrl);
    img.addEventListener('click', () => {
      openPhotoView(photo.path);
    });
    card.appendChild(img);

    const title = document.createElement('div');
    title.className = 'map-popup-title';
    title.textContent = photo.filename || 'Photo';
    card.appendChild(title);

    const rating = Number(photo.rating) || 0;
    if (rating > 0 || photo.flag_status || photo.color_label) {
      const ratingRow = document.createElement('div');
      ratingRow.className = 'map-popup-rating';

      if (rating > 0) {
        const stars = document.createElement('span');
        stars.textContent = `${'★'.repeat(Math.min(5, rating))}${'☆'.repeat(Math.max(0, 5 - rating))}`;
        ratingRow.appendChild(stars);
      }
      if (photo.flag_status === 'picked' || photo.flag_status === 'rejected') {
        const flagChip = document.createElement('span');
        flagChip.className = 'map-popup-chip map-popup-badge';
        flagChip.textContent = photo.flag_status === 'picked' ? '✓ Отобрано' : '✕ Отклонено';
        ratingRow.appendChild(flagChip);
      }
      if (photo.color_label) {
        const colorChip = document.createElement('span');
        colorChip.className = 'map-popup-chip map-popup-badge';
        colorChip.textContent = String(photo.color_label);
        ratingRow.appendChild(colorChip);
      }

      card.appendChild(ratingRow);
    }

    const metaParts = [];
    const formattedDate = formatShortDate(photo.date_taken);
    if (formattedDate) metaParts.push(formattedDate);
    if (photo.camera_model) metaParts.push(String(photo.camera_model));
    if (photo.width && photo.height) metaParts.push(`${photo.width}×${photo.height}`);
    if (typeof photo.sharpness === 'number' && photo.sharpness > 0) {
      metaParts.push(`Резкость ${photo.sharpness.toFixed(1)}`);
    }

    if (metaParts.length > 0) {
      const metaRow = document.createElement('div');
      metaRow.className = 'map-popup-meta';
      for (let i = 0; i < metaParts.length; i++) {
        const chip = document.createElement('span');
        chip.className = 'map-popup-chip';
        chip.textContent = metaParts[i];
        metaRow.appendChild(chip);
      }
      card.appendChild(metaRow);
    }

    if (Array.isArray(photo.tags) && photo.tags.length > 0) {
      const tagsRow = document.createElement('div');
      tagsRow.className = 'map-popup-tags';
      const maxTags = Math.min(3, photo.tags.length);
      for (let i = 0; i < maxTags; i++) {
        const tagEl = document.createElement('span');
        tagEl.className = 'map-popup-tag';
        tagEl.textContent = `#${photo.tags[i]}`;
        tagsRow.appendChild(tagEl);
      }
      card.appendChild(tagsRow);
    }

    const coords = document.createElement('div');
    coords.className = 'map-popup-coords';
    coords.textContent = `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
    card.appendChild(coords);

    const actions = document.createElement('div');
    actions.className = 'map-popup-actions';

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'map-popup-btn map-popup-btn--primary';
    openBtn.textContent = 'Открыть';
    openBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPhotoView(photo.path);
    });
    actions.appendChild(openBtn);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'map-popup-btn';
    copyBtn.textContent = 'Копировать GPS';
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyGpsToClipboard(lat, lon);
    });
    actions.appendChild(copyBtn);

    const zoomBtn = document.createElement('button');
    zoomBtn.type = 'button';
    zoomBtn.className = 'map-popup-btn';
    zoomBtn.textContent = 'Приблизить';
    zoomBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      flyToOrSetView(lat, lon, 17);
    });
    actions.appendChild(zoomBtn);

    card.appendChild(actions);

    return card;
  }

  function areLeavesColocated(leaves) {
    if (!Array.isArray(leaves) || leaves.length < 2) return false;
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLon = Infinity;
    let maxLon = -Infinity;

    for (let i = 0; i < leaves.length; i++) {
      const coords = leaves[i] && leaves[i].geometry && leaves[i].geometry.coordinates;
      if (!coords || coords.length < 2) continue;
      const [lon, lat] = coords;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
    }

    return (maxLat - minLat) < COLOCATED_EPSILON && (maxLon - minLon) < COLOCATED_EPSILON;
  }

  function openClusterDrawer(clusterId, totalCount) {
    const drawer = getEl('map-cluster-drawer');
    const titleEl = getEl('map-cluster-drawer-title');
    const gridEl = getEl('map-cluster-drawer-grid');
    if (!drawer || !gridEl || !superclusterInstance) return;

    const allLeaves = typeof superclusterInstance.getLeaves === 'function'
      ? superclusterInstance.getLeaves(clusterId, Infinity, 0)
      : [];

    if (!allLeaves || allLeaves.length === 0) return;

    let renderedCount = 0;

    const updateTitle = () => {
      if (!titleEl) return;
      const total = Math.max(totalCount || 0, allLeaves.length);
      const countLabel = total > renderedCount
        ? `${renderedCount} из ${total}`
        : `${allLeaves.length}`;
      titleEl.textContent = `Снимки в точке (${countLabel})`;
    };

    const appendPage = (startIdx, count) => {
      const existingMoreBtn = gridEl.querySelector ? gridEl.querySelector('.map-drawer-load-more') : null;
      if (existingMoreBtn && existingMoreBtn.parentNode) {
        existingMoreBtn.parentNode.removeChild(existingMoreBtn);
      }

      const endIdx = Math.min(allLeaves.length, startIdx + count);
      const fragment = document.createDocumentFragment();

      for (let i = startIdx; i < endIdx; i++) {
        const leafProps = allLeaves[i] && allLeaves[i].properties;
        if (!leafProps) continue;
        const photo = photoByPath.get(leafProps.path) || leafProps;

        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'map-drawer-card';
        card.dataset.path = photo.path || '';

        const img = document.createElement('img');
        img.className = 'map-drawer-thumb';
        img.alt = photo.filename || '';
        img.loading = 'lazy';
        img.decoding = 'async';
        applyImgWithResilientThumb(img, photo);
        card.appendChild(img);

        const meta = document.createElement('div');
        meta.className = 'map-drawer-meta';
        const dateStr = formatShortDate(photo.date_taken);
        const stars = (Number(photo.rating) || 0) > 0 ? ` • ${photo.rating}★` : '';
        meta.textContent = `${photo.filename || 'Photo'}${dateStr ? ` • ${dateStr}` : ''}${stars}`;
        card.appendChild(meta);

        card.addEventListener('click', () => {
          if (typeof Sidebar !== 'undefined' && typeof Sidebar.showPreview === 'function') {
            Sidebar.showPreview(photo);
          }
          openPhotoView(photo.path);
        });

        fragment.appendChild(card);
      }

      renderedCount = endIdx;
      gridEl.appendChild(fragment);

      if (renderedCount < allLeaves.length) {
        const remaining = allLeaves.length - renderedCount;
        const moreBtn = document.createElement('button');
        moreBtn.type = 'button';
        moreBtn.className = 'map-drawer-load-more';
        moreBtn.textContent = `Показать ещё (${Math.min(DRAWER_PAGE_SIZE, remaining)} из ${remaining})`;
        moreBtn.addEventListener('click', () => {
          appendPage(renderedCount, DRAWER_PAGE_SIZE);
        });
        gridEl.appendChild(moreBtn);
      }

      updateTitle();
    };

    gridEl.textContent = '';
    appendPage(0, DRAWER_PAGE_SIZE);
    drawer.classList.remove('hidden');
  }

  function closeClusterDrawer() {
    const drawer = getEl('map-cluster-drawer');
    if (drawer) {
      drawer.classList.add('hidden');
    }
  }

  function createClusterMarker(feature, lat, lon, zoom, meta) {
    const count = feature.properties.point_count;
    const sizeClass = count < 10 ? 'wiphoto-cluster-small' : (count < 100 ? 'wiphoto-cluster-medium' : 'wiphoto-cluster-large');
    const diameter = Math.min(62, Math.max(36, 30 + Math.log2(count) * 4));

    const badge = document.createElement('div');
    badge.className = `wiphoto-cluster-marker ${sizeClass}`;
    badge.style.width = `${diameter}px`;
    badge.style.height = `${diameter}px`;

    const thumbBox = document.createElement('div');
    thumbBox.className = 'wiphoto-cluster-thumb';
    const rawThumb = meta.previewThumb || meta.previewPath;
    const thumbUrl = rawThumb ? safeAssetUrl(rawThumb) : '';
    if (thumbUrl) {
      thumbBox.style.backgroundImage = `url("${thumbUrl.replace(/"/g, '%22')}")`;
    }
    badge.appendChild(thumbBox);

    const countSpan = document.createElement('span');
    countSpan.className = 'wiphoto-cluster-count';
    countSpan.textContent = String(feature.properties.point_count_abbreviated || count);
    badge.appendChild(countSpan);

    const dateRange = formatDateRange(meta.minDate, meta.maxDate);
    const tooltipParts = [`${count} фото`];
    if (dateRange && dateRange !== '—') tooltipParts.push(dateRange);
    if (meta.pickedCount > 0) tooltipParts.push(`✓ ${meta.pickedCount}`);
    const tooltipText = tooltipParts.join(' • ');

    const clusterIcon = L.divIcon({
      html: badge,
      className: 'wiphoto-cluster-icon',
      iconSize: [diameter, diameter],
      iconAnchor: [diameter / 2, diameter / 2]
    });

    const clusterMarker = L.marker([lat, lon], { icon: clusterIcon });
    if (typeof clusterMarker.bindTooltip === 'function') {
      clusterMarker.bindTooltip(tooltipText, { direction: 'top' });
    }

    clusterMarker.on('click', () => {
      if (!superclusterInstance || !mapInstance) return;
      const clusterId = feature.properties.cluster_id;
      const maxClusterZoom = (superclusterInstance.options && superclusterInstance.options.maxZoom) || 16;
      const expansionZoom = superclusterInstance.getClusterExpansionZoom(clusterId);
      const leaves = typeof superclusterInstance.getLeaves === 'function'
        ? superclusterInstance.getLeaves(clusterId, 50, 0)
        : [];

      const shouldOpenDrawer = leaves.length > 0 && (
        zoom >= maxClusterZoom ||
        expansionZoom <= zoom ||
        areLeavesColocated(leaves)
      );

      if (shouldOpenDrawer) {
        openClusterDrawer(clusterId, count);
      } else {
        closeClusterDrawer();
        flyToOrSetView(lat, lon, Math.min(18, expansionZoom));
      }
    });

    return clusterMarker;
  }

  function attachLazyPopup(photoMarker, photoPath, lat, lon) {
    const ensurePopupBound = () => {
      if (photoMarker._wiphotoPopupBuilt) return;
      const fullPhoto = photoByPath.get(photoPath) || { path: photoPath, gps_location: [lat, lon] };
      const { thumbUrl, zeroCopyUrl } = resolvePhotoMediaUrls(fullPhoto);
      const popupEl = createPopupElement(fullPhoto, thumbUrl, zeroCopyUrl, lat, lon);
      if (typeof photoMarker.bindPopup === 'function') {
        photoMarker.bindPopup(popupEl, { className: 'wiphoto-map-popup' });
        photoMarker._wiphotoPopupBuilt = true;
      }
    };

    if (typeof photoMarker.openPopup === 'function') {
      const origOpenPopup = photoMarker.openPopup;
      photoMarker.openPopup = function (...args) {
        ensurePopupBound();
        return origOpenPopup.apply(this, args);
      };
    }

    photoMarker.on('click', () => {
      const fullPhoto = photoByPath.get(photoPath) || { path: photoPath, gps_location: [lat, lon] };
      const wasBuilt = Boolean(photoMarker._wiphotoPopupBuilt);
      ensurePopupBound();
      if (!wasBuilt && typeof photoMarker.openPopup === 'function') {
        photoMarker.openPopup();
      }

      highlightPhoto(photoPath);

      if (typeof Sidebar !== 'undefined' && typeof Sidebar.showPreview === 'function') {
        Sidebar.showPreview(fullPhoto);
      }
    });
  }

  function createPhotoMarker(photo, lat, lon) {
    const fullPhoto = photoByPath.get(photo.path) || photo;
    const { thumbUrl, zeroCopyUrl } = resolvePhotoMediaUrls(fullPhoto);
    const bgUrl = thumbUrl || zeroCopyUrl;

    const markerDot = document.createElement('div');
    markerDot.className = 'wiphoto-photo-marker';
    markerDot.dataset.path = fullPhoto.path || '';
    if (highlightedPath && highlightedPath === fullPhoto.path) {
      markerDot.classList.add('wiphoto-marker-highlight');
    }

    if (bgUrl) {
      markerDot.style.backgroundImage = `url("${bgUrl.replace(/"/g, '%22')}")`;
    } else {
      markerDot.style.background = '#6366f1';
    }

    const rating = Number(fullPhoto.rating) || 0;
    if (rating > 0) {
      const ratingBadge = document.createElement('span');
      ratingBadge.className = 'wiphoto-marker-rating';
      ratingBadge.textContent = `${rating}★`;
      markerDot.appendChild(ratingBadge);
    }

    const photoIcon = L.divIcon({
      html: markerDot,
      className: 'wiphoto-photo-icon',
      iconSize: [36, 36],
      iconAnchor: [18, 18]
    });

    const photoMarker = L.marker([lat, lon], { icon: photoIcon });
    attachLazyPopup(photoMarker, fullPhoto.path, lat, lon);
    return photoMarker;
  }

  function syncMarkerHighlightElement(marker, isHighlighted) {
    if (!marker) return;
    const iconEl = marker._icon || (typeof marker.getElement === 'function' ? marker.getElement() : null);
    if (!iconEl) return;
    const dot = iconEl.classList && iconEl.classList.contains('wiphoto-photo-marker')
      ? iconEl
      : (typeof iconEl.querySelector === 'function' ? iconEl.querySelector('.wiphoto-photo-marker') : null);
    if (dot && dot.classList) {
      dot.classList.toggle('wiphoto-marker-highlight', isHighlighted);
    }
    if (iconEl.style) {
      iconEl.style.zIndex = isHighlighted ? '1000' : '';
    }
    if (typeof marker.setZIndexOffset === 'function') {
      marker.setZIndexOffset(isHighlighted ? 1000 : 0);
    }
  }

  function highlightPhoto(path) {
    highlightedPath = path || null;

    for (const entry of markerCache.values()) {
      if (entry.type === 'photo') {
        syncMarkerHighlightElement(entry.marker, Boolean(highlightedPath && entry.path === highlightedPath));
      }
    }

    const stripList = getEl('map-filmstrip-list');
    if (stripList && typeof stripList.querySelectorAll === 'function') {
      stripList.querySelectorAll('.map-filmstrip-item').forEach(item => {
        item.classList.toggle('active', Boolean(highlightedPath && item.dataset.path === highlightedPath));
      });
    }
  }

  function updateFilmstrip(bounds) {
    const stripList = getEl('map-filmstrip-list');
    const stripCount = getEl('map-filmstrip-count');
    if (!stripList && !stripCount) return;

    const { totalInBounds, items } = getViewportPhotos(filteredPhotos, bounds, FILMSTRIP_LIMIT);

    if (stripCount) {
      stripCount.textContent = totalInBounds > items.length
        ? `${items.length} из ${totalInBounds}`
        : `${totalInBounds}`;
    }

    if (!stripList) return;

    const nextSig = items.map(p => `${p.path}:${p.thumbnail || ''}`).join('|');
    if (nextSig === lastFilmstripSignature) {
      return;
    }
    lastFilmstripSignature = nextSig;
    stripList.textContent = '';

    const fragment = document.createDocumentFragment();
    for (let i = 0; i < items.length; i++) {
      const photo = items[i];

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'map-filmstrip-item';
      if (highlightedPath && highlightedPath === photo.path) {
        btn.classList.add('active');
      }
      btn.dataset.path = photo.path || '';
      btn.title = photo.filename || '';

      const img = document.createElement('img');
      img.className = 'map-filmstrip-thumb';
      img.alt = photo.filename || '';
      img.loading = 'lazy';
      img.decoding = 'async';
      applyImgWithResilientThumb(img, photo);
      btn.appendChild(img);

      btn.addEventListener('mouseenter', () => {
        highlightPhoto(photo.path);
      });
      btn.addEventListener('mouseleave', () => {
        if (highlightedPath === photo.path) {
          highlightPhoto(null);
        }
      });
      btn.addEventListener('click', () => {
        focusPhotoOnMap(photo);
      });

      fragment.appendChild(btn);
    }

    stripList.appendChild(fragment);
  }

  function focusPhotoOnMap(photo) {
    if (!photo || !Array.isArray(photo.gps_location) || photo.gps_location.length < 2) return;
    const [lat, lon] = photo.gps_location;
    if (!isValidCoordinate(lat, lon)) return;

    highlightPhoto(photo.path);
    const targetZoom = Math.max(15, (mapInstance && typeof mapInstance.getZoom === 'function' ? mapInstance.getZoom() : 15) || 15);
    flyToOrSetView(lat, lon, targetZoom);

    if (typeof Sidebar !== 'undefined' && typeof Sidebar.showPreview === 'function') {
      Sidebar.showPreview(photo);
    }

    clearTimeout(focusPopupTimer);
    focusPopupTimer = setTimeout(() => {
      focusPopupTimer = null;
      for (const entry of markerCache.values()) {
        if (entry.type === 'photo' && entry.path === photo.path) {
          if (typeof entry.marker.openPopup === 'function') {
            entry.marker.openPopup();
          } else if (typeof entry.marker.fire === 'function') {
            entry.marker.fire('click');
          }
          break;
        }
      }
    }, 50);
  }

  // Update visible clusters and markers using keyed diffing (no full clearLayers rebuild)
  function updateClusters() {
    if (!mapInstance || !markerLayerGroup) return;

    if (!superclusterInstance || currentGeoPoints.length === 0) {
      clearMarkerCache();
      updateHudStats(0, 0, '—');
      updateFilmstrip(null);
      return;
    }

    const bounds = mapInstance.getBounds();
    const bbox = [
      bounds.getSouthWest().lng,
      bounds.getSouthWest().lat,
      bounds.getNorthEast().lng,
      bounds.getNorthEast().lat
    ];
    const zoom = Math.floor(mapInstance.getZoom());

    const clusters = superclusterInstance.getClusters(bbox, zoom);
    const nextKeys = new Set();

    let visibleCount = 0;
    let clusterCount = 0;
    let minVisibleDate = null;
    let maxVisibleDate = null;

    const mergeDate = (minD, maxD) => {
      if (minD !== null && minD !== undefined) {
        if (minVisibleDate === null || minD < minVisibleDate) minVisibleDate = minD;
      }
      if (maxD !== null && maxD !== undefined) {
        if (maxVisibleDate === null || maxD > maxVisibleDate) maxVisibleDate = maxD;
      }
    };

    for (let i = 0; i < clusters.length; i++) {
      const feature = clusters[i];
      const [lon, lat] = feature.geometry.coordinates;

      if (feature.properties.cluster) {
        const count = feature.properties.point_count;
        const meta = getClusterMetadata(feature);
        const key = `c:${zoom}:${feature.properties.cluster_id}:${count}:${meta.previewPath || ''}`;

        clusterCount++;
        visibleCount += count;
        mergeDate(meta.minDate, meta.maxDate);
        nextKeys.add(key);

        if (!markerCache.has(key)) {
          const clusterMarker = createClusterMarker(feature, lat, lon, zoom, meta);
          markerLayerGroup.addLayer(clusterMarker);
          markerCache.set(key, { marker: clusterMarker, type: 'cluster', feature });
        }
      } else {
        const propPhoto = feature.properties;
        const fullPhoto = photoByPath.get(propPhoto.path) || propPhoto;
        const key = `p:${propPhoto.path}:${fullPhoto.rating || 0}:${fullPhoto.flag_status || ''}:${fullPhoto.thumbnail || ''}`;

        visibleCount += 1;
        mergeDate(propPhoto.date_ts, propPhoto.date_ts);
        nextKeys.add(key);

        if (markerCache.has(key)) {
          const existing = markerCache.get(key);
          syncMarkerHighlightElement(existing.marker, Boolean(highlightedPath && highlightedPath === propPhoto.path));
        } else {
          const photoMarker = createPhotoMarker(fullPhoto, lat, lon);
          markerLayerGroup.addLayer(photoMarker);
          markerCache.set(key, { marker: photoMarker, type: 'photo', path: propPhoto.path, feature });
        }
      }
    }

    for (const [key, entry] of markerCache.entries()) {
      if (!nextKeys.has(key)) {
        if (typeof markerLayerGroup.removeLayer === 'function') {
          markerLayerGroup.removeLayer(entry.marker);
        }
        markerCache.delete(key);
      }
    }

    updateHudStats(visibleCount, clusterCount, formatDateRange(minVisibleDate, maxVisibleDate));
    updateFilmstrip(bounds);
  }

  function createFallbackRouteOverlay(latLngs) {
    let svgEl = null;
    let pathEl = null;
    let boundMap = null;

    const update = () => {
      if (!boundMap || !svgEl || !pathEl) return;
      const parts = [];
      for (let i = 0; i < latLngs.length; i++) {
        const pt = boundMap.latLngToContainerPoint(latLngs[i]);
        parts.push(`${i === 0 ? 'M' : 'L'}${Math.round(pt.x)},${Math.round(pt.y)}`);
      }
      pathEl.setAttribute('d', parts.join(' '));
    };

    const layer = {
      onAdd(map) {
        boundMap = map;
        if (!map._panes || !map._panes.overlayPane || typeof document === 'undefined') return;
        svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svgEl.setAttribute('class', 'wiphoto-route-svg');
        svgEl.style.position = 'absolute';
        svgEl.style.inset = '0';
        svgEl.style.width = '100%';
        svgEl.style.height = '100%';
        svgEl.style.pointerEvents = 'none';
        svgEl.style.overflow = 'visible';

        pathEl = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        pathEl.setAttribute('class', 'wiphoto-route-line');
        pathEl.setAttribute('fill', 'none');
        svgEl.appendChild(pathEl);

        map._panes.overlayPane.appendChild(svgEl);
        map.on('move moveend zoomend viewreset resize', update);
        update();
      },
      onRemove(map) {
        if (map && typeof map.off === 'function') {
          map.off('move moveend zoomend viewreset resize', update);
        }
        if (svgEl && svgEl.parentNode) {
          svgEl.parentNode.removeChild(svgEl);
        }
        svgEl = null;
        pathEl = null;
        boundMap = null;
      },
      update
    };

    return layer;
  }

  function clearRoute() {
    if (fallbackRouteLayer && mapInstance && typeof mapInstance.removeLayer === 'function') {
      mapInstance.removeLayer(fallbackRouteLayer);
    }
    fallbackRouteLayer = null;

    if (routeLayerGroup && typeof routeLayerGroup.clearLayers === 'function') {
      routeLayerGroup.clearLayers();
    }
  }

  function renderRoute() {
    clearRoute();
    if (!mapInstance || !routeLayerGroup) return false;

    const stops = getChronologicalRoutePhotos(filteredPhotos);
    tourStops = stops;
    if (stops.length < 2) {
      return false;
    }

    const latLngs = stops.map(s => [s.lat, s.lon]);

    if (typeof L !== 'undefined' && typeof L.polyline === 'function') {
      const polyline = L.polyline(latLngs, {
        className: 'wiphoto-route-line',
        weight: 3,
        opacity: 0.85
      });
      routeLayerGroup.addLayer(polyline);
    } else {
      fallbackRouteLayer = createFallbackRouteOverlay(latLngs);
      if (typeof mapInstance.addLayer === 'function') {
        mapInstance.addLayer(fallbackRouteLayer);
      }
    }

    if (typeof L !== 'undefined' && typeof L.divIcon === 'function' && typeof L.marker === 'function') {
      const startStop = stops[0];
      const endStop = stops[stops.length - 1];

      const makeEndpoint = (stop, isStart) => {
        const el = document.createElement('div');
        el.className = `wiphoto-route-endpoint ${isStart ? 'is-start' : 'is-end'}`;
        el.textContent = isStart ? 'S' : 'F';
        el.title = `${isStart ? 'Старт' : 'Финиш'}: ${stop.photo.filename || ''} (${formatShortDate(stop.timestamp)})`;
        const icon = L.divIcon({
          html: el,
          className: 'wiphoto-route-endpoint-icon',
          iconSize: [24, 24],
          iconAnchor: [12, 12]
        });
        return L.marker([stop.lat, stop.lon], { icon });
      };

      routeLayerGroup.addLayer(makeEndpoint(startStop, true));
      routeLayerGroup.addLayer(makeEndpoint(endStop, false));
    }

    return true;
  }

  function toggleRoute() {
    if (isRouteVisible) {
      isRouteVisible = false;
      clearRoute();
      stopTour();
      syncRouteAndTourButtons();
      return false;
    }

    const stops = getChronologicalRoutePhotos(filteredPhotos);
    if (stops.length < 2) {
      notifyToast('Для маршрута нужно минимум 2 фото с GPS и датой', 'info');
      isRouteVisible = false;
      syncRouteAndTourButtons();
      return false;
    }

    isRouteVisible = true;
    renderRoute();
    syncRouteAndTourButtons();
    return true;
  }

  function stopTour() {
    clearTimeout(tourTimer);
    tourTimer = null;
    if (isTourPlaying) {
      isTourPlaying = false;
      syncRouteAndTourButtons();
    }
  }

  function stepTour() {
    if (!isTourPlaying || !mapInstance || tourIndex >= tourStops.length) {
      if (isTourPlaying && tourIndex >= tourStops.length) {
        stopTour();
        notifyToast('Тур по маршруту завершён', 'info');
      }
      return;
    }

    const stop = tourStops[tourIndex];
    tourIndex++;

    flyToOrSetView(stop.lat, stop.lon, 15);
    highlightPhoto(stop.photo.path);
    if (typeof Sidebar !== 'undefined' && typeof Sidebar.showPreview === 'function') {
      Sidebar.showPreview(stop.photo);
    }

    tourTimer = setTimeout(stepTour, TOUR_STEP_MS);
  }

  function startTour() {
    const stops = getChronologicalRoutePhotos(filteredPhotos);
    if (stops.length < 2) {
      notifyToast('Для тура нужно минимум 2 фото с GPS и датой', 'info');
      return false;
    }

    tourStops = stops;
    if (!isRouteVisible) {
      isRouteVisible = true;
      renderRoute();
    }

    clearTimeout(tourTimer);
    tourIndex = 0;
    isTourPlaying = true;
    syncRouteAndTourButtons();
    stepTour();
    return true;
  }

  function toggleTour() {
    if (isTourPlaying) {
      stopTour();
      return false;
    }
    return startTour();
  }

  function setFilter(filterName) {
    const nextFilter = VALID_FILTERS.has(filterName) ? filterName : 'all';
    if (nextFilter === activeFilter) return activeFilter;

    activeFilter = nextFilter;
    stopTour();
    syncFilterButtons();

    if (superclusterInstance) {
      rebuildSpatialIndexFromFiltered();
      applyMapBoundsOnce();
    }
    return activeFilter;
  }

  function setTheme(themeId) {
    if (!THEMES[themeId]) return currentTheme;
    currentTheme = themeId;
    saveTheme(themeId);
    if (mapInstance) {
      mountTileLayer();
    } else {
      applyThemeToDom();
    }
    return currentTheme;
  }

  function cycleTheme() {
    const idx = THEME_ORDER.indexOf(currentTheme);
    const nextTheme = THEME_ORDER[(idx + 1) % THEME_ORDER.length];
    return setTheme(nextTheme);
  }

  function toggleFilmstrip() {
    const strip = getEl('map-filmstrip');
    const btn = getEl('map-btn-strip-toggle');
    if (!strip) return false;

    const collapsed = strip.classList.toggle('collapsed');
    if (btn) {
      btn.classList.toggle('active', collapsed);
    }
    if (mapInstance && typeof mapInstance.invalidateSize === 'function') {
      scheduleRaf(() => {
        if (mapInstance) mapInstance.invalidateSize();
      });
    }
    return collapsed;
  }

  function fitAll() {
    stopTour();
    closeClusterDrawer();
    applyMapBoundsOnce();
  }

  // Open photo in full viewer when clicking popup thumbnail (O(1) lookup)
  function openPhotoView(path) {
    if (!path || typeof Viewer === 'undefined' || typeof Viewer.open !== 'function') return;
    let img = photoByPath.get(path);
    if (!img && typeof Gallery !== 'undefined' && typeof Gallery.getFilteredImages === 'function') {
      img = Gallery.getFilteredImages().find(i => i.path === path);
    }
    if (img) {
      Viewer.open(img);
    }
  }

  function getStats() {
    const datesEl = getEl('map-stat-dates');
    return {
      total: filteredPhotos.length,
      geotaggedTotal: geotaggedPhotos.length,
      clustersCached: markerCache.size,
      dateRange: datesEl ? datesEl.textContent : '—',
      offline: isOfflineTiles,
      tileErrors: tileErrorCount,
      filter: activeFilter,
      theme: currentTheme,
      routeVisible: isRouteVisible,
      tourPlaying: isTourPlaying
    };
  }

  function destroy() {
    stopTour();
    cancelScheduledRaf(viewportRafId);
    viewportRafId = null;
    cancelScheduledRaf(initFitRafId);
    initFitRafId = null;
    clearTimeout(resizeDebounceTimer);
    resizeDebounceTimer = null;
    clearTimeout(focusPopupTimer);
    focusPopupTimer = null;

    if (resizeObserver && typeof resizeObserver.disconnect === 'function') {
      resizeObserver.disconnect();
    }
    resizeObserver = null;

    removeAllDomListeners();

    if (tileContainerCleanup) {
      tileContainerCleanup();
      tileContainerCleanup = null;
    }

    clearRoute();
    clearMarkerCache();
    clusterMetaCache.clear();

    if (markerLayerGroup && typeof markerLayerGroup.clearLayers === 'function') {
      markerLayerGroup.clearLayers();
    }
    markerLayerGroup = null;
    routeLayerGroup = null;

    if (mapInstance) {
      if (graticuleLayer && typeof mapInstance.removeLayer === 'function') {
        mapInstance.removeLayer(graticuleLayer);
      }
      if (typeof mapInstance.off === 'function') {
        mapInstance.off();
      }
      if (typeof mapInstance.remove === 'function') {
        mapInstance.remove();
      }
    }
    graticuleLayer = null;
    thumbQueue.length = 0;
    inFlightThumbs.clear();
    activeThumbFetches = 0;
    mapInstance = null;
    tileLayer = null;

    const container = getEl('map-container');
    if (container) {
      container.textContent = '';
      container.classList.remove('leaflet-container', 'leaflet-grab', 'leaflet-dragging', 'map-tiles-dark');
    }

    geotaggedPhotos = [];
    filteredPhotos = [];
    currentGeoPoints = [];
    currentBounds = [];
    photoByPath.clear();
    lastPhotosSignature = null;
    lastFilmstripSignature = '';
    highlightedPath = null;
    isRouteVisible = false;
    isOfflineTiles = false;
    tileErrorCount = 0;
    hasFittedInitialBounds = false;
    isInitialized = false;
  }

  return {
    init: initMapContainer,
    render,
    updateClusters,
    isValidCoordinate,
    photoToGeoJsonPoint,
    openPhotoView,
    destroy,
    setFilter,
    getFilter: () => activeFilter,
    filterPhotos,
    setTheme,
    cycleTheme,
    getTheme: () => currentTheme,
    toggleRoute,
    renderRoute,
    clearRoute,
    getChronologicalRoutePhotos,
    toggleTour,
    startTour,
    stopTour,
    getViewportPhotos,
    highlightPhoto,
    toggleFilmstrip,
    fitAll,
    openClusterDrawer,
    closeClusterDrawer,
    createPopupElement,
    clusterMap,
    clusterReduce,
    getClusterMetadata,
    getStats,
    get isInitialized() { return isInitialized; }
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = WiPhotoMap;
}
