// ═══ Develop Presets & Serialization Module ═══

const DevelopPresets = (() => {
  const PRESETS_STORAGE_KEY = 'wiphoto-user-presets';
  const DEVELOP_CACHE_PREFIX = 'wiphoto-develop-v1:';
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  const SLIDER_TOOLS = [
    'exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks',
    'temperature', 'tint', 'vibrance', 'saturation', 'clarity', 'dehaze',
    'sharpness', 'denoise', 'vignette', 'straighten',
  ];

  const GEOMETRY_TOOLS = ['rotate', 'flip_h', 'flip_v', 'straighten', 'crop'];

  const BUILTIN_PRESETS = [
    {
      id: 'portra_warm',
      name: 'Portra Warm',
      operations: [
        { tool: 'exposure', value: 12 },
        { tool: 'contrast', value: -8 },
        { tool: 'highlights', value: -18 },
        { tool: 'shadows', value: 22 },
        { tool: 'temperature', value: 18 },
        { tool: 'tint', value: 6 },
        { tool: 'vibrance', value: 14 },
        { tool: 'saturation', value: -6 },
        { tool: 'clarity', value: -10 },
        {
          tool: 'tone_curve',
          value: {
            rgb: [[0, 12], [64, 68], [192, 202], [255, 248]],
            r: [[0, 0], [255, 255]],
            g: [[0, 0], [255, 255]],
            b: [[0, 8], [255, 242]],
          },
        },
      ],
    },
    {
      id: 'cinema_teal_orange',
      name: 'Cinema Teal & Orange',
      operations: [
        { tool: 'contrast', value: 22 },
        { tool: 'highlights', value: -20 },
        { tool: 'shadows', value: 12 },
        { tool: 'clarity', value: 15 },
        { tool: 'saturation', value: -8 },
        { tool: 'vignette', value: -22 },
        {
          tool: 'color_grade',
          value: {
            shadows_h: 195,
            shadows_s: 36,
            midtones_h: 35,
            midtones_s: 12,
            highlights_h: 34,
            highlights_s: 28,
            balance: -10,
          },
        },
      ],
    },
    {
      id: 'matte_moody',
      name: 'Matte Moody',
      operations: [
        { tool: 'exposure', value: -20 },
        { tool: 'contrast', value: 15 },
        { tool: 'highlights', value: -25 },
        { tool: 'shadows', value: -15 },
        { tool: 'temperature', value: -10 },
        { tool: 'saturation', value: -18 },
        { tool: 'vignette', value: -30 },
        {
          tool: 'tone_curve',
          value: {
            rgb: [[0, 22], [55, 58], [190, 195], [255, 238]],
            r: [[0, 0], [255, 255]],
            g: [[0, 0], [255, 255]],
            b: [[0, 0], [255, 255]],
          },
        },
      ],
    },
    {
      id: 'crisp_bw',
      name: 'Crisp B&W',
      operations: [
        { tool: 'saturation', value: -100 },
        { tool: 'contrast', value: 28 },
        { tool: 'highlights', value: -12 },
        { tool: 'blacks', value: -14 },
        { tool: 'clarity', value: 26 },
        { tool: 'sharpness', value: 18 },
        {
          tool: 'tone_curve',
          value: {
            rgb: [[0, 0], [56, 44], [196, 212], [255, 255]],
            r: [[0, 0], [255, 255]],
            g: [[0, 0], [255, 255]],
            b: [[0, 0], [255, 255]],
          },
        },
      ],
    },
    {
      id: 'high_key',
      name: 'High-Key',
      operations: [
        { tool: 'exposure', value: 35 },
        { tool: 'contrast', value: -12 },
        { tool: 'shadows', value: 28 },
        { tool: 'whites', value: 20 },
        { tool: 'clarity', value: -12 },
        { tool: 'dehaze', value: -8 },
      ],
    },
    {
      id: 'landscape_punch',
      name: 'Landscape Punch',
      operations: [
        { tool: 'contrast', value: 16 },
        { tool: 'highlights', value: -24 },
        { tool: 'shadows', value: 20 },
        { tool: 'clarity', value: 22 },
        { tool: 'dehaze', value: 16 },
        { tool: 'vibrance', value: 26 },
        {
          tool: 'hsl',
          value: {
            h: [0, 0, 0, 8, 0, -6, 0, 0],
            s: [8, 12, 10, 18, 15, 22, 0, 0],
            l: [0, 0, 4, -4, -6, -12, 0, 0],
          },
        },
      ],
    },
  ];

  // Legacy preset ID aliases for backwards compatibility
  const LEGACY_ALIASES = {
    cinematic: 'cinema_teal_orange',
    bw: 'crisp_bw',
    vibrant: 'landscape_punch',
    moody: 'matte_moody',
    film: 'portra_warm',
    warm: 'portra_warm',
  };

  function getBuiltinPresets() {
    return BUILTIN_PRESETS.map(p => ({
      id: p.id,
      name: p.name,
      operations: cloneOperations(p.operations),
    }));
  }

  function findBuiltinPreset(idOrLegacy) {
    const resolved = LEGACY_ALIASES[idOrLegacy] || idOrLegacy;
    const found = BUILTIN_PRESETS.find(p => p.id === resolved);
    if (!found) return null;
    return {
      id: found.id,
      name: found.name,
      operations: cloneOperations(found.operations),
    };
  }

  function cloneOpValue(val) {
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(cloneOpValue);
    const copy = {};
    for (const [k, v] of Object.entries(val)) {
      if (!FORBIDDEN_KEYS.has(k)) {
        copy[k] = cloneOpValue(v);
      }
    }
    return copy;
  }

  function cloneOperations(ops) {
    if (!Array.isArray(ops)) return [];
    return ops
      .filter(op => op && typeof op.tool === 'string' && !FORBIDDEN_KEYS.has(op.tool))
      .map(op => ({ tool: op.tool, value: cloneOpValue(op.value) }));
  }

  function defaultHsl() {
    return {
      h: [0, 0, 0, 0, 0, 0, 0, 0],
      s: [0, 0, 0, 0, 0, 0, 0, 0],
      l: [0, 0, 0, 0, 0, 0, 0, 0],
    };
  }

  function isDefaultHsl(hsl) {
    if (!hsl || typeof hsl !== 'object') return true;
    for (const key of ['h', 's', 'l']) {
      const arr = hsl[key];
      if (Array.isArray(arr) && arr.some(v => Number(v) !== 0)) return false;
    }
    return true;
  }

  function defaultColorGrade() {
    return {
      shadows_h: 0,
      shadows_s: 0,
      midtones_h: 0,
      midtones_s: 0,
      highlights_h: 0,
      highlights_s: 0,
      balance: 0,
    };
  }

  function isDefaultColorGrade(cg) {
    if (!cg || typeof cg !== 'object') return true;
    return (Number(cg.shadows_s) || 0) === 0
      && (Number(cg.midtones_s) || 0) === 0
      && (Number(cg.highlights_s) || 0) === 0
      && (Number(cg.balance) || 0) === 0;
  }

  function serializeOperations(ops, includeGeometry = true) {
    const cleanOps = cloneOperations(ops);
    const filtered = includeGeometry
      ? cleanOps
      : cleanOps.filter(op => !GEOMETRY_TOOLS.includes(op.tool));
    return {
      version: 1,
      operations: filtered,
    };
  }

  function deserializeSettings(raw) {
    if (!raw) return { version: 1, operations: [] };
    let parsed = raw;
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (!trimmed) return { version: 1, operations: [] };
      try {
        parsed = JSON.parse(trimmed);
      } catch (_err) {
        return { version: 1, operations: [] };
      }
    }
    if (Array.isArray(parsed)) {
      return { version: 1, operations: cloneOperations(parsed) };
    }
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.operations)) {
      return { version: parsed.version || 1, operations: cloneOperations(parsed.operations) };
    }
    // Support flat key-value preset map
    if (parsed && typeof parsed === 'object') {
      const ops = [];
      for (const [tool, value] of Object.entries(parsed)) {
        if (FORBIDDEN_KEYS.has(tool) || tool === 'version') continue;
        if (typeof value === 'number' && isFinite(value) && value !== 0) {
          ops.push({ tool, value });
        } else if (value && typeof value === 'object') {
          ops.push({ tool, value: cloneOpValue(value) });
        }
      }
      return { version: 1, operations: ops };
    }
    return { version: 1, operations: [] };
  }

  function getStorage() {
    if (typeof localStorage !== 'undefined') return localStorage;
    return null;
  }

  function loadUserPresets() {
    const storage = getStorage();
    if (!storage) return {};
    try {
      const saved = storage.getItem(PRESETS_STORAGE_KEY);
      if (!saved) return {};
      const parsed = JSON.parse(saved);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const safe = Object.create(null);
      for (const [k, v] of Object.entries(parsed)) {
        if (!FORBIDDEN_KEYS.has(k) && v && typeof v === 'object') {
          safe[k] = v;
        }
      }
      return safe;
    } catch (_err) {
      return {};
    }
  }

  function saveUserPresets(presetsMap) {
    const storage = getStorage();
    if (!storage) return;
    try {
      storage.setItem(PRESETS_STORAGE_KEY, JSON.stringify(presetsMap));
    } catch (_err) {
      // Ignore quota errors
    }
  }

  function saveUserPreset(name, operations) {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) {
      return { ok: false, error: 'Недопустимое имя пресета' };
    }
    const map = loadUserPresets();
    map[trimmed] = serializeOperations(operations, false);
    saveUserPresets(map);
    return { ok: true, name: trimmed, presets: map };
  }

  function deleteUserPreset(name) {
    const map = loadUserPresets();
    if (!Object.prototype.hasOwnProperty.call(map, name)) return false;
    delete map[name];
    saveUserPresets(map);
    return true;
  }

  function saveCachedDevelopSettings(path, settingsJson) {
    const storage = getStorage();
    if (!storage || !path) return;
    try {
      if (!settingsJson) {
        storage.removeItem(DEVELOP_CACHE_PREFIX + path);
      } else {
        storage.setItem(DEVELOP_CACHE_PREFIX + path, settingsJson);
      }
    } catch (_err) {
      // Ignore storage errors
    }
  }

  function loadCachedDevelopSettings(path) {
    const storage = getStorage();
    if (!storage || !path) return '';
    try {
      return storage.getItem(DEVELOP_CACHE_PREFIX + path) || '';
    } catch (_err) {
      return '';
    }
  }

  return {
    SLIDER_TOOLS,
    GEOMETRY_TOOLS,
    BUILTIN_PRESETS,
    getBuiltinPresets,
    findBuiltinPreset,
    cloneOperations,
    cloneOpValue,
    defaultHsl,
    isDefaultHsl,
    defaultColorGrade,
    isDefaultColorGrade,
    serializeOperations,
    deserializeSettings,
    loadUserPresets,
    saveUserPreset,
    deleteUserPreset,
    saveCachedDevelopSettings,
    loadCachedDevelopSettings,
  };
})();

if (typeof window !== 'undefined') {
  window.DevelopPresets = DevelopPresets;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = DevelopPresets;
}
