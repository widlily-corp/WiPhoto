// ═══ Main Application Module & Entry Point ═══

const App = (() => {
  let _activeTab = 'gallery'; // gallery, map, timeline

  // Global state
  const state = {
    currentFolder: '',
  };

  function init() {
    // 1. Initialize Sub-Modules
    Welcome.init();
    Gallery.init();
    if (typeof Shortcuts !== 'undefined') Shortcuts.init();
    if (typeof Filmstrip !== 'undefined') Filmstrip.init();
    if (typeof CompareMode !== 'undefined') CompareMode.init();
    if (typeof SurveyMode !== 'undefined') SurveyMode.init();
    if (typeof Search !== 'undefined') {
      Search.init();
    }
    Sidebar.init();
    Viewer.init();
    Editor.init();
    Settings.init();
    Slideshow.init();
    Timeline.init();
    CommandPalette.init();
    if (typeof ContextMenu !== 'undefined') {
      ContextMenu.init();
    }
    if (typeof Trash !== 'undefined') {
      Trash.init();
    }
    if (typeof BatchOps !== 'undefined') {
      BatchOps.init();
    }
    if (typeof initUpdaterUI === 'function') {
      initUpdaterUI();
    }
    if (typeof Utils !== 'undefined' && typeof Utils.initTooltips === 'function') {
      Utils.initTooltips();
    }

    // Auto-check for OTA updates silently in background on startup
    setTimeout(() => {
      if (typeof UpdaterAPI !== 'undefined' && typeof UpdaterAPI.checkForUpdates === 'function') {
        UpdaterAPI.checkForUpdates({ isManual: false }).then(res => {
          if (res && res.success && res.available && typeof showUpdateModal === 'function') {
            showUpdateModal(res);
          }
        }).catch(() => {});
      }
    }, 2500);

    // 2. View Mode Switchers
    document.querySelectorAll('.view-modes button.toolbar-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const view = btn.dataset.view;
        if (view) {
          switchView(view);
        }
      });
    });

    // ─── Toolbar Action Bindings ───
    document.getElementById('btn-delete')?.addEventListener('click', deleteSelected);
    document.getElementById('btn-copy')?.addEventListener('click', copySelected);
    document.getElementById('btn-move')?.addEventListener('click', moveSelected);

    document.getElementById('btn-keep-best')?.addEventListener('click', async () => {
      const selected = Gallery.getSelectedImages();
      if (selected.length === 0) {
        Utils.toast('Выберите фотографии из групп дубликатов', 'warning');
        return;
      }

      const confirm = await API.askConfirm('Оставить только лучшие фотографии в группах и отклонить остальные?', 'Оставить лучшее');
      if (!confirm) return;

      try {
        // Flag best as picked and duplicates in groups as rejected
        const groups = new Set(selected.map(i => i.group_id).filter(Boolean));
        let pickedCount = 0;
        let rejectedCount = 0;
        const targets = [];

        Gallery.getAllImages().forEach(img => {
          if (!img.group_id || !groups.has(img.group_id)) return;
          if (img.is_best_in_group) {
            img.flag_status = 'picked';
            pickedCount++;
          } else {
            img.flag_status = 'rejected';
            rejectedCount++;
          }
          targets.push(img);
        });

        const METADATA_BATCH_SIZE = 8;
        for (let i = 0; i < targets.length; i += METADATA_BATCH_SIZE) {
          const chunk = targets.slice(i, i + METADATA_BATCH_SIZE);
          await Promise.all(chunk.map(img => Gallery.persistPhotoMetadata(img)));
        }

        Gallery.applyFilters({ sync: true });
        Utils.toast(`Отмечено лучших: ${pickedCount}, отклонено дубликатов: ${rejectedCount}`, 'success');
      } catch (err) {
        Utils.toast(`Ошибка: ${err}`, 'error');
      }
    });

    document.getElementById('btn-compare')?.addEventListener('click', () => {
      const selected = Gallery.getSelectedImages();
      if (selected.length >= 2) {
        if (typeof CompareMode !== 'undefined') {
          CompareMode.open(Gallery.getFilteredImages(), selected[0].path, selected[1].path);
        }
      } else {
        Utils.toast('Для сравнения выберите как минимум 2 файла', 'warning');
      }
    });

    document.getElementById('btn-slideshow')?.addEventListener('click', () => {
      Slideshow.start();
    });
  }

  async function deleteSelected() {
    const selected = Gallery.getSelectedImages();
    if (selected.length === 0) {
      Utils.toast('Файлы не выбраны', 'warning');
      return;
    }

    const ok = await API.askConfirm(`Удалить ${selected.length} файл(ов) в корзину WiPhoto?`);
    if (!ok) return;

    try {
      const deleted = await API.deleteFiles(selected.map(i => i.path));
      if (Array.isArray(deleted) && deleted.length > 0) {
        Gallery.removeImages(deleted);
        Sidebar.clearPreview();
        if (state.currentFolder) {
          Sidebar.loadFolderTree(state.currentFolder);
        }
        Utils.toast(`Удалено: ${deleted.length}`, 'success');
      } else {
        Utils.toast('Не удалось удалить выбранные файлы', 'warning');
      }
    } catch (err) {
      Utils.toast(`Ошибка удаления: ${err}`, 'error');
    }
  }

  async function copySelected() {
    const selected = Gallery.getSelectedImages();
    if (selected.length === 0) {
      Utils.toast('Файлы не выбраны', 'warning');
      return;
    }

    try {
      const dest = await API.openFolderDialog();
      if (!dest) return;

      const count = await API.copyFiles(selected.map(i => i.path), dest);
      Utils.toast(`Скопировано файлов: ${count}`, 'success');
    } catch (err) {
      Utils.toast(`Ошибка копирования: ${err}`, 'error');
    }
  }

  async function moveSelected() {
    const selected = Gallery.getSelectedImages();
    if (selected.length === 0) {
      Utils.toast('Файлы не выбраны', 'warning');
      return;
    }

    try {
      const dest = await API.openFolderDialog();
      if (!dest) return;

      const sourcePaths = selected.map(i => i.path);
      const moved = await API.moveFiles(sourcePaths, dest);
      if (Array.isArray(moved) && moved.length > 0) {
        const removedSources = typeof Utils.resolveMovedSourcePaths === 'function'
          ? Utils.resolveMovedSourcePaths(sourcePaths, moved)
          : (moved.length === sourcePaths.length ? sourcePaths : moved);
        if (removedSources.length > 0) Gallery.removeImages(removedSources);
        Sidebar.clearPreview();
        if (state.currentFolder) {
          Sidebar.loadFolderTree(state.currentFolder);
        }
        Utils.toast(`Перемещено файлов: ${moved.length}`, 'success');
      } else {
        Utils.toast('Не удалось переместить выбранные файлы', 'warning');
      }
    } catch (err) {
      Utils.toast(`Ошибка перемещения: ${err}`, 'error');
    }
  }

  function toggleSidebars() {
    const left = document.getElementById('left-sidebar');
    const right = document.getElementById('right-sidebar');
    if (!left && !right) return;
    const anyExpanded = (left && !left.classList.contains('collapsed')) || (right && !right.classList.contains('collapsed'));
    if (left) left.classList.toggle('collapsed', anyExpanded);
    if (right) right.classList.toggle('collapsed', anyExpanded);
  }

  function toggleZenMode() {
    const mainApp = document.getElementById('main-app');
    if (!mainApp) return false;
    const zen = mainApp.classList.toggle('zen-mode');
    if (typeof Utils !== 'undefined' && typeof Utils.hudPill === 'function') {
      Utils.hudPill(zen ? 'Полноэкранный режим без панелей (Shift+Tab)' : 'Панели восстановлены');
    }
    return zen;
  }

  // Switch between center views
  function switchView(viewName) {
    // Prevent switching to map/timeline if no folder loaded
    if (viewName !== 'gallery' && viewName !== 'editor' && !state.currentFolder) {
      Utils.toast('Сначала выберите и загрузите папку с фотографиями', 'warning');
      return;
    }

    if (typeof SurveyMode !== 'undefined' && typeof SurveyMode.isOpen === 'function' && SurveyMode.isOpen()) {
      SurveyMode.close();
    }

    // Toggle views active class
    document.querySelectorAll('.center-area > .view').forEach(view => {
      view.classList.remove('active');
    });

    const activeView = document.getElementById(`view-${viewName}`);
    if (activeView) {
      activeView.classList.add('active');
    }

    // Hide contextual bar if leaving gallery
    if (viewName !== 'gallery') {
      document.getElementById('contextual-bar')?.classList.add('hidden');
    } else if (typeof Gallery !== 'undefined' && Gallery.getSelectedImages().length > 0) {
      document.getElementById('contextual-bar')?.classList.remove('hidden');
    }

    // Toggle active state in view mode buttons (if not editor)
    if (viewName !== 'editor') {
      if (_activeTab === 'map' && viewName !== 'map' && typeof WiPhotoMap !== 'undefined' && typeof WiPhotoMap.stopTour === 'function') {
        WiPhotoMap.stopTour();
      }
      _activeTab = viewName;
      document.querySelectorAll('.view-modes button.toolbar-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.view === viewName);
      });
      // Show view-mode selector in toolbar
      document.querySelector('.view-modes')?.classList.remove('hidden');
    } else {
      // Hide view-mode selectors while in Editor
      document.querySelector('.view-modes')?.classList.add('hidden');
    }

    // Trigger sub-module updates
    if (viewName === 'timeline') {
      Timeline.render();
    } else if (viewName === 'map') {
      renderMap();
    }
  }

  // Open editor
  function openEditor(imageInfo) {
    switchView('editor');
    Editor.open(imageInfo);
  }

  // Show duplicate finder settings modal
  function showDuplicateFinder() {
    Settings.showDuplicateFinder();
  }

  // Render Leaflet Map with Supercluster offline
  function renderMap() {
    try {
      if (typeof WiPhotoMap !== 'undefined') {
        WiPhotoMap.render(Gallery.getFilteredImages());
      }
    } catch (err) {
      Utils.toast(`Ошибка инициализации карты: ${err.message}`, 'error');
    }
  }

  // Helper function globally accessible to handle clicks on map popup images
  function openPopupImage(path) {
    if (typeof WiPhotoMap !== 'undefined') {
      WiPhotoMap.openPhotoView(path);
    } else {
      const images = Gallery.getFilteredImages();
      const img = images.find(i => i.path === path);
      if (img) {
        Viewer.open(img);
      }
    }
  }

  // Expose methods to global scope
  return {
    init,
    switchView,
    openEditor,
    showDuplicateFinder,
    renderMap,
    openPopupImage,
    deleteSelected,
    copySelected,
    moveSelected,
    toggleSidebars,
    toggleZenMode,
    get currentFolder() { return state.currentFolder; },
    set currentFolder(val) { state.currentFolder = val; }
  };
})();

// Bootstrap Application
document.addEventListener('DOMContentLoaded', () => {
  try {
    const info = [];
    info.push(`window.__TAURI__ exists: ${!!window.__TAURI__}`);
    if (window.__TAURI__) {
      info.push(`window.__TAURI__.core exists: ${!!window.__TAURI__.core}`);
      info.push(`window.__TAURI__.event exists: ${!!window.__TAURI__.event}`);
      if (window.__TAURI__.event) {
        info.push(`window.__TAURI__.event.listen type: ${typeof window.__TAURI__.event.listen}`);
      }
      info.push(`window.__TAURI__.dialog exists: ${!!window.__TAURI__.dialog}`);
    }
    if (window.API && typeof window.API.logJs === 'function') {
      window.API.logJs(`Frontend init diagnostic:\n${info.join('\n')}`);
    }
  } catch (e) {
    console.error(e);
  }
  App.init();
  window.App = App;
});
