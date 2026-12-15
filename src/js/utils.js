// ═══ Utility Functions ═══

const Utils = {
  /** Format file size */
  formatSize(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let s = bytes;
    while (s >= 1024 && i < units.length - 1) { s /= 1024; i++; }
    return `${s.toFixed(1)} ${units[i]}`;
  },

  /** Debounce function */
  debounce(fn, ms = 250) {
    let timer;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  },

  /** Throttle function */
  throttle(fn, ms = 100) {
    let last = 0;
    return (...args) => {
      const now = Date.now();
      if (now - last >= ms) { last = now; fn(...args); }
    };
  },

  /** Generate stars HTML */
  starsHtml(rating) {
    return '★'.repeat(rating) + '☆'.repeat(5 - rating);
  },

  /** Escape HTML */
  escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  },

  /** Parse date from EXIF format */
  parseExifDate(dateStr) {
    if (!dateStr) return null;
    // Format: "2024:01:15 14:30:00" or "2024-01-15T14:30:00"
    const cleaned = dateStr.replace(/^"(.*)"$/, '$1').replace(/(\d{4}):(\d{2}):(\d{2})/, '$1-$2-$3');
    const d = new Date(cleaned);
    return isNaN(d.getTime()) ? null : d;
  },

  /** Format date */
  formatDate(date) {
    if (!date) return '';
    const d = date instanceof Date ? date : new Date(date);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short', year: 'numeric' });
  },

  /** Format date for grouping */
  formatDateGroup(dateStr) {
    const d = Utils.parseExifDate(dateStr);
    if (!d) return 'Без даты';
    return d.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
  },

  /** Get file extension */
  getExtension(path) {
    const filename = Utils.getFilename(path);
    if (!filename || filename === '.' || filename === '..') return '';
    const lastDot = filename.lastIndexOf('.');
    if (lastDot <= 0) return ''; // Handles .hidden files
    return filename.slice(lastDot + 1).toLowerCase();
  },

  /** Get filename from path */
  getFilename(path) {
    if (!path) return '';
    let p = path.replace(/[/\\]+$/, '');
    if (!p) p = path; // if it was just "/"
    return p.split(/[/\\]/).pop() || '';
  },

  /** Create element shorthand */
  el(tag, attrs = {}, children = []) {
    const elem = document.createElement(tag);
    for (const [key, val] of Object.entries(attrs)) {
      if (key === 'className') elem.className = val;
      else if (key === 'textContent') elem.textContent = val;
      else if (key === 'innerHTML') elem.innerHTML = val;
      else if (key.startsWith('on')) elem.addEventListener(key.slice(2).toLowerCase(), val);
      else elem.setAttribute(key, val);
    }
    children.forEach(child => {
      if (typeof child === 'string') elem.appendChild(document.createTextNode(child));
      else if (child) elem.appendChild(child);
    });
    return elem;
  },

  /** Normalize filesystem path separators and trailing slashes */
  normalizePath(p) {
    if (!p) return '';
    return String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  },

  /** Get parent directory from path */
  getDirname(p) {
    const norm = Utils.normalizePath(p);
    const idx = norm.lastIndexOf('/');
    return idx >= 0 ? norm.slice(0, idx) : '';
  },

  /** Compare normalized paths (case-insensitive for Windows paths) */
  isSameOrSubpath(childDir, parentDir) {
    const normChild = Utils.normalizePath(childDir);
    const normParent = Utils.normalizePath(parentDir);
    const isWin = /^[a-z]:/i.test(normChild) || /^[a-z]:/i.test(normParent)
      || String(childDir).includes('\\') || String(parentDir).includes('\\');
    const a = isWin ? normChild.toLowerCase() : normChild;
    const b = isWin ? normParent.toLowerCase() : normParent;
    if (!b) return a === '' || a.startsWith('/');
    return a === b || a.startsWith(`${b}/`);
  },

  /** Show toast notification */
  toast(message, type = 'info', duration = 4000, action = null) {
    let container = document.querySelector('.toast-container');
    if (!container) {
      container = Utils.el('div', { className: 'toast-container' });
      document.body.appendChild(container);
    }

    let autoTimer = null;
    let removeTimer = null;
    const dismiss = () => {
      clearTimeout(autoTimer);
      clearTimeout(removeTimer);
      toast.remove();
    };

    const children = [
      Utils.el('div', { className: 'toast-indicator' }),
      Utils.el('div', { className: 'toast-text', textContent: message })
    ];

    if (action) {
      children.push(Utils.el('button', {
        className: 'toast-action',
        textContent: action.label,
        onClick: () => {
          action.callback();
          dismiss();
        }
      }));
    }

    children.push(Utils.el('button', { className: 'toast-close', textContent: '✕', onClick: dismiss }));

    const progress = Utils.el('div', { className: 'toast-progress' });
    progress.style.animationDuration = `${duration}ms`;
    children.push(progress);

    const toast = Utils.el('div', { className: `toast ${type}` }, children);
    container.appendChild(toast);

    autoTimer = setTimeout(() => {
      if (toast.parentNode) {
        toast.classList.add('toast-out');
        removeTimer = setTimeout(() => toast.remove(), 200);
      }
    }, duration);
  },

  /** Non-stacking subtle HUD pill for rapid culling feedback */
  hudPill(message, accentColor = '', duration = 1200) {
    if (typeof document === 'undefined' || !document.body) return;
    let pill = document.getElementById('cull-hud-pill');
    if (!pill) {
      pill = Utils.el('div', { id: 'cull-hud-pill', className: 'cull-hud-pill hidden' });
      document.body.appendChild(pill);
    }
    clearTimeout(Utils._hudPillTimer);
    pill.textContent = message;
    if (accentColor) {
      pill.style.setProperty('--hud-accent', accentColor);
    } else {
      pill.style.removeProperty('--hud-accent');
    }
    pill.classList.remove('hidden');
    pill.classList.add('visible');
    Utils._hudPillTimer = setTimeout(() => {
      pill.classList.remove('visible');
      pill.classList.add('hidden');
    }, duration);
  },

  /** Clone selected images paths */
  getSelectedPaths() {
    if (typeof Gallery !== 'undefined' && typeof Gallery.getSelectedImages === 'function') {
      return Gallery.getSelectedImages().map(img => img.path);
    }
    const selected = document.querySelectorAll('.thumb-card.selected');
    return Array.from(selected).map(el => el.dataset.path);
  },

  /** Convert file path to custom asset protocol URL (Zero-Copy) */
  assetUrl(path) {
    if (!path) return '';
    if (path.startsWith('asset://') || path.startsWith('http://asset.localhost') || path.startsWith('data:') || path.startsWith('blob:')) {
      return path;
    }
    if (path.startsWith('tauri://')) {
      return path.replace(/^tauri:\/\//, 'asset://');
    }
    if (window.__TAURI__?.core?.convertFileSrc) {
      return window.__TAURI__.core.convertFileSrc(path);
    }
    const normalized = path.replace(/\\/g, '/');
    const encoded = normalized.split('/').map(segment => encodeURIComponent(segment)).join('/');
    return `asset://localhost/${encoded.startsWith('/') ? encoded.slice(1) : encoded}`;
  },

  /** Base64 or file path to image src (Backwards Compatible) */
  base64Src(val) {
    if (!val) return '';
    if (val.startsWith('data:') || val.startsWith('asset://') || val.startsWith('tauri://') || val.startsWith('http://asset.localhost') || val.includes('/') || val.includes('\\')) {
      return Utils.assetUrl(val);
    }
    return `data:image/jpeg;base64,${val}`;
  },

  /** Map destination paths returned by move_files back to moved source paths */
  resolveMovedSourcePaths(sourcePaths, movedDestPaths) {
    if (!Array.isArray(sourcePaths) || !Array.isArray(movedDestPaths) || movedDestPaths.length === 0) {
      return [];
    }
    if (movedDestPaths.length === sourcePaths.length) {
      return [...sourcePaths];
    }

    const splitStemExt = (filePath) => {
      const name = Utils.getFilename(filePath).toLowerCase();
      const dot = name.lastIndexOf('.');
      if (dot <= 0) return { name, stem: name, ext: '' };
      return { name, stem: name.slice(0, dot), ext: name.slice(dot) };
    };

    const used = new Set();
    const matched = [];
    const srcMeta = sourcePaths.map(splitStemExt);

    for (const destPath of movedDestPaths) {
      const d = splitStemExt(destPath);
      let idx = srcMeta.findIndex((s, i) => !used.has(i) && s.name === d.name);
      if (idx < 0) {
        idx = srcMeta.findIndex((s, i) => {
          if (used.has(i) || s.ext !== d.ext) return false;
          if (!d.stem.startsWith(`${s.stem}_`)) return false;
          const suffix = d.stem.slice(s.stem.length + 1);
          return /^\d+$/.test(suffix);
        });
      }
      if (idx >= 0) {
        used.add(idx);
        matched.push(sourcePaths[idx]);
      }
    }

    return matched;
  },

  /** Initialize Refined Minimal custom tooltips from title attributes */
  initTooltips() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('[title]').forEach(el => {
      const title = el.getAttribute('title');
      if (title) {
        el.setAttribute('data-tooltip', title);
        if (!el.hasAttribute('data-tooltip-pos')) {
          if (el.closest('.toolbar, .header, .viewer-controls, .editor-toolbar')) {
            el.setAttribute('data-tooltip-pos', 'bottom');
          } else if (el.closest('#sidebar-left, #left-sidebar')) {
            el.setAttribute('data-tooltip-pos', 'right');
          } else if (el.closest('#sidebar-right, #right-sidebar')) {
            el.setAttribute('data-tooltip-pos', 'left');
          }
        }
        el.removeAttribute('title');
      }
    });
  },

};

window.Utils = Utils;
