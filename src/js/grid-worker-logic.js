// Shared pure functions for grid worker and tests
function calcLayout({ containerWidth, thumbSize, gap, itemCount }) {
  const columns = Math.max(1, Math.floor((containerWidth + gap) / (thumbSize + gap)));
  const rowHeight = thumbSize + gap;
  const totalRows = Math.ceil(itemCount / columns);
  return { columns, rowHeight, totalRows };
}

function calcVisible({ scrollTop, viewportHeight, rowHeight, totalRows, bufferRows, columns, itemCount }) {
  if (itemCount === 0) {
    return { startIdx: 0, endIdx: 0, startRow: -1, endRow: -1 };
  }
  const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - bufferRows);
  const endRow = Math.min(
    totalRows - 1,
    Math.ceil((scrollTop + viewportHeight) / rowHeight) + bufferRows
  );
  
  const startIdx = startRow * columns;
  const endIdx = Math.min((endRow + 1) * columns, itemCount);

  return { startIdx, endIdx, startRow, endRow };
}

function getSortFieldValue(item, sortBy) {
  if (!item) return undefined;
  switch (sortBy) {
    case 'name':
      return item.filename !== undefined ? item.filename : item.name;
    case 'date':
      return item.date_taken !== undefined ? item.date_taken : item.date;
    case 'size':
      return item.file_size !== undefined ? item.file_size : item.size;
    case 'camera':
      return item.camera_model !== undefined ? item.camera_model : item.camera;
    case 'rating':
      return item.rating ?? 0;
    default:
      return item[sortBy];
  }
}

function sortItems({ items, sortBy, sortDir }) {
  // sortBy can be 'name', 'date', 'size', 'camera', 'rating'
  // sortDir can be 1 (asc) or -1 (desc)
  if (!Array.isArray(items)) return [];
  const dir = sortDir === -1 ? -1 : 1;
  const sorted = [...items].sort((a, b) => {
    const valA = getSortFieldValue(a, sortBy);
    const valB = getSortFieldValue(b, sortBy);
    const aMissing = valA === null || valA === undefined || valA === '';
    const bMissing = valB === null || valB === undefined || valB === '';
    if (aMissing && bMissing) return 0;
    if (aMissing) return 1;
    if (bMissing) return -1;

    if (typeof valA === 'string' && typeof valB === 'string') {
      return valA.localeCompare(valB) * dir;
    }

    if (valA < valB) return -1 * dir;
    if (valA > valB) return 1 * dir;
    return 0;
  });
  return sorted;
}

function normalizePathSlashes(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function getDirPath(p) {
  const norm = normalizePathSlashes(p);
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx) : '';
}

function isSameOrSubdir(childDir, parentDir) {
  const normChild = normalizePathSlashes(childDir);
  const normParent = normalizePathSlashes(parentDir);
  const isWin = /^[a-z]:/i.test(normChild) || /^[a-z]:/i.test(normParent)
    || String(childDir).includes('\\') || String(parentDir).includes('\\');
  const a = isWin ? normChild.toLowerCase() : normChild;
  const b = isWin ? normParent.toLowerCase() : normParent;
  if (!b) return a === '' || a.startsWith('/');
  return a === b || a.startsWith(`${b}/`);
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

function hasDevelopEdits(img) {
  if (!img) return false;
  if (img.has_edits) return true;
  const ds = img.develop_settings;
  if (!ds || typeof ds !== 'string') return false;
  const trimmed = ds.trim();
  return trimmed !== '' && trimmed !== '{}' && trimmed !== '[]' && trimmed !== 'null';
}

function filterAndSortItems({ items, filters = {}, semanticScores = null, sortBy = 'name', sortDir = 1 }) {
  if (!Array.isArray(items)) return [];
  const scoreMap = semanticScores instanceof Map
    ? semanticScores
    : (Array.isArray(semanticScores) ? new Map(semanticScores) : null);

  const quickSet = filters.quickPaths instanceof Set
    ? filters.quickPaths
    : (Array.isArray(filters.quickPaths) ? new Set(filters.quickPaths) : null);

  const colorSet = filters.colorLabels instanceof Set
    ? filters.colorLabels
    : (Array.isArray(filters.colorLabels) && filters.colorLabels.length > 0 ? new Set(filters.colorLabels) : null);

  const searchLower = !scoreMap && !filters.aiSearchMode && filters.searchQuery
    ? String(filters.searchQuery).trim().toLowerCase()
    : '';

  const folderFilter = filters.folderFilter || '';
  const collection = filters.collection || 'all';
  const flag = filters.flag || 'all';
  const minRating = Number(filters.minRating) || 0;
  const mediaType = filters.mediaType || 'all';
  const camera = filters.camera || '';
  const lens = filters.lens || '';
  const iso = filters.iso || '';
  const tag = filters.tag || '';

  const filtered = [];
  for (let i = 0; i < items.length; i++) {
    const img = items[i];
    if (!img) continue;

    if (scoreMap !== null && !scoreMap.has(img.path)) continue;

    if (folderFilter && !isSameOrSubdir(getDirPath(img.path), folderFilter)) continue;

    if (collection === 'best' && !img.is_best_in_group) continue;
    if (collection === 'duplicates' && !img.group_id) continue;
    if (collection === 'faces' && !(img.faces_count > 0)) continue;
    if (collection === 'videos' && !img.is_video) continue;
    if (collection === 'raw' && !img.is_raw) continue;
    if (collection === 'gps' && !img.gps_location) continue;
    if (collection === 'rated' && !((Number(img.rating) || 0) > 0)) continue;
    if (collection === 'quick' && (!quickSet || !quickSet.has(img.path))) continue;

    if (flag === 'picked' && img.flag_status !== 'picked') continue;
    if (flag === 'rejected' && img.flag_status !== 'rejected') continue;
    if (flag === 'unflagged' && img.flag_status) continue;

    if (minRating > 0 && (Number(img.rating) || 0) < minRating) continue;

    if (colorSet && colorSet.size > 0 && !colorSet.has(img.color_label || '')) continue;

    if (mediaType === 'photo' && (img.is_raw || img.is_video)) continue;
    if (mediaType === 'raw' && !img.is_raw) continue;
    if (mediaType === 'video' && !img.is_video) continue;
    if (mediaType === 'edited' && !hasDevelopEdits(img)) continue;

    if (camera && (img.camera_model || '').trim() !== camera) continue;
    if (lens && (img.lens_model || '').trim() !== lens) continue;
    if (iso && !matchesIsoBucket(img.iso, iso)) continue;

    if (tag && (!Array.isArray(img.tags) || !img.tags.includes(tag))) continue;

    if (searchLower) {
      const fn = (img.filename || '').toLowerCase();
      const cam = (img.camera_model || '').toLowerCase();
      const lns = (img.lens_model || '').toLowerCase();
      const tagsMatch = Array.isArray(img.tags) && img.tags.some(t => String(t).toLowerCase().includes(searchLower));
      if (!fn.includes(searchLower) && !cam.includes(searchLower) && !lns.includes(searchLower) && !tagsMatch) {
        continue;
      }
    }

    filtered.push(img);
  }

  if (scoreMap !== null && sortBy === 'name') {
    const sign = sortDir === -1 ? -1 : 1;
    filtered.sort((a, b) => ((scoreMap.get(b.path) || 0) - (scoreMap.get(a.path) || 0)) * sign);
    return filtered;
  }

  return sortItems({ items: filtered, sortBy, sortDir });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { calcLayout, calcVisible, sortItems, filterAndSortItems, hasDevelopEdits, matchesIsoBucket };
}
if (typeof self !== 'undefined') {
  self.GridLogic = { calcLayout, calcVisible, sortItems, filterAndSortItems, hasDevelopEdits, matchesIsoBucket };
}
